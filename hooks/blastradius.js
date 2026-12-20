'use strict';
// blastradius hooks: one script, one role per hook event. hooks.json starts it as
//   node -e "require(<plugin root>/hooks/blastradius.js).main('<role>')"
// Roles (hook ids, see hooks.metadata.json):
//   gate      PreToolUse    a pull or merge request on a heavy branch needs a review recorded for its tip;
//                           a third review round needs the user; the reviewer agent's shell stays read-only;
//                           the model's control form; the user-only slash commands refused to the model
//   remind    PreToolUse    the first file edit of a turn, and every delegation, gets the branch's weight
//   record    PostToolUse   records a finished review round, and applies a control action the gate answered
//   reviewer  SubagentStop  keeps the reviewer going once when its report lacks Necessity: or Sizing:
//   session   SessionStart  injects the skill's core
//   subagent  SubagentStart injects the same core into each subagent
//   prompt    UserPromptSubmit  counts turns, and consumes `blastradius status|on|off|review ok|round ok|reset`
//   expand    UserPromptExpansion  carries out /blastradius:<action> when the user types it
// Switches: BLASTRADIUS_GATE=remind|off, BLASTRADIUS_DISABLE=<ids>.
// Standard library only. Every role exits 0; only the gate denies.

const fileSystem = require('node:fs');
const pathTools = require('node:path');
const { splitStages, programName, recognise, ParseFailure, creationTarget, checkoutOf, repoRoot, gitBashDirectory, repositoryKey,
  targetLines, targetFields, refusedTargets, numberedTargets, REFUSED_CAP } = require('./lastmile-shell.js');

const PLUGIN_ROOT = pathTools.join(__dirname, '..');
const SKILL_FILE = pathTools.join(PLUGIN_ROOT, 'skills', 'blastradius', 'SKILL.md');
const MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;
const CORE_CHARACTER_CAP = 9000; // under Claude Code's 10,000-character cap on hook output
const PRUNE_AFTER_DAYS = 14;
const ROUNDS_WITHOUT_USER = 2; // a third review round on one branch needs the user
const LISTED_PATHS = 10;
const LINE_CAP = 86;
const REVIEWER_TYPE = 'blastradius:reviewer';

function gateMode() {
  const setting = String(process.env.BLASTRADIUS_GATE || '').trim().toLowerCase();
  return setting === 'off' || setting === 'remind' ? setting : 'on';
}

function disabledHooks() {
  return new Set(String(process.env.BLASTRADIUS_DISABLE || '').split(',').map((name) => name.trim()).filter(Boolean));
}

function sleepMilliseconds(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function clockTime() {
  return new Date().toTimeString().slice(0, 8);
}

// ------------------------------------------------------------------ state
// Two kinds: one file per session (off, turn, pending calls, the branches weighed), and one file per repository and
// branch (review rounds and the tips they covered), which outlives the session that wrote it.

function stateDir() {
  const pluginData = String(process.env.CLAUDE_PLUGIN_DATA || '').trim();
  return pluginData || pathTools.join(require('node:os').tmpdir(), 'blastradius-state');
}

function sessionFile(sessionId) {
  return pathTools.join(stateDir(), 'sessions', `${String(sessionId || 'none').replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
}

// One branch of one repository. The copied withRefusal keys by repository alone, and blastradius approves one
// branch, so this key is built here; as JSON, since a local checkout's path and a branch name can both hold any
// separator a plain join would use.
function branchKey(target) {
  return JSON.stringify([repositoryKey(target), target.branch]);
}

// A stored list or count as the hook wrote it, else empty: a string of tips would match a tip as a substring.
const listOf = (value) => (Array.isArray(value) ? value : []);
const countOf = (value) => (Number.isInteger(value) && value >= 0 ? value : 0);
// Each distinct remote copy of a branch costs git calls on every gated call; past this many, stale remotes are likelier.
const MAX_REMOTE_COPIES = 8;
// off is stored as true; anything else, a string "false" included, leaves blastradius on.
const isOff = (state) => state.off === true;
const isTip = (value) => typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);

// A record written under any other key is never read here, so it grants nothing and ages out.
function branchFile(target) {
  const key = require('node:crypto').createHash('sha256').update(branchKey(target)).digest('hex').slice(0, 32);
  return pathTools.join(stateDir(), 'branches', `${key}.json`);
}

function loadFile(stateFile) {
  try {
    const state = JSON.parse(fileSystem.readFileSync(stateFile, 'utf8'));
    return state && typeof state === 'object' && !Array.isArray(state) ? state : {};
  } catch (error) {
    return {};
  }
}

// Apply change(state) under a lock file, then replace the file atomically. Without the lock, nothing is written.
function updateFile(stateFile, change) {
  const lockFile = `${stateFile}.lock`;
  fileSystem.mkdirSync(pathTools.dirname(stateFile), { recursive: true });
  const giveUpAt = Date.now() + 3000;
  for (;;) {
    try {
      fileSystem.closeSync(fileSystem.openSync(lockFile, 'wx'));
      break;
    } catch (error) {
      try {
        if (Date.now() - fileSystem.statSync(lockFile).mtimeMs > 15000) fileSystem.unlinkSync(lockFile); // left by a killed holder
      } catch (statError) { /* the holder just released it */ }
      if (Date.now() > giveUpAt) return loadFile(stateFile);
      sleepMilliseconds(20);
    }
  }
  try {
    const state = loadFile(stateFile);
    change(state);
    const stagingFile = `${stateFile}.${process.pid}.staging`;
    fileSystem.writeFileSync(stagingFile, JSON.stringify(state));
    let replaced = false;
    for (let attempt = 0; attempt < 50 && !replaced; attempt += 1) {
      try {
        fileSystem.renameSync(stagingFile, stateFile); // Windows refuses this while a reader holds the file open
        replaced = true;
      } catch (error) {
        sleepMilliseconds(20);
      }
    }
    if (!replaced) fileSystem.rmSync(stagingFile, { force: true });
    return state;
  } finally {
    fileSystem.rmSync(lockFile, { force: true });
  }
}

const loadSession = (sessionId) => loadFile(sessionFile(sessionId));
const updateSession = (sessionId, change) => updateFile(sessionFile(sessionId), change);

function logDecision(sessionId, event) {
  try {
    fileSystem.mkdirSync(pathTools.join(stateDir(), 'sessions'), { recursive: true });
    fileSystem.appendFileSync(sessionFile(sessionId).replace(/\.json$/, '.log.jsonl'),
      JSON.stringify({ recorded_at: new Date().toISOString(), ...event }) + '\n');
  } catch (error) { /* the log is a convenience */ }
}

function pruneOldState() {
  const cutoff = Date.now() - PRUNE_AFTER_DAYS * 86400000;
  for (const folder of ['sessions', 'branches'].map((name) => pathTools.join(stateDir(), name))) {
    let names = [];
    try {
      names = fileSystem.readdirSync(folder);
    } catch (error) { /* nothing written yet */ }
    for (const name of names) {
      try {
        if (fileSystem.statSync(pathTools.join(folder, name)).mtimeMs < cutoff) fileSystem.rmSync(pathTools.join(folder, name), { force: true });
      } catch (error) { /* already gone */ }
    }
  }
}

// ------------------------------------------------------------------ git

function runCommand(program, commandArguments, options = {}) {
  const result = require('node:child_process').spawnSync(program, commandArguments, {
    cwd: options.workingDir || undefined, encoding: 'utf8', timeout: Math.max(options.timeoutMilliseconds || 10000, 100),
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, maxBuffer: 32 * 1024 * 1024,
  });
  const errorCode = result.error ? result.error.code : '';
  return { status: result.error ? -1 : result.status, output: result.stdout || '', errorText: result.stderr || '',
    missing: errorCode === 'ENOENT', timedOut: errorCode === 'ETIMEDOUT' };
}

function gitProgram() {
  return String(process.env.BLASTRADIUS_GIT || '').trim() || 'git'; // a test double for a missing git
}

function git(repo, gitArguments) {
  return runCommand(gitProgram(), ['-C', repo, ...gitArguments]);
}

// The first line of a tool's own error, trimmed, with anything shaped like a token removed.
function firstErrorLine(errorText) {
  const line = String(errorText).replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/).map((text) => text.trim()).find(Boolean) || '';
  return line.replace(/\b(?:gh[opsu]_|github_pat_|glpat-)[\w-]+|\b[\w-]{40,}\b/g, '[hidden]').slice(0, 160);
}

// Why a git call failed, as short lines with the fix that matches the cause.
function gitFailure(result, what) {
  if (result.missing) {
    return ['git was not found.', 'Fix: install git. If it is installed, start Claude Code from a new terminal:',
      '     a terminal opened before the install does not see it.'];
  }
  if (result.timedOut) return [`git did not answer in time while ${what}.`, 'Fix: try again; a very large tree can be slow.'];
  return [`git failed while ${what}. It said:`, `  "${firstErrorLine(result.errorText) || `exit code ${result.status}`}"`];
}

// ------------------------------------------------------------------ the weight

// The heavy and light lists, read from fenced blocks in SKILL.md: one "reason: pattern pattern ..." per line.
function pathLists(skillFile = SKILL_FILE) {
  const skillText = fileSystem.readFileSync(skillFile, 'utf8').replace(/\r\n/g, '\n');
  const block = (name) => {
    const found = new RegExp('^```' + name + '\\n([\\s\\S]*?)^```', 'm').exec(skillText);
    if (!found) throw new Error(`SKILL.md has no ${name} block`);
    return found[1].split('\n').filter((line) => line.includes(': ')).map((line) => {
      const split = line.indexOf(': ');
      return { reason: line.slice(0, split).trim(), patterns: line.slice(split + 2).trim().split(/\s+/).map(globPattern) };
    });
  };
  return { heavy: block('blastradius-heavy'), light: block('blastradius-light') };
}

// A gitignore-style glob: without a "/" it matches the file name at any depth; with one, from the root.
function globPattern(glob) {
  const anchored = glob.includes('/');
  let source = '';
  for (let position = 0; position < glob.length; position += 1) {
    const character = glob[position];
    if (glob.startsWith('**/', position)) {
      source += '(?:.*/)?';
      position += 2;
    } else if (glob.startsWith('**', position)) {
      source += '.*';
      position += 1;
    } else if (character === '*') source += '[^/]*';
    else if (character === '?') source += '[^/]';
    else source += character.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(anchored ? `^${source}$` : `(?:^|/)${source}$`, 'i');
}

function firstMatch(lists, filePath) {
  return lists.find((entry) => entry.patterns.some((pattern) => pattern.test(filePath)));
}

// The default branch to weigh against: origin's HEAD, else origin/main or origin/master, else a local main or master.
function defaultRef(repo) {
  const originHead = git(repo, ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD']);
  if (originHead.missing) return { failure: gitFailure(originHead, 'finding the default branch') };
  if (originHead.status === 0 && originHead.output.trim()) return { ref: originHead.output.trim() };
  for (const candidate of ['origin/main', 'origin/master', 'main', 'master']) {
    if (git(repo, ['rev-parse', '-q', '--verify', `${candidate}^{commit}`]).status === 0) return { ref: candidate };
  }
  return { failure: ['No default branch was found to weigh against.',
    'Fix: run `git remote set-head origin --auto`, or create a main branch.'] };
}

// `git diff --name-status -z` output as changes; a rename or copy carries its old path.
function nameStatus(output) {
  const changes = [];
  const fields = output.split('\0').filter(Boolean);
  for (let position = 0; position < fields.length;) {
    const status = fields[position][0];
    if (status === 'R' || status === 'C') {
      changes.push({ status, oldPath: fields[position + 1], path: fields[position + 2] });
      position += 3;
    } else {
      changes.push({ status, path: fields[position + 1] });
      position += 2;
    }
  }
  return changes;
}

// Every path a branch of the checkout changes (`branch`, else the current one), against its merge base with the
// default branch. A request publishes commits, so the commits always count; for the checked-out branch, the staged,
// unstaged and untracked changes count as well, never in their place. A configured remote's copy of the branch may
// be what the forge reads: one the branch is ahead of counts too, and one holding commits the branch lacks (behind,
// or diverged) is a failure, since its weight here would be a guess. Each copy is read from its own merge base. Returns the
// weight, or the failure lines when git cannot say. `detached` marks a HEAD on no branch, which no request can come from.
function weigh(repo, branch = '') {
  const tipResult = git(repo, ['rev-parse', '-q', '--verify', branch ? `refs/heads/${branch}` : 'HEAD']);
  if (tipResult.missing || tipResult.timedOut) return { failure: gitFailure(tipResult, 'reading the branch tip') };
  if (tipResult.status !== 0) {
    return { failure: [branch ? `Branch ${branch} is not in this checkout, so there is nothing to weigh.`
      : 'This repository has no commit yet, so there is nothing to weigh.'] };
  }
  const tip = tipResult.output.trim();
  const current = git(repo, ['symbolic-ref', '-q', '--short', 'HEAD']).output.trim();
  const name = branch || current || `detached at ${tip.slice(0, 7)}`;
  const checkedOut = name === current; // another branch's working tree is not this one
  const base = defaultRef(repo);
  if (base.failure) return base;
  const mergeBase = git(repo, ['merge-base', tip, base.ref]);
  if (mergeBase.status !== 0) return { failure: gitFailure(mergeBase, `finding where ${name} left ${base.ref}`) };
  const remotes = new Set(git(repo, ['remote']).output.split(/\r?\n/).filter(Boolean));
  const copies = git(repo, ['for-each-ref', '--format=%(objectname) %(refname)', 'refs/remotes']).output.split(/\r?\n/)
    .map((line) => /^(\S+) refs\/remotes\/(.+)$/.exec(line)).filter(Boolean)
    .map(([, commit, shortName]) => ({ commit, shortName, remote: shortName.slice(0, shortName.length - name.length - 1) }))
    .filter((copy) => copy.shortName.endsWith(`/${name}`) && remotes.has(copy.remote) && copy.commit !== tip)
    .filter((copy, index, all) => all.findIndex((other) => other.commit === copy.commit) === index);
  if (copies.length > MAX_REMOTE_COPIES) {
    return { failure: [`${copies.length} remote copies of ${name} hold different commits, more than the ${MAX_REMOTE_COPIES}`,
      'blastradius reads. Fix: prune stale remotes (git remote prune <remote>, or remove', 'remotes no longer used), then try again.'] };
  }
  const reads = [[mergeBase.output.trim(), tip]];
  for (const copy of copies) {
    const ahead = git(repo, ['merge-base', '--is-ancestor', copy.commit, tip]);
    if (ahead.status !== 0 && ahead.status !== 1) return { failure: gitFailure(ahead, `comparing ${copy.shortName} with ${name}`) };
    if (ahead.status === 1) {
      const behind = git(repo, ['merge-base', '--is-ancestor', tip, copy.commit]);
      if (behind.status !== 0 && behind.status !== 1) return { failure: gitFailure(behind, `comparing ${name} with ${copy.shortName}`) };
      if (behind.status === 0) {
        return { failure: [`${copy.shortName} has commits the checkout's ${name} does not,`, 'and the forge may read that copy.',
          'Fix: pull, then try again.'] };
      }
      return { failure: [`${copy.shortName} has diverged from ${name}: an amend or rebase after a push,`,
        'or commits pushed by someone else. The request can be created once the two agree.'] };
    }
    // Its own merge base, so commits the branch took from the default branch after the push are not counted as its change.
    const copyBase = git(repo, ['merge-base', copy.commit, base.ref]);
    if (copyBase.status !== 0) return { failure: gitFailure(copyBase, `finding where ${copy.shortName} left ${base.ref}`) };
    reads.push([copyBase.output.trim(), copy.commit]);
  }
  if (checkedOut) reads.push([mergeBase.output.trim()]);
  const changes = [];
  for (const range of reads) {
    const changed = git(repo, ['diff', '--name-status', '-M', '-z', ...range, '--']);
    if (changed.status !== 0) return { failure: gitFailure(changed, 'listing the changed paths') };
    changes.push(...nameStatus(changed.output));
  }
  const untracked = checkedOut ? git(repo, ['ls-files', '--others', '--exclude-standard', '-z']) : { status: 0, output: '' };
  if (untracked.status !== 0) return { failure: gitFailure(untracked, 'listing untracked files') };
  for (const filePath of untracked.output.split('\0').filter(Boolean)) changes.push({ status: '?', path: filePath });
  const lists = pathLists();
  const heavy = [];
  for (const change of changes) {
    const reason = pathReason(lists, change);
    if (reason && !heavy.some((entry) => entry.path === change.path)) heavy.push({ path: change.path, reason });
  }
  const paths = [...new Set(changes.map((change) => change.path))];
  return { repo, branch: name, detached: !branch && !current, tip, base: base.ref, changes: paths, heavy, isHeavy: heavy.length > 0 };
}

// Why one changed path is heavy, or '' when it is shown light.
function pathReason(lists, change) {
  for (const filePath of [change.oldPath, change.path].filter(Boolean)) {
    const hit = firstMatch(lists.heavy, filePath.replace(/\\/g, '/'));
    if (hit) return hit.reason;
  }
  const light = firstMatch(lists.light, change.path.replace(/\\/g, '/'));
  if (!light) return 'nothing shows it light';
  if (light.reason === 'new test' && !['A', '?'].includes(change.status)) {
    return change.status === 'D' ? 'removes a test' : 'changes an existing test';
  }
  return '';
}

function shortTip(weight) {
  return weight.tip.slice(0, 7);
}

// One line per heavy path, cut from the left so it never wraps, and at most LISTED_PATHS of them.
function heavyLines(weight) {
  const lines = weight.heavy.slice(0, LISTED_PATHS).map((entry) => {
    const room = LINE_CAP - entry.reason.length - 6;
    const shown = entry.path.length > room ? `…${entry.path.slice(entry.path.length - room + 1)}` : entry.path;
    return `  - ${shown}: ${entry.reason}`;
  });
  if (weight.heavy.length > LISTED_PATHS) lines.push(`  - and ${weight.heavy.length - LISTED_PATHS} more`);
  return lines.join('\n');
}

function weightSection(weight) {
  if (!weight.isHeavy) {
    return `Weight: light\n  Every changed path is a new test or documentation (${weight.changes.length} paths).`;
  }
  return `Weight: heavy (${weight.heavy.length} of ${weight.changes.length} changed paths)\n${heavyLines(weight)}`;
}

// ------------------------------------------------------------------ reviews

// `target` is a repository's identity with a branch and its tip, as creationTarget gives it.
function reviewedAtTip(target) {
  const state = loadFile(branchFile(target));
  return listOf(state.reviewed_tips).includes(target.tip) || listOf(state.user_ok_tips).includes(target.tip);
}

function reviewSection(target) {
  const state = loadFile(branchFile(target));
  const tips = listOf(state.reviewed_tips);
  if (listOf(state.user_ok_tips).includes(target.tip)) return `Review: the user accepted tip ${shortTip(target)} without one.`;
  if (tips.includes(target.tip)) return `Review: recorded for tip ${shortTip(target)}.`;
  const earlier = tips.length ? `\n  The last review covered ${tips[tips.length - 1].slice(0, 7)}; the branch has moved since.` : '';
  return `Review: none recorded for tip ${shortTip(target)}.${earlier}\n  Rounds on this branch: ${countOf(state.rounds)} of ${roundsAllowed(state)}.`;
}

// Note a branch this session weighed, in lastmile's refused-list shape plus its weight: an entry already listed is
// updated where it stands and keeps its number; a new one gets a number the session has never given. Returns the
// entry's number.
function noteBranch(sessionId, target, weight) {
  const key = branchKey(target);
  const state = updateSession(sessionId, (latest) => {
    const entries = refusedTargets(latest.weighed);
    const older = entries.find((entry) => entry.key === key);
    const next = Math.max(countOf(latest.weighed_count), ...entries.map((entry) => entry.number)) + 1;
    const entry = { key, number: older ? older.number : next, forge: target.forge, host: target.host, repo: target.repo,
      branch: target.branch, tip: target.tip, directory: target.directory, clock: clockTime(),
      weight: weight.failure ? '' : weight.isHeavy ? 'heavy' : 'light' };
    latest.weighed = older ? entries.map((each) => (each === older ? entry : each)) : [...entries, entry].slice(-REFUSED_CAP);
    if (!older) latest.weighed_count = next;
  });
  return (refusedTargets(state.weighed).find((entry) => entry.key === key) || {}).number;
}

// The weighed branch an approval applies to, as { target }; else { why, list } saying why none is chosen.
// A choice is the number an entry was shown with, digits only.
function chooseBranch(state, choice) {
  const list = refusedTargets(state.weighed);
  if (!list.length) return { why: 'no branch has been weighed this session, so there is nothing to apply it to.', list };
  if (!choice && list.length > 1) return { why: `${list.length} branches were weighed this session; choose one by its number:`, list };
  const chosen = choice ? /^\d+$/.test(choice) && list.find((entry) => entry.number === Number(choice)) : list[0];
  return chosen ? { target: chosen } : { why: `there is no number ${choice}; choose one of these:`, list };
}

function roundsAllowed(state) {
  return ROUNDS_WITHOUT_USER + countOf(state.extra_rounds);
}

// The report text of a finished Agent call: a string, or an array of text blocks.
function agentReport(toolResponse) {
  const content = (toolResponse || {}).content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((block) => (typeof block === 'string' ? block : (block || {}).text || '')).join('\n');
  return '';
}

function reportHasFields(reportText) {
  return /^\W*Necessity:/m.test(reportText) && /^\W*Sizing:/m.test(reportText);
}

// ------------------------------------------------------------------ output

function sections(...parts) {
  return parts.filter(Boolean).join('\n\n');
}

function preToolAnswer(decision, reason) {
  if (gateMode() === 'remind' && decision !== 'allow') return { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: reason } };
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: reason } };
}

function preToolContext(text) {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: text } };
}

// ------------------------------------------------------------------ the model's control form
// `node "<plugin root>/hooks/blastradius.js" control <action>`, sent as the whole command. The script only prints a
// note; the gate decides, and the record hook applies the action for that one confirmed call.

const READ_ONLY_ACTIONS = ['status', 'on'];
const LOOSENING_ACTIONS = ['off', 'review-ok', 'round'];
const CONTROL_EXACT = /^\s*node(?:\.exe)?\s+(?:"([^"$`]+)"|'([^']+)'|([^\s"'$`;&|<>()]+))\s+control\s+([A-Za-z-]+)(?:\s+(\d+))?\s*$/;
const NUMBERED_ACTIONS = ['review-ok', 'round'];
const CONTROL_MENTION = /blastradius\.js\b[\s\S]*\bcontrol\b/;
// Claude Code can show a permission prompt in these modes (permission-modes docs); in any other, an ask never reaches the user.
const PROMPTING_MODES = new Set(['default', 'acceptEdits', 'plan', 'auto']);
const USER_COMMAND = { off: '/blastradius:off (or type: blastradius off)',
  'review-ok': '/blastradius:review-ok [n] (or type: blastradius review ok [n])', round: '/blastradius:round [n] (or type: blastradius round ok [n])' };
const VALID_CONTROL = 'Valid actions: status, on (sent at once); off, review-ok [n], round [n] (the user confirms each).';

function samePath(first, second) {
  const normal = (text) => pathTools.resolve(text).replace(/\\/g, '/');
  return process.platform === 'win32' ? normal(first).toLowerCase() === normal(second).toLowerCase() : normal(first) === normal(second);
}

// null when the call is no control form; {exact: false} for a mention that is not the whole, plain command.
function controlCall(hookPayload) {
  const toolName = String(hookPayload.tool_name || '');
  if (toolName !== 'Bash' && toolName !== 'PowerShell') return null;
  const commandText = String((hookPayload.tool_input || {}).command || '');
  if (!CONTROL_MENTION.test(commandText)) return null;
  const found = CONTROL_EXACT.exec(commandText);
  const scriptPath = found ? found[1] || found[2] || found[3] : '';
  if (!found || !samePath(scriptPath, __filename)) return { exact: false };
  return { exact: true, action: found[4].toLowerCase(), choice: found[5] || '' };
}

function controlAnswer(control, hookPayload, sessionId) {
  const action = control.action;
  if (control.choice && !NUMBERED_ACTIONS.includes(action) && [...READ_ONLY_ACTIONS, ...LOOSENING_ACTIONS].includes(action)) {
    return preToolAnswer('deny', sections(`Not done: blastradius ${action} ${control.choice}`, 'Why: only review-ok and round take a number.',
      `For Claude:\n  Send control ${action} alone, if that is what the user asked for.`));
  }
  if (![...READ_ONLY_ACTIONS, ...LOOSENING_ACTIONS].includes(action)) {
    return preToolAnswer('deny', sections(`Not done: blastradius has no action "${action}".`,
      'Valid actions:\n  status, on                    sent at once\n  off, review-ok [n], round [n]  the user confirms each',
      'For Claude:\n  Pick the one the user asked for, or ask them which they mean.'));
  }
  const callId = String(hookPayload.tool_use_id || '');
  if (!callId) return preToolAnswer('deny', sections(`Not done: blastradius ${action}`, 'Why: this call has no tool_use_id,\nso blastradius cannot tie the action to it.'));
  const loosening = LOOSENING_ACTIONS.includes(action);
  const chosen = NUMBERED_ACTIONS.includes(action) ? chooseBranch(loadSession(sessionId), control.choice) : {};
  const chosenFields = NUMBERED_ACTIONS.includes(action) ? targetFields(chosen.target) : {};
  if (loosening && hookPayload.agent_id) {
    logDecision(sessionId, { decision: 'deny-subagent-control', action, ...chosenFields });
    return preToolAnswer('deny', sections(`Not done: blastradius ${action}`, 'Why: a subagent cannot send it, and has no override.',
      'For the subagent:\n  Report to your caller what you wanted and why.'));
  }
  const mode = String(hookPayload.permission_mode || '');
  if (loosening && !PROMPTING_MODES.has(mode)) {
    logDecision(sessionId, { decision: 'deny-no-prompt', action, mode, ...chosenFields });
    return preToolAnswer('deny', sections(`Not done: blastradius ${action}`,
      `Why: in permission mode "${mode || 'unknown'}" Claude Code cannot ask the user to confirm,\n`
      + `so blastradius takes ${action} only from the user.`,
      `For Claude:\n  Tell the user they can type ${USER_COMMAND[action]}.`));
  }
  if (NUMBERED_ACTIONS.includes(action) && !chosen.target) {
    return preToolAnswer('deny', sections(`Not done: blastradius ${action}`, `Why: ${chosen.why}`, numberedTargets(chosen.list),
      chosen.list.length ? 'For Claude:\n  Show the user this list and ask which one they mean.\n'
        + `  Then send control ${action} <n> alone, for the user to confirm.` : ''));
  }
  // The target is pinned now, so a branch weighed between this question and its confirmation changes nothing.
  const pending = { action, ...(chosen.target ? { target: chosen.target } : {}) };
  updateSession(sessionId, (latest) => { latest.control_calls = { ...(latest.control_calls || {}), [callId]: pending }; });
  logDecision(sessionId, { decision: loosening ? 'ask-control' : 'allow-control', action, ...chosenFields });
  if (!loosening) return preToolAnswer('allow', `blastradius ${action}`);
  const question = {
    off: 'blastradius: switch blastradius OFF for this session?',
    'review-ok': `blastradius: count this tip as reviewed, without a review?\n${chosen.target && targetLines(chosen.target)}`,
    round: `blastradius: allow one more review round on this branch?\n${chosen.target && targetLines(chosen.target)}`,
  }[action];
  return preToolAnswer('ask', sections(question, 'Approve only if you asked for it.'));
}

// The user-only slash commands are never the model's to run, even when the user's message names them.
function skillAnswer(hookPayload) {
  const toolInput = hookPayload.tool_input || {};
  const named = /^\/?blastradius:(off|review-ok|round)$/.exec(String(toolInput.skill || toolInput.command || toolInput.name || '').trim());
  if (!named) return null;
  return preToolAnswer('deny', sections(`Not done: /blastradius:${named[1]} is the user's own command.`,
    `For Claude:\n  Ask the user whether they want it. They can type ${USER_COMMAND[named[1]]},\n`
    + '  or you can send the control form for them to confirm.'));
}

// ------------------------------------------------------------------ the reviewer's shell: read-only

const READ_ONLY_GIT = new Set(['diff', 'log', 'show', 'status', 'rev-parse', 'merge-base', 'ls-files', 'ls-tree', 'blame', 'rev-list',
  'describe', 'cat-file', 'grep', 'shortlog', 'name-rev', 'for-each-ref', 'symbolic-ref']);
const READ_ONLY_PROGRAMS = new Set(['ls', 'cat', 'head', 'tail', 'wc', 'grep', 'rg', 'find', 'sort', 'cut', 'diff', 'pwd',
  'echo', 'printf', 'stat', 'file', 'basename', 'dirname', 'realpath', 'true', 'test', '[', 'get-childitem', 'get-content',
  'select-string', 'get-location', 'test-path', 'resolve-path']);
const FIND_WRITES = new Set(['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls']);

// Why a command is not read-only, or '' when every stage of it is.
function writeReason(commandText, powershell) {
  if (/>|\btee\b|\bout-file\b|\bset-content\b|\badd-content\b/i.test(commandText)) return 'it writes to a file (a redirect, tee or a set or out command)';
  // The parser does not hand back the command a wrapper runs, so a wrapper in command position is refused outright.
  const wrapper = /(?:^|[;&|(`]|\$\()\s*(xargs|env|sudo|exec|nohup|nice|time|timeout|stdbuf|command|builtin)(?=\s|$)/.exec(commandText);
  if (wrapper) return `${wrapper[1]} runs another program, which the reviewer may not`;
  let stages;
  try {
    stages = splitStages(commandText, '.', powershell);
  } catch (error) {
    if (error instanceof ParseFailure) return 'blastradius could not read it';
    throw error;
  }
  for (const stage of stages) {
    const words = stage.words;
    if (!words.length) continue;
    const name = programName(words[0]);
    if (name === 'git') {
      let position = 1;
      while (position < words.length && words[position].startsWith('-')) {
        if (words[position] !== '-C' && words[position] !== '--no-pager') return `git option ${words[position]} is not allowed here`;
        position += words[position] === '-C' ? 2 : 1;
      }
      const subcommand = (words[position] || '').toLowerCase();
      if (!READ_ONLY_GIT.has(subcommand)) return `git ${subcommand || '(none)'} is not read-only`;
      if (words.some((word) => /^--output\b|^--ext-diff$|^--open-files-in-pager\b|^-O/.test(word))) return 'that git option writes or runs a program';
      continue;
    }
    if (!READ_ONLY_PROGRAMS.has(name)) return `${name} is not on the read-only list`;
    if (name === 'find' && words.some((word) => FIND_WRITES.has(word))) return 'find with an action that writes or runs a program';
    if (name === 'sort' && words.some((word) => /^-[A-Za-z]*o|^--output\b/.test(word))) return 'sort -o writes a file';
  }
  return '';
}

function reviewerShellAnswer(hookPayload) {
  const commandText = String((hookPayload.tool_input || {}).command || '');
  const reason = writeReason(commandText, hookPayload.tool_name === 'PowerShell');
  if (!reason) return null;
  return preToolAnswer('deny', sections('Not run: the reviewer is read-only.', `Why: ${reason}.`,
    'For the reviewer:\n  Read with git diff, git log, git show, cat, grep or find.\n  Report what you would change; do not change it.'));
}

// ------------------------------------------------------------------ the gate

function gate(hookPayload) {
  const sessionId = String(hookPayload.session_id || '');
  const toolName = String(hookPayload.tool_name || '');
  if (toolName === 'Skill') return skillAnswer(hookPayload);
  // Before the off check: switching back on must work while blastradius is off.
  const control = controlCall(hookPayload);
  if (control && control.exact) return controlAnswer(control, hookPayload, sessionId);
  if (isOff(loadSession(sessionId))) return null;
  if (hookPayload.agent_type === REVIEWER_TYPE && (toolName === 'Bash' || toolName === 'PowerShell')) return reviewerShellAnswer(hookPayload);
  if (toolName === 'Agent' || toolName === 'Task') return reviewerLaunch(hookPayload, sessionId);
  const creations = recognise(hookPayload).filter((creation) => creation.kind === 'pull request');
  if (!creations.length) return null;
  try { // a pull request is recognised: from here on, any failure denies
    return decide(hookPayload, sessionId, creations);
  } catch (error) {
    return preToolAnswer('deny', sections('Not created: pull request', `Why: blastradius could not weigh it:\n  ${error.message}`,
      'For Claude:\n  Stop and tell the user. They can type /blastradius:off,\n  or start Claude Code with BLASTRADIUS_GATE=off.'));
  }
}

// A pull request whose target the gate cannot know is refused with no override: there is no branch to weigh.
// The wording is lastmile's, so the two plugins refuse one call alike.
function unknownTarget(found, sessionId) {
  if (found.refusal === 'ambiguous') {
    logDecision(sessionId, { decision: 'deny-ambiguous', target: '' });
    return preToolAnswer('deny', sections('Not created: pull request', `Why: ${found.text}.\nFix: name it one way, then try again.`));
  }
  if (found.refusal === 'unreadable') {
    logDecision(sessionId, { decision: 'deny-unreadable', target: '' });
    return preToolAnswer('deny', sections('Not created: pull request', `Why: ${found.text}.`,
      'For Claude:\n  Use gh pr create or glab mr create, or POST to\n  repos/<owner>/<repo>/pulls, then try again.'));
  }
  logDecision(sessionId, { decision: 'deny-unresolved', target: '', directory: found.text });
  return preToolAnswer('deny', sections('Not created: pull request',
    `Why: it runs in a directory blastradius cannot resolve:\n  ${found.text}`,
    'For Claude:\n  Name the directory literally, as an existing path, in cd, pushd,\n'
    + '  Set-Location or git -C (no variable, no substitution), outside any\n'
    + '  group or condition, joined to the creation by &&, then try again.'));
}

function decide(hookPayload, sessionId, creations) {
  const cwd = String(hookPayload.cwd || process.cwd());
  const seen = new Set();
  for (const creation of creations) {
    const found = creationTarget(creation, cwd, String(hookPayload.tool_name || ''));
    if (found.refusal) return unknownTarget(found, sessionId);
    let target = found.target;
    const heading = () => ['Not created: pull request', targetLines(target)].filter(Boolean).join('\n');
    const failed = (lines) => {
      logDecision(sessionId, { decision: 'deny-unweighed', ...targetFields(target) });
      return preToolAnswer('deny', sections(heading(), `Could not weigh the branch:\n${lines.map((line) => `  ${line}`).join('\n')}`,
        'For Claude:\n  Stop and tell the user what blastradius could not read, and the fix.'));
    };
    if (!found.here) return failed(['The working directory is not inside a git repository.']);
    // shortcut: a target the command's directory is not a checkout of (a project named by -R, project_id, or owner and
    // repo) is refused, since its branch cannot be weighed; upgrade by weighing it in a checkout of it listed this
    // session, if refusing such requests gets in the way.
    if (!target.directory) {
      logDecision(sessionId, { decision: 'deny-no-checkout', ...targetFields(target) });
      return preToolAnswer('deny', sections(heading(),
        `Why: blastradius weighs a branch in a local checkout of its repository,\nand the directory this runs in is not one:\n  ${found.here.root}`,
        'For Claude:\n  Run it from a checkout of that repository, with cd joined to it\n  by &&, then try again.'));
    }
    const weight = weigh(target.directory, target.branch);
    if (weight.failure) return failed(weight.failure);
    if (weight.detached) return failed(['HEAD is detached, so there is no branch to weigh.', 'Fix: name the branch with --head or --source-branch.']);
    target = { ...target, branch: weight.branch, tip: weight.tip };
    if (seen.has(branchKey(target))) continue;
    seen.add(branchKey(target));
    const number = noteBranch(sessionId, target, weight);
    if (!weight.isHeavy || reviewedAtTip(target)) {
      logDecision(sessionId, { decision: weight.isHeavy ? 'pass-reviewed' : 'pass-light', ...targetFields(target), tip: target.tip });
      continue;
    }
    logDecision(sessionId, { decision: 'deny-unreviewed', ...targetFields(target), tip: target.tip, heavy: weight.heavy.length });
    return preToolAnswer('deny', sections(heading(), weightSection(weight), reviewSection(target),
      'Choices:\n  1. Review this tip, then create it again: run the blastradius:reviewer\n'
      + '     agent in the foreground, with this line in its brief:\n'
      + `       Target: ${target.directory} ${target.branch}\n`
      + `  2. Create it without a review: the user says so, or types /blastradius:review-ok ${number}`,
      'For Claude:\n'
      + '  Stop and tell the user the weight and the two choices in plain words.\n'
      + '  Skip the review only after the user says so in their own words. Then:\n'
      + '  - first write one line naming the action, for example:\n'
      + '    "You asked to skip the review, so I am sending blastradius\'s review-ok;\n'
      + '    you will be asked to confirm."\n'
      + '  - then send, as the whole command:\n'
      + `      node "${__filename}" control review-ok ${number}\n`
      + '  The user then confirms at the prompt.'));
  }
  return null;
}

// The checkout and branch a reviewer's brief names on its `Target: <checkout> <branch>` line, as { target }; else
// { why }. A hook cannot offer a choice at an agent launch, so the line is required. A path holding spaces is read up
// to the last word, which is the branch: a branch name holds no space.
function briefTarget(hookPayload) {
  const brief = String((hookPayload.tool_input || {}).prompt || '');
  const named = [...new Set([...brief.matchAll(/^[^\w\n]*Target:[ \t]*(.*?)[ \t`*]*$/gm)].map((found) => found[1]))];
  if (!named.length) return { why: 'its brief has no Target: line.' };
  if (named.length > 1) return { why: `its brief names more than one target: ${named.join('; ')}.` };
  const parts = /^(?:"([^"]+)"|'([^']+)'|(.+?))\s+(\S+)$/.exec(named[0]);
  if (!parts) return { why: `its Target: line names no checkout and branch: ${named[0]}` };
  const directory = gitBashDirectory(pathTools.resolve(String(hookPayload.cwd || ''), parts[1] || parts[2] || parts[3]), 'Bash');
  const here = fileSystem.statSync(directory, { throwIfNoEntry: false })?.isDirectory() ? checkoutOf(directory, 3000) : null;
  if (!here) return { why: `its Target: line names ${directory},\nwhich is not a git checkout.` };
  const tip = git(here.root, ['rev-parse', '-q', '--verify', `refs/heads/${parts[4]}`]).output.trim();
  if (!tip) return { why: `its Target: line names branch ${parts[4]},\nwhich ${here.root} does not have.` };
  return { target: { forge: here.forge, host: here.host, repo: here.repo, branch: parts[4], tip, directory: here.root } };
}

// A reviewer runs for the branch its brief names; a third round on that branch needs the user. The tip at launch is
// kept, so record credits the tip that was reviewed.
function reviewerLaunch(hookPayload, sessionId) {
  if (String((hookPayload.tool_input || {}).subagent_type || '') !== REVIEWER_TYPE) return null;
  const found = briefTarget(hookPayload);
  if (!found.target) {
    logDecision(sessionId, { decision: 'deny-no-target', target: '' });
    const listed = numberedTargets(loadSession(sessionId).weighed);
    return preToolAnswer('deny', sections('Not started: blastradius:reviewer', `Why: ${found.why}`,
      listed ? `Branches weighed this session:\n${listed}` : 'No branch has been weighed this session.',
      'For Claude:\n  Add one line to the brief naming the checkout and branch to review,\n'
      + '  then launch it again. The review is recorded for that branch only:\n    Target: <checkout> <branch>'));
  }
  const target = found.target;
  const number = noteBranch(sessionId, target, weigh(target.directory, target.branch));
  const state = loadFile(branchFile(target));
  const rounds = countOf(state.rounds);
  if (rounds >= roundsAllowed(state)) {
    logDecision(sessionId, { decision: 'deny-round', ...targetFields(target), rounds });
    return preToolAnswer('deny', sections(`Not started: review round ${rounds + 1}\n${targetLines(target)}`,
      `Why: ${rounds} review rounds have run on this branch; one more needs the user.`,
      'Choices:\n  1. Stop, and give the user the findings still open.\n'
      + `  2. Run one more round: the user says so, or types /blastradius:round ${number}`,
      'For Claude:\n'
      + '  Stop and tell the user the open findings and the two choices.\n'
      + '  Ask for another round only after the user says so in their own words. Then:\n'
      + '  - first write one line naming the action, for example:\n'
      + '    "You asked for another review, so I am sending blastradius\'s round;\n'
      + '    you will be asked to confirm."\n'
      + '  - then send, as the whole command:\n'
      + `      node "${__filename}" control round ${number}\n`
      + '  The user then confirms at the prompt.'));
  }
  const callId = String(hookPayload.tool_use_id || '');
  if (callId) {
    updateSession(sessionId, (latest) => {
      latest.review_calls = Object.fromEntries(Object.entries({ ...(latest.review_calls || {}), [callId]: target.tip }).slice(-20));
    });
  }
  return null;
}

// ------------------------------------------------------------------ reminders

const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

function remind(hookPayload) {
  const sessionId = String(hookPayload.session_id || '');
  const state = loadSession(sessionId);
  if (isOff(state)) return null;
  const toolName = String(hookPayload.tool_name || '');
  const repo = repoRoot(String(hookPayload.cwd || ''));
  const weight = repo ? weigh(repo) : null;
  const weightText = weight && !weight.failure ? `Branch ${weight.branch} so far:\n${weightSection(weight).replace(/^/gm, '  ')}` : '';
  if (EDIT_TOOLS.has(toolName)) {
    const key = `${state.turn || 0}|${hookPayload.agent_id || 'main'}`;
    if ((state.reminded || []).includes(key)) return null;
    updateSession(sessionId, (latest) => { latest.reminded = [...(latest.reminded || []), key].slice(-50); });
    return preToolContext(sections('blastradius: first edit this turn. Say the weight in one line before you go on.', weightText,
      'Heavy is the default. Light only with every condition, stated, for example:\n'
      + '  "Classified light: additive, no golden touched, no CI, covered by existing\n  tests, no new dependency."'));
  }
  if ((toolName === 'Agent' || toolName === 'Task') && String((hookPayload.tool_input || {}).subagent_type || '') !== REVIEWER_TYPE) {
    return preToolContext(sections('blastradius: you are delegating. Put the weight in the brief.', weightText,
      'Write in the brief:\n  - heavy or light;\n  - for heavy, that a review is recorded before the pull request;\n'
      + '  - that a fix round on a heavy change is heavy too.'));
  }
  return null;
}

// ------------------------------------------------------------------ record

function record(hookPayload) {
  const sessionId = String(hookPayload.session_id || '');
  const session = loadSession(sessionId);
  const pending = (session.control_calls || {})[String(hookPayload.tool_use_id || '')];
  if (pending) { // the gate answered this very call; for off, review-ok and round the user confirmed it
    updateSession(sessionId, (latest) => { delete (latest.control_calls || {})[hookPayload.tool_use_id]; });
    const outcome = runAction(pending.action, hookPayload, sessionId, { pinned: pending.target });
    return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: `blastradius ${pending.action} (${clockTime()}): ${outcome}` } };
  }
  if (controlCall(hookPayload)) {
    return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'blastradius did nothing: its control form works '
      + `only as the whole command, alone: node "${__filename}" control <action>. ${VALID_CONTROL}` } };
  }
  const toolName = String(hookPayload.tool_name || '');
  if ((toolName !== 'Agent' && toolName !== 'Task') || String((hookPayload.tool_input || {}).subagent_type || '') !== REVIEWER_TYPE) return null;
  if (isOff(session)) return null;
  const toolResponse = hookPayload.tool_response || {};
  if (toolResponse.status === 'async_launched') {
    return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'blastradius did not record this review: it runs in '
      + 'the background, so its report is not here. Run the reviewer in the foreground.' } };
  }
  const found = briefTarget(hookPayload);
  if (!found.target) {
    logDecision(sessionId, { decision: 'review-not-recorded', target: '' });
    return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: `blastradius did not record this review: ${found.why}` } };
  }
  const target = found.target;
  const callId = String(hookPayload.tool_use_id || '');
  const stored = callId ? (session.review_calls || {})[callId] : undefined;
  const launchedAt = isTip(stored) ? stored : '';
  if (stored !== undefined) updateSession(sessionId, (latest) => { delete (latest.review_calls || {})[callId]; });
  const moved = Boolean(launchedAt) && launchedAt !== target.tip;
  const agentId = String(toolResponse.agentId || '');
  const counted = Boolean(launchedAt) && !moved
    && (reportHasFields(agentReport(toolResponse)) || (Boolean(agentId) && listOf(session.reviewed_agents).includes(agentId)));
  const state = updateFile(branchFile(target), (latest) => {
    latest.rounds = countOf(latest.rounds) + 1;
    if (counted) latest.reviewed_tips = [...new Set([...listOf(latest.reviewed_tips), target.tip])].slice(-20);
  });
  logDecision(sessionId, { decision: counted ? 'review-recorded' : 'review-not-counted', ...targetFields(target), tip: target.tip, rounds: state.rounds });
  const round = `Round ${state.rounds} of ${roundsAllowed(state)} is used.`;
  let note = `blastradius did not count this review: its report has no Necessity: and Sizing: lines. ${round}`;
  // With no tip kept at launch (blastradius off then, the gate disabled, a hook timeout), which tip was read is unknown.
  if (!launchedAt) {
    note = `blastradius did not count this review: the gate did not see it start, so the tip it read is unknown${
      reportHasFields(agentReport(toolResponse)) ? '' : ', and its report has no Necessity: and Sizing: lines'}. Run the reviewer again. ${round}`;
  }
  if (!callId) note = `blastradius did not count this review: the call has no tool_use_id, so blastradius cannot tie the review to a tip. ${round}`;
  if (moved) note = `blastradius did not count this review: ${target.branch} moved from ${launchedAt.slice(0, 7)} to ${shortTip(target)} while it ran. ${round}`;
  if (counted) note = `blastradius recorded this review for tip ${shortTip(target)} (round ${state.rounds} of ${roundsAllowed(state)}).`;
  return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: `${note}\n${targetLines(target)}` } };
}

// The reviewer's report must state necessity and sizing; it is kept going once when it does not.
function reviewer(hookPayload) {
  if (String(hookPayload.agent_type || '') !== REVIEWER_TYPE) return null;
  const sessionId = String(hookPayload.session_id || '');
  if (isOff(loadSession(sessionId))) return null;
  if (reportHasFields(String(hookPayload.last_assistant_message || ''))) {
    const agentId = String(hookPayload.agent_id || '');
    if (agentId) updateSession(sessionId, (latest) => { latest.reviewed_agents = [...listOf(latest.reviewed_agents), agentId].slice(-50); });
    return null;
  }
  if (hookPayload.stop_hook_active) return null;
  return { decision: 'block', reason: sections('Not finished: the review report has no Necessity: and Sizing: lines.',
    'Add them before you end:\n  Necessity: does each part of the change need to exist? Name any that does not.\n'
    + '  Sizing: is the change the smallest that fully solves the task? Name what is more than that.') };
}

// ------------------------------------------------------------------ core, user commands

function skillCore(skillFile = SKILL_FILE) {
  let skillText = '';
  try {
    skillText = fileSystem.readFileSync(skillFile, 'utf8').replace(/\r\n/g, '\n');
  } catch (error) {
    return '';
  }
  const section = /^## Core\n[\s\S]*?(?=^## |(?![\s\S]))/m.exec(skillText);
  if (!section) return '';
  // The model gets the real script path, as Claude Code substitutes it when it renders a plugin skill.
  const core = section[0].trim().split('${CLAUDE_PLUGIN_ROOT}').join(PLUGIN_ROOT);
  if (core.length <= CORE_CHARACTER_CAP) return core;
  return core.slice(0, CORE_CHARACTER_CAP) + `\n[blastradius: core cut at ${CORE_CHARACTER_CAP} characters; read the rest in ${skillFile}]`;
}

function session(hookPayload) {
  if (isOff(loadSession(String(hookPayload.session_id || '')))) return null;
  const core = skillCore();
  return core ? { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: core } } : null;
}

function subagent(hookPayload) {
  const core = skillCore();
  if (!core || isOff(loadSession(String(hookPayload.session_id || '')))) return null;
  return { hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: core } };
}

function statusReport(hookPayload, sessionId) {
  const state = loadSession(sessionId);
  const lines = [`blastradius is ${isOff(state) || gateMode() === 'off' ? 'OFF' : 'ON'} for this session${gateMode() === 'remind' ? ' (remind only: nothing is blocked)' : ''}.`];
  const here = checkoutOf(String(hookPayload.cwd || ''), 3000);
  const weight = here ? weigh(here.root) : null;
  if (weight && weight.failure) lines.push(`Could not weigh ${here.root}:`, ...weight.failure.map((line) => `  ${line}`));
  else if (weight) {
    const target = { forge: here.forge, host: here.host, repo: here.repo, branch: weight.branch, tip: weight.tip, directory: here.root };
    lines.push(targetLines(target), '', weightSection(weight), '', weight.isHeavy ? reviewSection(target) : 'Review: not needed for a light branch.');
  }
  const weighed = refusedTargets(state.weighed).map((entry) => `${numberedTargets([entry])}\n   Weight: ${entry.weight || 'not read'}; `
    + `${reviewedAtTip(entry) ? 'review recorded for this tip' : 'no review recorded for this tip'}`);
  if (weighed.length) lines.push('', `Weighed this session (blastradius review ok <n> or round ok <n> picks one):\n${weighed.join('\n')}`);
  return lines.join('\n');
}

// off, on, reset, review-ok and round; a repeat changes nothing and says so. `chosen` is review-ok's or round's
// choice: { pinned } from the control form, or { choice } (a number, or '') typed by the user.
function runAction(action, hookPayload, sessionId, chosen = {}) {
  if (NUMBERED_ACTIONS.includes(action)) return branchAction(action, sessionId, chosen);
  logDecision(sessionId, { decision: `user-${action}` });
  const state = loadSession(sessionId);
  if (action === 'status') return statusReport(hookPayload, sessionId);
  if (action === 'off') {
    if (isOff(state)) return `blastradius was already OFF, since ${state.off_at}. Nothing changed.`;
    updateSession(sessionId, (latest) => { latest.off = true; latest.off_at = clockTime(); });
    return 'blastradius is OFF for this session.\nType /blastradius:on to turn it back on.';
  }
  if (action === 'on') {
    if (!isOff(state)) return 'blastradius was already ON. Nothing changed.';
    updateSession(sessionId, (latest) => { delete latest.off; delete latest.off_at; });
    return 'blastradius is ON again for this session.';
  }
  if (action === 'reset') {
    updateSession(sessionId, (latest) => { for (const key of Object.keys(latest)) delete latest[key]; });
    return `blastradius is ON${isOff(state) ? ' again' : ''}. This session's blastradius state is cleared.`;
  }
  return '';
}

// review-ok and round, for one branch weighed this session: the one the control form pinned, else the one chosen.
// The answer names it in full. review-ok covers the tip the list shows, not one the branch has moved to since.
function branchAction(action, sessionId, { pinned, choice } = {}) {
  const state = loadSession(sessionId);
  const chosen = pinned ? { target: pinned } : chooseBranch(state, choice);
  logDecision(sessionId, { decision: `user-${action}`, ...targetFields(chosen.target), ...(chosen.target ? { tip: chosen.target.tip } : {}) });
  if (!chosen.target) {
    return [`Nothing ${action === 'round' ? 'allowed' : 'accepted'}: ${chosen.why}`, numberedTargets(chosen.list),
      chosen.list.length ? `To choose, type blastradius ${action === 'round' ? 'round ok' : 'review ok'} <n> or /blastradius:${action} <n>.` : '']
      .filter(Boolean).join('\n');
  }
  const target = chosen.target;
  if (action === 'review-ok') {
    if (listOf(loadFile(branchFile(target)).user_ok_tips).includes(target.tip)) {
      return `Already accepted: the tip below counts as reviewed. Nothing changed.\n${targetLines(target)}`;
    }
    updateFile(branchFile(target), (latest) => { latest.user_ok_tips = [...listOf(latest.user_ok_tips), target.tip].slice(-20); });
    return `Accepted: the tip below counts as reviewed, by your say-so.\n${targetLines(target)}\nA new commit needs a review again.`;
  }
  const key = branchKey(target);
  const recent = state.round_granted && state.round_granted.key === key && Date.now() - state.round_granted.epoch < 60000;
  if (recent) return `Already allowed at ${state.round_granted.clock}. Nothing changed: a repeat within a minute adds no round.\n${targetLines(target)}`;
  const after = updateFile(branchFile(target), (latest) => { latest.extra_rounds = countOf(latest.extra_rounds) + 1; });
  updateSession(sessionId, (latest) => { latest.round_granted = { key, clock: clockTime(), epoch: Date.now() }; });
  return `Allowed: one more review round on the branch below (${countOf(after.rounds)} run, ${roundsAllowed(after)} allowed).\n${targetLines(target)}`;
}

const ALL_ACTIONS = [...READ_ONLY_ACTIONS, ...LOOSENING_ACTIONS];
const TYPED_ACTIONS = { status: 'status', 'on': 'on', off: 'off', 'review ok': 'review-ok', 'round ok': 'round', reset: 'reset' };

// UserPromptExpansion fires only when the user types the command, never when the model calls the Skill tool, so a
// typed /blastradius:<action> is the user's own act. The outcome goes to the model as context; nothing is blocked.
function expand(hookPayload) {
  const named = /^blastradius:([a-z-]+)$/.exec(String(hookPayload.command_name || ''));
  if (!named || !ALL_ACTIONS.includes(named[1])) return null;
  const sessionId = String(hookPayload.session_id || '');
  const outcome = runAction(named[1], hookPayload, sessionId, { choice: String(hookPayload.command_args || '').trim() });
  return { hookSpecificOutput: { hookEventName: 'UserPromptExpansion',
    additionalContext: `blastradius /blastradius:${named[1]} (${clockTime()}): ${outcome}\nHandled by blastradius when the user typed the command.` } };
}

function prompt(hookPayload) {
  const sessionId = String(hookPayload.session_id || '');
  const typed = /^\s*blastradius\s+(status|on|off|reset|review\s+ok|round\s+ok)(?:\s+(\d+))?\s*[.!]?\s*$/i.exec(String(hookPayload.prompt || ''));
  if (!typed) {
    pruneOldState();
    updateSession(sessionId, (latest) => { latest.turn = (latest.turn || 0) + 1; });
    return null;
  }
  const commandWord = typed[1].toLowerCase().split(/\s+/).join(' ');
  if (typed[2] && !NUMBERED_ACTIONS.includes(TYPED_ACTIONS[commandWord])) return null; // a number elsewhere makes it a message to Claude
  const outcome = runAction(TYPED_ACTIONS[commandWord], hookPayload, sessionId, { choice: typed[2] || '' });
  // Claude Code shows a UserPromptSubmit block under its own "blocked by hook" label; this text says what happened.
  const message = `blastradius ${commandWord} (${clockTime()}): ${outcome}\nHandled by blastradius; nothing was sent to Claude.`;
  return { decision: 'block', reason: message, hookSpecificOutput: { hookEventName: 'UserPromptSubmit', suppressOriginalPrompt: true } };
}

// ------------------------------------------------------------------ entry point

const ROLES = { gate, remind, record, reviewer, session, subagent, prompt, expand };

function readPayload() {
  const chunks = [];
  let total = 0;
  const chunk = Buffer.alloc(65536);
  const giveUpAt = Date.now() + 5000;
  for (;;) {
    let bytesRead = 0;
    try {
      bytesRead = fileSystem.readSync(0, chunk, 0, chunk.length, null);
    } catch (error) {
      if (error.code === 'EAGAIN' && Date.now() < giveUpAt) {
        sleepMilliseconds(10);
        continue;
      }
      if (error.code === 'EOF' || error.code === 'EAGAIN') break;
      throw error;
    }
    if (bytesRead === 0) break;
    chunks.push(Buffer.from(chunk.subarray(0, bytesRead)));
    total += bytesRead;
    if (total > MAX_PAYLOAD_BYTES) throw new Error('the hook input is larger than 8 MB, so it was not checked');
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^﻿/, ''));
}

// Answer one hook call. Always exits 0; writes nothing when there is nothing to say.
function main(roleName) {
  const role = ROLES[roleName];
  let response = null;
  if (role && gateMode() !== 'off' && !disabledHooks().has(roleName)) {
    try {
      const hookPayload = readPayload();
      response = hookPayload && typeof hookPayload === 'object' ? role(hookPayload) : null;
    } catch (error) { // before a pull request is recognised, every failure lets the call through
      response = { systemMessage: `blastradius could not run its ${roleName} check, so this went ahead unchecked: ${error.message}` };
    }
  }
  if (response) fileSystem.writeSync(1, JSON.stringify(response));
  process.exitCode = 0;
}

// Run as `node blastradius.js control <action>` (the model's control form): the hooks around the call do the work.
if (require.main === module && process.argv[2] === 'control') {
  process.stdout.write(`blastradius control ${process.argv[3] || ''}: blastradius's own answer comes with this call's result. `
    + 'If there is none, nothing changed: send the command alone, exactly as the blastradius skill gives it.\n');
}

module.exports = { main, ROLES, gate, remind, record, reviewer, session, subagent, prompt, expand, skillCore, weigh, pathLists,
  globPattern, writeReason, loadSession, updateSession, loadFile, branchFile, branchKey, stateDir, CORE_CHARACTER_CAP, REVIEWER_TYPE };
