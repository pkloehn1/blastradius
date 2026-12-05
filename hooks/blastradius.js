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
const { splitStages, programName, recognise, ParseFailure } = require('./lastmile-shell.js');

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
// Two kinds: one file per session (off, turn, pending control calls), and one file per repository and
// branch (review rounds and the tips they covered), which outlives the session that wrote it.

function stateDir() {
  const pluginData = String(process.env.CLAUDE_PLUGIN_DATA || '').trim();
  return pluginData || pathTools.join(require('node:os').tmpdir(), 'blastradius-state');
}

function sessionFile(sessionId) {
  return pathTools.join(stateDir(), 'sessions', `${String(sessionId || 'none').replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
}

function branchFile(repo, branch) {
  const key = require('node:crypto').createHash('sha256').update(`${repo}\n${branch}`).digest('hex').slice(0, 32);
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

// The nearest ancestor holding .git, found without running git.
function repoRoot(directory) {
  let candidate = pathTools.resolve(directory || '.');
  for (;;) {
    if (fileSystem.existsSync(pathTools.join(candidate, '.git'))) return candidate;
    const parent = pathTools.dirname(candidate);
    if (parent === candidate) return '';
    candidate = parent;
  }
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

// Every path the branch changes, against its merge base with the default branch: committed, staged,
// unstaged and untracked. Returns the weight, or the failure lines when git cannot say.
function weigh(repo) {
  const tipResult = git(repo, ['rev-parse', '-q', '--verify', 'HEAD']);
  if (tipResult.missing || tipResult.timedOut) return { failure: gitFailure(tipResult, 'reading the branch tip') };
  if (tipResult.status !== 0) return { failure: ['This repository has no commit yet, so there is nothing to weigh.'] };
  const tip = tipResult.output.trim();
  const branch = git(repo, ['symbolic-ref', '-q', '--short', 'HEAD']).output.trim() || `detached at ${tip.slice(0, 7)}`;
  const base = defaultRef(repo);
  if (base.failure) return base;
  const mergeBase = git(repo, ['merge-base', 'HEAD', base.ref]);
  if (mergeBase.status !== 0) return { failure: gitFailure(mergeBase, `finding where ${branch} left ${base.ref}`) };
  const changed = git(repo, ['diff', '--name-status', '-M', '-z', mergeBase.output.trim(), '--']);
  if (changed.status !== 0) return { failure: gitFailure(changed, 'listing the changed paths') };
  const untracked = git(repo, ['ls-files', '--others', '--exclude-standard', '-z']);
  if (untracked.status !== 0) return { failure: gitFailure(untracked, 'listing untracked files') };
  const changes = [];
  const fields = changed.output.split('\0').filter(Boolean);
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
  for (const filePath of untracked.output.split('\0').filter(Boolean)) changes.push({ status: '?', path: filePath });
  const lists = pathLists();
  const heavy = [];
  for (const change of changes) {
    const reason = pathReason(lists, change);
    if (reason) heavy.push({ path: change.path, reason });
  }
  return { repo, branch, tip, base: base.ref, changes, heavy, isHeavy: heavy.length > 0 };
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

function branchState(weight) {
  return loadFile(branchFile(weight.repo, weight.branch));
}

function reviewedAtTip(weight) {
  const state = branchState(weight);
  return (state.reviewed_tips || []).includes(weight.tip) || (state.user_ok_tips || []).includes(weight.tip);
}

function reviewSection(weight) {
  const state = branchState(weight);
  const tips = state.reviewed_tips || [];
  if ((state.user_ok_tips || []).includes(weight.tip)) return `Review: the user accepted tip ${shortTip(weight)} without one.`;
  if (tips.includes(weight.tip)) return `Review: recorded for tip ${shortTip(weight)}.`;
  const earlier = tips.length ? `\n  The last review covered ${tips[tips.length - 1].slice(0, 7)}; the branch has moved since.` : '';
  return `Review: none recorded for tip ${shortTip(weight)}.${earlier}\n  Rounds on this branch: ${state.rounds || 0} of ${roundsAllowed(state)}.`;
}

function roundsAllowed(state) {
  return ROUNDS_WITHOUT_USER + (state.extra_rounds || 0);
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
const CONTROL_EXACT = /^\s*node(?:\.exe)?\s+(?:"([^"$`]+)"|'([^']+)'|([^\s"'$`;&|<>()]+))\s+control\s+([A-Za-z-]+)\s*$/;
const CONTROL_MENTION = /blastradius\.js\b[\s\S]*\bcontrol\b/;
// Claude Code can show a permission prompt in these modes (permission-modes docs); in any other, an ask never reaches the user.
const PROMPTING_MODES = new Set(['default', 'acceptEdits', 'plan', 'auto']);
const USER_COMMAND = { off: '/blastradius:off (or type: blastradius off)', 'review-ok': '/blastradius:review-ok (or type: blastradius review ok)',
  round: '/blastradius:round (or type: blastradius round ok)' };
const VALID_CONTROL = 'Valid actions: status, on (sent at once); off, review-ok, round (the user confirms each).';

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
  return { exact: true, action: found[4].toLowerCase() };
}

// The repository, branch and tip a review action is about, or the lines saying why there is none.
function reviewTarget(hookPayload) {
  const repo = repoRoot(String(hookPayload.cwd || ''));
  if (!repo) return { failure: ['The working directory is not inside a git repository.'] };
  const tipResult = git(repo, ['rev-parse', '-q', '--verify', 'HEAD']);
  if (tipResult.status !== 0) return { failure: gitFailure(tipResult, 'reading the branch tip') };
  const tip = tipResult.output.trim();
  const branch = git(repo, ['symbolic-ref', '-q', '--short', 'HEAD']).output.trim() || `detached at ${tip.slice(0, 7)}`;
  return { repo, branch, tip };
}

function controlAnswer(control, hookPayload, sessionId) {
  const action = control.action;
  if (![...READ_ONLY_ACTIONS, ...LOOSENING_ACTIONS].includes(action)) {
    return preToolAnswer('deny', sections(`Not done: blastradius has no action "${action}".`,
      'Valid actions:\n  status, on              sent at once\n  off, review-ok, round   the user confirms each',
      'For Claude:\n  Pick the one the user asked for, or ask them which they mean.'));
  }
  const callId = String(hookPayload.tool_use_id || '');
  if (!callId) return preToolAnswer('deny', sections(`Not done: blastradius ${action}`, 'Why: this call has no tool_use_id,\nso blastradius cannot tie the action to it.'));
  const loosening = LOOSENING_ACTIONS.includes(action);
  if (loosening && hookPayload.agent_id) {
    logDecision(sessionId, { decision: 'deny-subagent-control', action });
    return preToolAnswer('deny', sections(`Not done: blastradius ${action}`, 'Why: a subagent cannot send it, and has no override.',
      'For the subagent:\n  Report to your caller what you wanted and why.'));
  }
  const mode = String(hookPayload.permission_mode || '');
  if (loosening && !PROMPTING_MODES.has(mode)) {
    logDecision(sessionId, { decision: 'deny-no-prompt', action, mode });
    return preToolAnswer('deny', sections(`Not done: blastradius ${action}`,
      `Why: in permission mode "${mode || 'unknown'}" Claude Code cannot ask the user to confirm,\n`
      + `so blastradius takes ${action} only from the user.`,
      `For Claude:\n  Tell the user they can type ${USER_COMMAND[action]}.`));
  }
  const pending = { action };
  if (action === 'review-ok' || action === 'round') {
    const target = reviewTarget(hookPayload);
    if (target.failure) return preToolAnswer('deny', sections(`Not done: blastradius ${action}`, `Why:\n${target.failure.map((line) => `  ${line}`).join('\n')}`));
    Object.assign(pending, target);
  }
  updateSession(sessionId, (latest) => { latest.control_calls = { ...(latest.control_calls || {}), [callId]: pending }; });
  logDecision(sessionId, { decision: loosening ? 'ask-control' : 'allow-control', action });
  if (!loosening) return preToolAnswer('allow', `blastradius ${action}`);
  const question = {
    off: 'blastradius: switch blastradius OFF for this session?',
    'review-ok': `blastradius: count this tip as reviewed, without a review?\nRepository: ${pending.repo}\nBranch: ${pending.branch} (tip ${String(pending.tip).slice(0, 7)})`,
    round: `blastradius: allow one more review round on this branch?\nRepository: ${pending.repo}\nBranch: ${pending.branch}`,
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
  if (loadSession(sessionId).off) return null;
  if (hookPayload.agent_type === REVIEWER_TYPE && (toolName === 'Bash' || toolName === 'PowerShell')) return reviewerShellAnswer(hookPayload);
  if (toolName === 'Agent' || toolName === 'Task') return roundAnswer(hookPayload, sessionId);
  const creations = recognise(hookPayload).filter((creation) => creation.kind === 'pull request');
  if (!creations.length) return null;
  try { // a pull request is recognised: from here on, any failure denies
    return decide(hookPayload, sessionId, creations);
  } catch (error) {
    return preToolAnswer('deny', sections('Not created: pull request', `Why: blastradius could not weigh it:\n  ${error.message}`,
      'For Claude:\n  Stop and tell the user. They can type /blastradius:off,\n  or start Claude Code with BLASTRADIUS_GATE=off.'));
  }
}

function decide(hookPayload, sessionId, creations) {
  const cwd = String(hookPayload.cwd || '');
  const seen = new Set();
  for (const creation of creations) {
    const resolvable = creation.directory && fileSystem.existsSync(creation.directory);
    const repo = repoRoot(resolvable ? creation.directory : cwd);
    if (seen.has(repo)) continue;
    seen.add(repo);
    const heading = `Not created: pull request\nRepository: ${repo || 'none found'}`;
    const failed = (lines) => {
      logDecision(sessionId, { decision: 'deny-unweighed', repo });
      return preToolAnswer('deny', sections(heading, `Could not weigh the branch:\n${lines.map((line) => `  ${line}`).join('\n')}`,
        'For Claude:\n  Stop and tell the user what blastradius could not read, and the fix.'));
    };
    if (!repo) return failed(['The working directory is not inside a git repository.']);
    if (creation.repoSlug) {
      const origin = git(repo, ['remote', 'get-url', 'origin']).output.trim().toLowerCase();
      if (!origin.includes(creation.repoSlug.toLowerCase().replace(/\.git$/, ''))) {
        return failed([`The request is for ${creation.repoSlug}, which is not this checkout's origin.`,
          'blastradius can only weigh the checkout it runs in.']);
      }
    }
    const weight = weigh(repo);
    if (weight.failure) return failed(weight.failure);
    if (!weight.isHeavy || reviewedAtTip(weight)) {
      logDecision(sessionId, { decision: weight.isHeavy ? 'pass-reviewed' : 'pass-light', repo, tip: weight.tip });
      continue;
    }
    logDecision(sessionId, { decision: 'deny-unreviewed', repo, tip: weight.tip, heavy: weight.heavy.length });
    return preToolAnswer('deny', sections(`${heading}\nBranch: ${weight.branch} (tip ${shortTip(weight)})`,
      weightSection(weight), reviewSection(weight),
      'Choices:\n  1. Review this tip, then create it again:\n     run the blastradius:reviewer agent in the foreground\n'
      + '  2. Create it without a review: the user says so, or types /blastradius:review-ok',
      'For Claude:\n'
      + '  Stop and tell the user the weight and the two choices in plain words.\n'
      + '  Skip the review only after the user says so in their own words. Then:\n'
      + '  - first write one line naming the action, for example:\n'
      + '    "You asked to skip the review, so I am sending blastradius\'s review-ok;\n'
      + '    you will be asked to confirm."\n'
      + '  - then send, as the whole command:\n'
      + `      node "${__filename}" control review-ok\n`
      + '  The user then confirms at the prompt.'));
  }
  return null;
}

// A third review round on one branch needs the user.
function roundAnswer(hookPayload, sessionId) {
  if (String((hookPayload.tool_input || {}).subagent_type || '') !== REVIEWER_TYPE) return null;
  const target = reviewTarget(hookPayload);
  if (target.failure) return null; // nothing to count against; the pull request gate still weighs the branch
  const state = loadFile(branchFile(target.repo, target.branch));
  const rounds = state.rounds || 0;
  if (rounds < roundsAllowed(state)) return null;
  logDecision(sessionId, { decision: 'deny-round', repo: target.repo, branch: target.branch, rounds });
  return preToolAnswer('deny', sections(`Not started: review round ${rounds + 1}\nRepository: ${target.repo}\nBranch: ${target.branch}`,
    `Why: ${rounds} review rounds have run on this branch; one more needs the user.`,
    'Choices:\n  1. Stop, and give the user the findings still open.\n'
    + '  2. Run one more round: the user says so, or types /blastradius:round',
    'For Claude:\n'
    + '  Stop and tell the user the open findings and the two choices.\n'
    + '  Ask for another round only after the user says so in their own words. Then:\n'
    + '  - first write one line naming the action, for example:\n'
    + '    "You asked for another review, so I am sending blastradius\'s round;\n'
    + '    you will be asked to confirm."\n'
    + '  - then send, as the whole command:\n'
    + `      node "${__filename}" control round\n`
    + '  The user then confirms at the prompt.'));
}

// ------------------------------------------------------------------ reminders

const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

function remind(hookPayload) {
  const sessionId = String(hookPayload.session_id || '');
  const state = loadSession(sessionId);
  if (state.off) return null;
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
    const outcome = runAction(pending.action, hookPayload, sessionId, pending);
    return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: `blastradius ${pending.action} (${clockTime()}): ${outcome}` } };
  }
  if (controlCall(hookPayload)) {
    return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'blastradius did nothing: its control form works '
      + `only as the whole command, alone: node "${__filename}" control <action>. ${VALID_CONTROL}` } };
  }
  const toolName = String(hookPayload.tool_name || '');
  if ((toolName !== 'Agent' && toolName !== 'Task') || String((hookPayload.tool_input || {}).subagent_type || '') !== REVIEWER_TYPE) return null;
  if (session.off) return null;
  const toolResponse = hookPayload.tool_response || {};
  if (toolResponse.status === 'async_launched') {
    return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'blastradius did not record this review: it runs in '
      + 'the background, so its report is not here. Run the reviewer in the foreground.' } };
  }
  const target = reviewTarget(hookPayload);
  if (target.failure) return null;
  const counted = reportHasFields(agentReport(toolResponse)) || (session.reviewed_agents || []).includes(String(toolResponse.agentId || ''));
  const state = updateFile(branchFile(target.repo, target.branch), (latest) => {
    latest.rounds = (latest.rounds || 0) + 1;
    if (counted) latest.reviewed_tips = [...new Set([...(latest.reviewed_tips || []), target.tip])].slice(-20);
  });
  logDecision(sessionId, { decision: counted ? 'review-recorded' : 'review-not-counted', repo: target.repo, tip: target.tip, rounds: state.rounds });
  const note = counted
    ? `blastradius recorded this review for tip ${target.tip.slice(0, 7)} of ${target.branch} (round ${state.rounds} of ${roundsAllowed(state)}).`
    : `blastradius did not count this review: its report has no Necessity: and Sizing: lines. Round ${state.rounds} of ${roundsAllowed(state)} is used.`;
  return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: note } };
}

// The reviewer's report must state necessity and sizing; it is kept going once when it does not.
function reviewer(hookPayload) {
  if (String(hookPayload.agent_type || '') !== REVIEWER_TYPE) return null;
  const sessionId = String(hookPayload.session_id || '');
  if (loadSession(sessionId).off) return null;
  if (reportHasFields(String(hookPayload.last_assistant_message || ''))) {
    updateSession(sessionId, (latest) => { latest.reviewed_agents = [...(latest.reviewed_agents || []), String(hookPayload.agent_id || '')].slice(-50); });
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
  if (loadSession(String(hookPayload.session_id || '')).off) return null;
  const core = skillCore();
  return core ? { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: core } } : null;
}

function subagent(hookPayload) {
  const core = skillCore();
  if (!core || loadSession(String(hookPayload.session_id || '')).off) return null;
  return { hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: core } };
}

function statusReport(hookPayload, sessionId) {
  const state = loadSession(sessionId);
  const lines = [`blastradius is ${state.off || gateMode() === 'off' ? 'OFF' : 'ON'} for this session${gateMode() === 'remind' ? ' (remind only: nothing is blocked)' : ''}.`];
  const repo = repoRoot(String(hookPayload.cwd || ''));
  if (!repo) return lines.join('\n');
  const weight = weigh(repo);
  if (weight.failure) return [...lines, `Could not weigh ${repo}:`, ...weight.failure.map((line) => `  ${line}`)].join('\n');
  return [...lines, `Repository: ${repo}`, `Branch: ${weight.branch} (tip ${shortTip(weight)})`, '', weightSection(weight), '',
    weight.isHeavy ? reviewSection(weight) : 'Review: not needed for a light branch.'].join('\n');
}

// off, on, reset, review-ok and round; a repeat changes nothing and says so.
function runAction(action, hookPayload, sessionId, pending = {}) {
  logDecision(sessionId, { decision: `user-${action}` });
  const state = loadSession(sessionId);
  if (action === 'status') return statusReport(hookPayload, sessionId);
  if (action === 'off') {
    if (state.off) return `blastradius was already OFF, since ${state.off_at}. Nothing changed.`;
    updateSession(sessionId, (latest) => { latest.off = true; latest.off_at = clockTime(); });
    return 'blastradius is OFF for this session.\nType /blastradius:on to turn it back on.';
  }
  if (action === 'on') {
    if (!state.off) return 'blastradius was already ON. Nothing changed.';
    updateSession(sessionId, (latest) => { delete latest.off; delete latest.off_at; });
    return 'blastradius is ON again for this session.';
  }
  if (action === 'reset') {
    updateSession(sessionId, (latest) => { for (const key of Object.keys(latest)) delete latest[key]; });
    return `blastradius is ON${state.off ? ' again' : ''}. This session's blastradius state is cleared.`;
  }
  const target = pending.repo ? pending : reviewTarget(hookPayload);
  if (target.failure) return `Nothing changed: ${target.failure.join(' ')}`;
  const where = `${target.branch} (tip ${target.tip.slice(0, 7)})`;
  if (action === 'review-ok') {
    const before = loadFile(branchFile(target.repo, target.branch));
    if ((before.user_ok_tips || []).includes(target.tip)) return `Already accepted: ${where} counts as reviewed. Nothing changed.`;
    updateFile(branchFile(target.repo, target.branch), (latest) => { latest.user_ok_tips = [...(latest.user_ok_tips || []), target.tip].slice(-20); });
    return `Accepted: ${where} counts as reviewed, by your say-so.\nA new commit needs a review again.`;
  }
  const recent = state.round_granted && state.round_granted.key === `${target.repo}|${target.branch}` && Date.now() - state.round_granted.epoch < 60000;
  if (recent) return `Already allowed at ${state.round_granted.clock}. Nothing changed: a repeat within a minute adds no round.`;
  const after = updateFile(branchFile(target.repo, target.branch), (latest) => { latest.extra_rounds = (latest.extra_rounds || 0) + 1; });
  updateSession(sessionId, (latest) => { latest.round_granted = { key: `${target.repo}|${target.branch}`, clock: clockTime(), epoch: Date.now() }; });
  return `Allowed: one more review round on ${target.branch} (${after.rounds || 0} run, ${roundsAllowed(after)} allowed).`;
}

const ALL_ACTIONS = [...READ_ONLY_ACTIONS, ...LOOSENING_ACTIONS];
const TYPED_ACTIONS = { status: 'status', 'on': 'on', off: 'off', 'review ok': 'review-ok', 'round ok': 'round', reset: 'reset' };

// UserPromptExpansion fires only when the user types the command, never when the model calls the Skill tool, so a
// typed /blastradius:<action> is the user's own act. The outcome goes to the model as context; nothing is blocked.
function expand(hookPayload) {
  const named = /^blastradius:([a-z-]+)$/.exec(String(hookPayload.command_name || ''));
  if (!named || !ALL_ACTIONS.includes(named[1])) return null;
  const sessionId = String(hookPayload.session_id || '');
  const outcome = runAction(named[1], hookPayload, sessionId);
  return { hookSpecificOutput: { hookEventName: 'UserPromptExpansion',
    additionalContext: `blastradius /blastradius:${named[1]} (${clockTime()}): ${outcome}\nHandled by blastradius when the user typed the command.` } };
}

function prompt(hookPayload) {
  const sessionId = String(hookPayload.session_id || '');
  const typed = /^\s*blastradius\s+(status|on|off|reset|review\s+ok|round\s+ok)\s*[.!]?\s*$/i.exec(String(hookPayload.prompt || ''));
  if (!typed) {
    pruneOldState();
    updateSession(sessionId, (latest) => { latest.turn = (latest.turn || 0) + 1; });
    return null;
  }
  const commandWord = typed[1].toLowerCase().split(/\s+/).join(' ');
  const outcome = runAction(TYPED_ACTIONS[commandWord], hookPayload, sessionId);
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
  globPattern, writeReason, loadSession, updateSession, loadFile, branchFile, stateDir, CORE_CHARACTER_CAP, REVIEWER_TYPE };
