'use strict';
// Hook payloads in the documented input shapes, in; decisions out, against scratch git repositories.

const test = require('node:test');
const assert = require('node:assert/strict');
const fileSystem = require('node:fs');
const operatingSystem = require('node:os');
const pathTools = require('node:path');
const childProcess = require('node:child_process');
const crypto = require('node:crypto');

const PLUGIN_ROOT = pathTools.join(__dirname, '..');
const SCRIPT = pathTools.join(PLUGIN_ROOT, 'hooks', 'blastradius.js');
const scratch = fileSystem.mkdtempSync(pathTools.join(operatingSystem.tmpdir(), 'blastradius-test-'));
Object.assign(process.env, { CLAUDE_PLUGIN_DATA: pathTools.join(scratch, 'state') });
for (const variable of ['BLASTRADIUS_GATE', 'BLASTRADIUS_DISABLE', 'BLASTRADIUS_GIT']) delete process.env[variable];
const blastradius = require('../hooks/blastradius.js');

const GIT_IDENTITY = ['-c', 'commit.gpgsign=false', '-c', 'user.name=blastradius-test', '-c', 'user.email=test@example.invalid', '-c', 'init.defaultBranch=main'];
const REPORT = 'Findings: none\nNecessity: every part is needed\nSizing: smallest complete change\nVerdict: ready';

function gitIn(repo, ...gitArguments) {
  return childProcess.execFileSync('git', [...GIT_IDENTITY, '-C', repo, ...gitArguments], { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
}

function writeFiles(repo, files) {
  for (const [name, content] of Object.entries(files)) {
    fileSystem.mkdirSync(pathTools.dirname(pathTools.join(repo, name)), { recursive: true });
    fileSystem.writeFileSync(pathTools.join(repo, name), content);
  }
}

function commit(repo, files, message = 'change') {
  writeFiles(repo, files);
  gitIn(repo, 'add', '-A');
  gitIn(repo, 'commit', '-m', message);
}

// A repository with an origin whose HEAD is main, and a work branch checked out.
function makeRepo(name, branch = 'feat/work') {
  const remote = pathTools.join(scratch, `${name}.git`);
  const work = pathTools.join(scratch, name);
  childProcess.execFileSync('git', [...GIT_IDENTITY, 'init', '--bare', remote], { stdio: 'ignore' });
  childProcess.execFileSync('git', [...GIT_IDENTITY, 'init', work], { stdio: 'ignore' });
  commit(work, { 'README.md': 'scratch\n', 'src/app.js': 'module.exports = 1;\n', 'tests/app.test.js': '// a test\n' }, 'initial');
  for (const gitArguments of [['remote', 'add', 'origin', remote], ['push', '-u', 'origin', 'main'], ['remote', 'set-head', 'origin', 'main'],
    ['switch', '-c', branch]]) gitIn(work, ...gitArguments);
  return work;
}

let callNumber = 0;
function toolPayload(commandText, sessionId, cwd, extra = {}) {
  callNumber += 1;
  return { session_id: sessionId, transcript_path: pathTools.join(scratch, 'transcript.jsonl'), cwd, permission_mode: 'default',
    hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: commandText, description: 'run' },
    tool_use_id: `toolu_${String(callNumber).padStart(6, '0')}`, ...extra };
}

function ranPayload(payload, toolResponse = { stdout: '', stderr: '', interrupted: false }) {
  return { ...payload, hook_event_name: 'PostToolUse', tool_response: toolResponse };
}

function agentPayload(sessionId, cwd, subagentType = 'blastradius:reviewer', extra = {}) {
  return toolPayload('', sessionId, cwd, { tool_name: 'Agent', tool_input: { subagent_type: subagentType, prompt: 'Review the branch', description: 'review' }, ...extra });
}

function finishedReview(payload, text = REPORT, agentId = 'agent-1') {
  return ranPayload(payload, { status: 'completed', agentId, content: [{ type: 'text', text }], totalTokens: 10 });
}

function outcome(response) {
  if (!response) return 'silent';
  const specific = response.hookSpecificOutput || {};
  return specific.permissionDecision || response.decision || (specific.additionalContext ? 'context' : 'message');
}

const reasonOf = (response) => ((response || {}).hookSpecificOutput || {}).permissionDecisionReason || '';
const contextOf = (response) => ((response || {}).hookSpecificOutput || {}).additionalContext || '';
const createRequest = (sessionId, cwd, extra = {}) => blastradius.gate(toolPayload('gh pr create -t "Add it" -b "Body"', sessionId, cwd, extra));
const controlForm = (action) => `node "${SCRIPT}" control ${action}`;

const LAUNCHER = JSON.parse(fileSystem.readFileSync(pathTools.join(PLUGIN_ROOT, 'hooks', 'hooks.json'), 'utf8')).hooks;
const GATE_COMMAND = LAUNCHER.PreToolUse[0].hooks[0].command;

// Run a role as Claude Code would: the hooks.json command line through a shell, payload on stdin.
function runHook(roleName, payload, environment = {}, shell = 'sh') {
  const commandLine = GATE_COMMAND.replace("main('gate')", `main('${roleName}')`);
  const shellArguments = isPowerShell(shell) ? ['-NoProfile', '-Command', commandLine] : ['-c', commandLine];
  const result = childProcess.spawnSync(shell, shellArguments, {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    env: { ...process.env, CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, ...environment }, encoding: 'utf8', timeout: 120000,
  });
  return { stdout: result.stdout || '', status: result.status };
}

function isPowerShell(shell) {
  return shell === 'pwsh' || shell === 'powershell';
}

const hasShell = (name) => childProcess.spawnSync(name, isPowerShell(name) ? ['-NoProfile', '-Command', 'exit 0'] : ['-c', 'exit 0']).status === 0;

test.after(() => fileSystem.rmSync(scratch, { recursive: true, force: true, maxRetries: 5 }));

// ------------------------------------------------------------------ the copy of lastmile's shell parsing

test('the copied lastmile region hashes to its recorded value, and matches lastmile where a checkout is found', (context) => {
  const copyText = fileSystem.readFileSync(pathTools.join(PLUGIN_ROOT, 'hooks', 'lastmile-shell.js'), 'utf8');
  const region = copyText.slice(copyText.indexOf('// >>> copied region begins\n') + '// >>> copied region begins\n'.length,
    copyText.indexOf('// <<< copied region ends'));
  const copied = require('../hooks/lastmile-shell.js');
  assert.equal(crypto.createHash('sha256').update(region).digest('hex'), copied.COPIED_SHA256, 'the copy was edited: copy it again from lastmile');
  const candidates = [process.env.LASTMILE_SOURCE, pathTools.join(PLUGIN_ROOT, '..', 'lastmile', 'hooks', 'lastmile.js')].filter(Boolean);
  const source = candidates.find((candidate) => fileSystem.existsSync(candidate));
  if (!source) {
    context.diagnostic('no lastmile checkout found beside this one (set LASTMILE_SOURCE to compare with it)');
    return;
  }
  const sourceText = fileSystem.readFileSync(source, 'utf8');
  const sourceRegion = sourceText.slice(sourceText.indexOf('// ------------------------------------------------------------------ shell parsing\n'),
    sourceText.indexOf('// ------------------------------------------------------------------ the gate\n'));
  assert.equal(sourceRegion, region, `lastmile's region at ${source} differs from the copy taken at ${copied.COPIED_FROM}`);
});

// ------------------------------------------------------------------ the weight

test('the weight: light only when every path is a new test or documentation; heavy names each path and why', () => {
  const repo = makeRepo('weights');
  commit(repo, { 'README.md': 'more\n', 'docs/guide.md': 'a guide\n', 'tests/new.test.js': '// new\n' });
  let weight = blastradius.weigh(repo);
  assert.equal(weight.isHeavy, false, 'new tests and documentation are light');
  assert.equal(weight.changes.length, 3);
  writeFiles(repo, { 'notes.txt': 'untracked\n' });
  assert.equal(blastradius.weigh(repo).changes.length, 4, 'untracked files count');
  const cases = [
    [{ 'src/app.js': 'module.exports = 2;\n' }, 'src/app.js', 'nothing shows it light'],
    [{ '.github/workflows/ci.yml': 'on: push\n' }, '.github/workflows/ci.yml', 'CI and release path'],
    [{ 'package.json': '{}\n' }, 'package.json', 'dependencies'],
    [{ 'skills/demo/SKILL.md': '# demo\n' }, 'skills/demo/SKILL.md', 'public surface or data shape'],
    [{ 'tests/__snapshots__/app.snap': 'x\n' }, 'tests/__snapshots__/app.snap', 'pinned output'],
    [{ 'tests/app.test.js': '// changed\n' }, 'tests/app.test.js', 'changes an existing test'],
    [{ 'web/locales/en.json': '{}\n' }, 'web/locales/en.json', 'user-visible output'],
    [{ 'CODEOWNERS': '* @someone\n' }, 'CODEOWNERS', 'required checks or repository configuration'],
    [{ 'SECURITY.md': 'report here\n' }, 'SECURITY.md', 'security or privacy policy'],
  ];
  for (const [files, filePath, reason] of cases) {
    const caseRepo = makeRepo(`weight-${filePath.replace(/[^a-z]/gi, '-')}`);
    commit(caseRepo, files);
    weight = blastradius.weigh(caseRepo);
    assert.equal(weight.isHeavy, true, filePath);
    assert.deepEqual(weight.heavy, [{ path: filePath, reason }], filePath);
  }
  const removed = makeRepo('weight-removed');
  gitIn(removed, 'rm', '-q', 'tests/app.test.js');
  assert.deepEqual(blastradius.weigh(removed).heavy, [{ path: 'tests/app.test.js', reason: 'removes a test' }], 'staged changes count');
  const renamed = makeRepo('weight-renamed');
  commit(renamed, { '.github/workflows/old.yml': 'on: push\n' });
  gitIn(renamed, 'push', '-q', 'origin', 'HEAD:main');
  gitIn(renamed, 'fetch', '-q', 'origin');
  fileSystem.mkdirSync(pathTools.join(renamed, 'docs'), { recursive: true });
  gitIn(renamed, 'mv', '.github/workflows/old.yml', 'docs/old.md');
  assert.equal(blastradius.weigh(renamed).heavy[0].reason, 'CI and release path', 'a path moved off the heavy list is still heavy');
});

test('the path lists come from SKILL.md, and a pattern without a slash matches at any depth', () => {
  const lists = blastradius.pathLists();
  assert.deepEqual(lists.heavy.map((entry) => entry.reason), ['CI and release path', 'pinned output', 'public surface or data shape',
    'required checks or repository configuration', 'security or privacy policy', 'dependencies', 'user-visible output']);
  assert.deepEqual(lists.light.map((entry) => entry.reason), ['new test', 'documentation']);
  assert.ok(blastradius.globPattern('package.json').test('apps/web/package.json'));
  assert.ok(!blastradius.globPattern('.github/workflows/**').test('docs/.github/workflows/ci.yml'), 'a slash anchors at the root');
  assert.ok(blastradius.globPattern('**/migrations/**').test('db/migrations/001.sql'));
  assert.ok(!blastradius.globPattern('*.md').test('docs/guide.mdx'));
  // A Windows checkout or copy can carry CRLF line ends, whatever .gitattributes asks of a clone.
  const skillFile = pathTools.join(PLUGIN_ROOT, 'skills', 'blastradius', 'SKILL.md');
  const crlfSkill = pathTools.join(scratch, 'SKILL-crlf.md');
  fileSystem.writeFileSync(crlfSkill, fileSystem.readFileSync(skillFile, 'utf8').replace(/\r?\n/g, '\r\n'));
  assert.deepEqual(blastradius.pathLists(crlfSkill), lists, 'a SKILL.md with CRLF line ends gives the same lists');
  assert.equal(blastradius.skillCore(crlfSkill), blastradius.skillCore(), 'and the same core');
});

// ------------------------------------------------------------------ the pull request gate

test('a pull request on a heavy branch is denied until a review is recorded for its tip', () => {
  const repo = makeRepo('review-flow');
  commit(repo, { 'src/app.js': 'module.exports = 2;\n' });
  const denial = createRequest('flow', repo);
  assert.equal(outcome(denial), 'deny');
  const tip = gitIn(repo, 'rev-parse', 'HEAD').trim().slice(0, 7);
  assert.equal(reasonOf(denial), [
    'Not created: pull request', `Repository: ${repo}`, `Branch: feat/work (tip ${tip})`, '',
    'Weight: heavy (1 of 1 changed paths)', '  - src/app.js: nothing shows it light', '',
    `Review: none recorded for tip ${tip}.`, '  Rounds on this branch: 0 of 2.', '',
    'Choices:', '  1. Review this tip, then create it again:', '     run the blastradius:reviewer agent in the foreground',
    '  2. Create it without a review: the user says so, or types /blastradius:review-ok', '',
    'For Claude:', '  Stop and tell the user the weight and the two choices in plain words.',
    '  Skip the review only after the user says so in their own words. Then:',
    '  - first write one line naming the action, for example:',
    '    "You asked to skip the review, so I am sending blastradius\'s review-ok;', '    you will be asked to confirm."',
    '  - then send, as the whole command:', `      node "${SCRIPT}" control review-ok`, '  The user then confirms at the prompt.',
  ].join('\n'));
  for (const commandText of ['glab mr create -t x', 'gh api repos/own/name/pulls -X POST -f title=x -f head=a -f base=main',
    'cd . && gh pr create --fill']) {
    assert.equal(outcome(blastradius.gate(toolPayload(commandText, 'flow', repo))), 'deny', commandText);
  }
  assert.equal(outcome(blastradius.gate(toolPayload('', 'flow', repo, { tool_name: 'mcp__github__create_pull_request', tool_input: { title: 'x' } }))), 'deny');
  assert.equal(outcome(blastradius.gate(toolPayload('echo "gh pr create"', 'flow', repo))), 'silent', 'a mention creates nothing');
  blastradius.record(finishedReview(agentPayload('flow', repo)));
  assert.equal(outcome(createRequest('flow', repo)), 'silent', 'a review recorded for this tip lets it through');
  commit(repo, { 'src/app.js': 'module.exports = 3;\n' }, 'fix round');
  const again = reasonOf(createRequest('flow', repo));
  assert.match(again, /The last review covered [0-9a-f]{7}; the branch has moved since\./, 'a fix round needs its own review');
  assert.match(again, /Rounds on this branch: 1 of 2\./);
  const light = makeRepo('review-light');
  commit(light, { 'docs/more.md': 'words\n' });
  assert.equal(outcome(createRequest('flow', light)), 'silent', 'a light branch needs no review');
  assert.equal(outcome(createRequest('flow', repo, { agent_id: 'worker', agent_type: 'general-purpose' })), 'deny', 'subagents too');
});

test('a review counts only with Necessity: and Sizing:, in the foreground; the reviewer is kept going once without them', () => {
  const repo = makeRepo('review-fields');
  commit(repo, { 'src/app.js': 'module.exports = 2;\n' });
  const bare = blastradius.record(finishedReview(agentPayload('fields', repo), 'Looks fine to me.'));
  assert.match(contextOf(bare), /did not count this review: its report has no Necessity: and Sizing: lines\. Round 1 of 2 is used\./);
  assert.equal(outcome(createRequest('fields', repo)), 'deny');
  const background = blastradius.record(ranPayload(agentPayload('fields', repo), { status: 'async_launched', agentId: 'bg', outputFile: 'x' }));
  assert.match(contextOf(background), /runs in the background/);
  const stopPayload = { session_id: 'fields', transcript_path: 'x', cwd: repo, permission_mode: 'default', hook_event_name: 'SubagentStop',
    stop_hook_active: false, agent_id: 'agent-9', agent_type: 'blastradius:reviewer', agent_transcript_path: 'y', last_assistant_message: 'All good.' };
  const kept = blastradius.reviewer(stopPayload);
  assert.equal(kept.decision, 'block');
  assert.match(kept.reason, /^Not finished: the review report has no Necessity: and Sizing: lines\.\n\n/);
  assert.equal(blastradius.reviewer({ ...stopPayload, stop_hook_active: true }), null, 'once only');
  assert.equal(blastradius.reviewer({ ...stopPayload, agent_type: 'Explore' }), null, 'other agents are not checked');
  assert.equal(blastradius.reviewer({ ...stopPayload, last_assistant_message: REPORT }), null);
  // The final report reached the hook at SubagentStop even when the Agent result holds only a hand-back note.
  blastradius.record(finishedReview(agentPayload('fields', repo), 'Handed back to the caller.', 'agent-9'));
  assert.equal(outcome(createRequest('fields', repo)), 'silent');
});

test('a third review round on one branch needs the user; other agents are never counted', () => {
  const repo = makeRepo('rounds');
  commit(repo, { 'src/app.js': 'module.exports = 2;\n' });
  for (let round = 0; round < 2; round += 1) {
    assert.equal(outcome(blastradius.gate(agentPayload('rounds', repo))), 'silent', `round ${round + 1} runs`);
    blastradius.record(finishedReview(agentPayload('rounds', repo), 'no fields'));
  }
  const third = blastradius.gate(agentPayload('rounds', repo));
  assert.equal(outcome(third), 'deny');
  assert.match(reasonOf(third), /^Not started: review round 3\n.*\nBranch: feat\/work\n\nWhy: 2 review rounds have run on this branch; one more needs the user\./);
  assert.match(reasonOf(third), /types \/blastradius:round/);
  assert.equal(outcome(blastradius.gate(agentPayload('rounds', repo, 'Explore'))), 'silent');
  const granted = blastradius.expand({ session_id: 'rounds', cwd: repo, hook_event_name: 'UserPromptExpansion', expansion_type: 'slash_command',
    command_name: 'blastradius:round', command_args: '', command_source: 'plugin', prompt: '/blastradius:round', permission_mode: 'default' });
  assert.match(contextOf(granted), /Allowed: one more review round on feat\/work \(2 run, 3 allowed\)\./);
  assert.equal(outcome(blastradius.gate(agentPayload('rounds', repo))), 'silent', 'the user allowed one more');
});

test('the reviewer shell is read-only; other agents and the main session are not limited', () => {
  const repo = makeRepo('read-only');
  const reviewerCall = (commandText, toolName = 'Bash') => outcome(blastradius.gate(toolPayload(commandText, 'ro', repo,
    { tool_name: toolName, agent_id: 'agent-1', agent_type: 'blastradius:reviewer' })));
  for (const commandText of ['git diff --stat origin/main', 'git -C . log --oneline -5', 'git --no-pager show HEAD', 'cat README.md | wc -l',
    'grep -rn "x" src', 'find . -name "*.js"', 'git ls-files | sort -u','git merge-base HEAD origin/HEAD && git diff $(git merge-base HEAD origin/HEAD)']) {
    assert.equal(reviewerCall(commandText), 'silent', commandText);
  }
  for (const commandText of ['git commit -am x', 'echo x > notes.txt', 'git diff --output=out.txt', 'rm -rf src', 'find . -delete',
    'git -c alias.nb="switch -c" nb x', 'cat README.md | tee copy.md', 'sed -i s/a/b/ README.md', 'git push origin HEAD',
    "bash -c 'git commit -m x'", 'npm install', 'echo "$(git checkout -b y)"', 'sort -o out.txt README.md', 'sort -uo out.txt README.md',
    'uniq README.md out.txt', 'git grep -Ovim x', 'git grep --open-files-in-pager=vim x', 'find . -name x | xargs rm', 'env rm -rf src', 'cat x; nohup rm x']) {
    assert.equal(reviewerCall(commandText), 'deny', commandText);
  }
  assert.equal(reviewerCall('Set-Content x.txt hi', 'PowerShell'), 'deny');
  assert.match(reasonOf(blastradius.gate(toolPayload('git commit -am x', 'ro', repo, { agent_id: 'agent-1', agent_type: 'blastradius:reviewer' }))),
    /^Not run: the reviewer is read-only\.\n\nWhy: git commit is not read-only\.\n\nFor the reviewer:/);
  assert.equal(outcome(blastradius.gate(toolPayload('git commit -am x', 'ro', repo, { agent_id: 'agent-2', agent_type: 'general-purpose' }))), 'silent');
  assert.equal(outcome(blastradius.gate(toolPayload('git commit -am x', 'ro', repo))), 'silent');
  const agentText = fileSystem.readFileSync(pathTools.join(PLUGIN_ROOT, 'agents', 'reviewer.md'), 'utf8');
  assert.match(agentText, /^---\nname: reviewer\ndescription: .+\ntools: Read, Grep, Glob, Bash\n---\n/, 'no Write or Edit tool');
  assert.match(agentText, /^Necessity: /m);
  assert.match(agentText, /^Sizing: /m);
});

// ------------------------------------------------------------------ failures name the real cause

test('a branch that cannot be weighed is denied with the real cause and its fix', () => {
  const repo = makeRepo('causes');
  commit(repo, { 'src/app.js': 'module.exports = 2;\n' });
  process.env.BLASTRADIUS_GIT = pathTools.join(scratch, 'no-such-git');
  try {
    const missing = reasonOf(createRequest('causes', repo));
    assert.match(missing, /^Not created: pull request\nRepository: .*\n\nCould not weigh the branch:\n {2}git was not found\.\n {2}Fix: install git\. If it is installed, start Claude Code from a new terminal:\n {7}a terminal opened before the install does not see it\./);
  } finally {
    delete process.env.BLASTRADIUS_GIT;
  }
  const noDefault = pathTools.join(scratch, 'no-default');
  childProcess.execFileSync('git', [...GIT_IDENTITY, 'init', '-b', 'trunk', noDefault], { stdio: 'ignore' });
  commit(noDefault, { 'src/app.js': 'x\n' });
  assert.match(reasonOf(createRequest('causes', noDefault)), /No default branch was found to weigh against\.\n {2}Fix: run `git remote set-head origin --auto`, or create a main branch\./);
  const outside = fileSystem.mkdtempSync(pathTools.join(operatingSystem.tmpdir(), 'blastradius-nogit-'));
  assert.match(reasonOf(createRequest('causes', outside)), /The working directory is not inside a git repository\./);
  fileSystem.rmSync(outside, { recursive: true, force: true });
  assert.match(reasonOf(blastradius.gate(toolPayload('gh pr create -R someone/else -t x', 'causes', repo))),
    /The request is for someone\/else, which is not this checkout's origin\./);
  const broken = runHook('gate', '{oops');
  assert.equal(broken.status, 0);
  assert.match(broken.stdout, /could not run its gate check, so this went ahead unchecked/, 'unreadable input lets the call through, visibly');
});

// ------------------------------------------------------------------ three routes to each action

function expandPayload(action, sessionId, cwd) {
  return { session_id: sessionId, transcript_path: 'x', cwd, permission_mode: 'default', hook_event_name: 'UserPromptExpansion',
    expansion_type: 'slash_command', command_name: `blastradius:${action}`, command_args: '', command_source: 'plugin', prompt: `/blastradius:${action}` };
}

test('slash commands: a typed /blastradius:<action> is carried out by the expand hook, without a block', () => {
  const repo = makeRepo('slash');
  commit(repo, { 'src/app.js': 'module.exports = 2;\n' });
  const off = blastradius.expand(expandPayload('off', 'slash', repo));
  assert.equal(off.decision, undefined);
  assert.match(contextOf(off), /^blastradius \/blastradius:off \(\d\d:\d\d:\d\d\): blastradius is OFF for this session\./);
  assert.equal(outcome(createRequest('slash', repo)), 'silent', 'off means off');
  assert.match(contextOf(blastradius.expand(expandPayload('off', 'slash', repo))), /already OFF, since \d\d:\d\d:\d\d\. Nothing changed/);
  assert.match(contextOf(blastradius.expand(expandPayload('on', 'slash', repo))), /blastradius is ON again/);
  const status = contextOf(blastradius.expand(expandPayload('status', 'slash', repo)));
  assert.match(status, /blastradius is ON for this session\.\nRepository: .*\nBranch: feat\/work \(tip [0-9a-f]{7}\)\n\nWeight: heavy/);
  assert.match(contextOf(blastradius.expand(expandPayload('review-ok', 'slash', repo))), /Accepted: feat\/work \(tip [0-9a-f]{7}\) counts as reviewed/);
  assert.equal(outcome(createRequest('slash', repo)), 'silent', 'the user accepted this tip');
  assert.match(contextOf(blastradius.expand(expandPayload('review-ok', 'slash', repo))), /Already accepted/);
  commit(repo, { 'src/app.js': 'module.exports = 3;\n' });
  assert.equal(outcome(createRequest('slash', repo)), 'deny', 'a new commit needs a review again');
  for (const other of ['lastmile:off', 'blastradius:blastradius', 'blastradius:reset', 'blastradius:offx']) {
    assert.equal(blastradius.expand({ ...expandPayload('off', 'slash', repo), command_name: other }), null, other);
  }
  const launched = runHook('expand', expandPayload('status', 'slash-launch', repo));
  assert.match(JSON.parse(launched.stdout).hookSpecificOutput.additionalContext, /blastradius is ON/);
});

test('skill files: two the model may run, three only the user may, and the gate refuses the model those three', () => {
  for (const action of ['status', 'on', 'off', 'review-ok', 'round']) {
    const skillText = fileSystem.readFileSync(pathTools.join(PLUGIN_ROOT, 'skills', action, 'SKILL.md'), 'utf8');
    const userOnly = ['off', 'review-ok', 'round'].includes(action);
    assert.match(skillText, new RegExp(`^---\\nname: ${action}\\n`));
    assert.equal(/^disable-model-invocation: true$/m.test(skillText), userOnly, `${action}: user-only is ${userOnly}`);
    assert.equal(skillText.includes(`node "\${CLAUDE_PLUGIN_ROOT}/hooks/blastradius.js" control ${action}`), !userOnly);
  }
  for (const action of ['off', 'review-ok', 'round']) {
    const refusal = blastradius.gate({ ...toolPayload('', 'skill', scratch), tool_name: 'Skill', tool_input: { skill: `blastradius:${action}` } });
    assert.match(reasonOf(refusal), new RegExp(`^Not done: /blastradius:${action} is the user's own command\\.`));
  }
  assert.equal(outcome(blastradius.gate({ ...toolPayload('', 'skill', scratch), tool_name: 'Skill', tool_input: { skill: 'blastradius:status' } })), 'silent');
});

test('control form: read-only actions run at once, only as the whole command; record applies only the call the gate answered', () => {
  const repo = makeRepo('control');
  const status = toolPayload(controlForm('status'), 'ctl', repo);
  assert.equal(outcome(blastradius.gate(status)), 'allow');
  assert.match(contextOf(blastradius.record(ranPayload(status))), /^blastradius status \(\d\d:\d\d:\d\d\): blastradius is ON for this session\./);
  assert.equal(outcome(blastradius.gate(toolPayload(`node "${PLUGIN_ROOT}/hooks/blastradius.js" control status`, 'ctl', repo))), 'allow');
  assert.equal(outcome(blastradius.gate(toolPayload(controlForm('on'), 'ctl', repo, { tool_name: 'PowerShell' }))), 'allow');
  const copy = pathTools.join(scratch, 'blastradius.js');
  fileSystem.copyFileSync(SCRIPT, copy);
  for (const commandText of [`${controlForm('status')} && echo done`, `${controlForm('off')}; rm -rf build`, `${controlForm('status')} | cat`,
    `${controlForm('status')} > out.txt`, `echo $(${controlForm('status')})`, `node "${SCRIPT}" control $(whoami)`, `node "${copy}" control off`]) {
    const payload = toolPayload(commandText, 'ctl-chained', repo);
    assert.equal(outcome(blastradius.gate(payload)), 'silent', commandText);
    assert.match(contextOf(blastradius.record(ranPayload(payload))), /^blastradius did nothing: .*whole command, alone/, commandText);
  }
  assert.equal(blastradius.loadSession('ctl-chained').off, undefined);
  blastradius.expand(expandPayload('off', 'ctl-off', repo));
  const backOn = toolPayload(controlForm('on'), 'ctl-off', repo);
  assert.equal(outcome(blastradius.gate(backOn)), 'allow', 'on is answered while off');
  assert.match(contextOf(blastradius.record(ranPayload(backOn))), /blastradius is ON again/);
  const ran = childProcess.spawnSync(process.execPath, [SCRIPT, 'control', 'off'], { encoding: 'utf8' });
  assert.match(ran.stdout, /^blastradius control off: .*If there is none, nothing changed/);
});

test('control form: off, review-ok and round are asked, applied only when confirmed; refused to subagents and where no prompt reaches the user', () => {
  const repo = makeRepo('loosen');
  commit(repo, { 'src/app.js': 'module.exports = 2;\n' });
  const tip = gitIn(repo, 'rev-parse', 'HEAD').trim().slice(0, 7);
  const reviewOk = toolPayload(controlForm('review-ok'), 'loosen', repo);
  assert.equal(reasonOf(blastradius.gate(reviewOk)), ['blastradius: count this tip as reviewed, without a review?', `Repository: ${repo}`,
    `Branch: feat/work (tip ${tip})`, '', 'Approve only if you asked for it.'].join('\n'));
  assert.equal(outcome(createRequest('loosen', repo)), 'deny', 'asking changes nothing: a No never reaches record');
  assert.match(contextOf(blastradius.record(ranPayload(reviewOk))), /^blastradius review-ok \(\d\d:\d\d:\d\d\): Accepted: feat\/work/);
  assert.equal(outcome(createRequest('loosen', repo)), 'silent');
  assert.match(contextOf(blastradius.record(ranPayload(reviewOk))), /did nothing/, 'one confirmation applies once');
  const off = toolPayload(controlForm('off'), 'loosen', repo);
  assert.equal(reasonOf(blastradius.gate(off)), 'blastradius: switch blastradius OFF for this session?\n\nApprove only if you asked for it.');
  blastradius.record(ranPayload(off));
  assert.equal(blastradius.loadSession('loosen').off, true);
  assert.match(reasonOf(blastradius.gate(toolPayload(controlForm('round'), 'loosen', repo))), /^blastradius: allow one more review round on this branch\?/);
  for (const action of ['off', 'review-ok', 'round']) {
    assert.match(reasonOf(blastradius.gate(toolPayload(controlForm(action), 'sub', repo, { agent_id: 'worker', agent_type: 'general-purpose' }))),
      new RegExp(`^Not done: blastradius ${action}\\n\\nWhy: a subagent cannot send it, and has no override\\.`));
    for (const mode of ['bypassPermissions', 'dontAsk', 'someNewMode', undefined]) {
      const denial = reasonOf(blastradius.gate(toolPayload(controlForm(action), 'modes', repo, { permission_mode: mode })));
      assert.match(denial, new RegExp(`cannot ask the user to confirm,[\\s\\S]*type /blastradius:${action}`), `${action} under ${mode}`);
    }
    for (const mode of ['default', 'acceptEdits', 'plan', 'auto']) {
      assert.equal(outcome(blastradius.gate(toolPayload(controlForm(action), 'modes', repo, { permission_mode: mode }))), 'ask', `${action} under ${mode}`);
    }
  }
  assert.equal(outcome(blastradius.gate(toolPayload(controlForm('status'), 'sub', repo, { agent_id: 'worker' }))), 'allow', 'a subagent may read');
  assert.match(reasonOf(blastradius.gate(toolPayload(controlForm('skip'), 'loosen', repo))),
    /^Not done: blastradius has no action "skip"\.\n\nValid actions:\n {2}status, on +sent at once\n {2}off, review-ok, round +the user confirms each/);
  assert.equal(outcome(blastradius.gate({ ...toolPayload(controlForm('status'), 'loosen', repo), tool_use_id: undefined })), 'deny');
});

test('typed phrases: whole prompt only, each answer echoes the command and time, and a repeat is harmless', () => {
  const repo = makeRepo('typed');
  const answer = (promptText) => blastradius.prompt({ session_id: 'typed', prompt: promptText, cwd: repo, hook_event_name: 'UserPromptSubmit' });
  const off = answer('blastradius off');
  assert.equal(off.decision, 'block');
  assert.equal(off.hookSpecificOutput.suppressOriginalPrompt, true);
  assert.match(off.reason, /^blastradius off \(\d\d:\d\d:\d\d\): blastradius is OFF for this session\.\nType \/blastradius:on to turn it back on\.\nHandled by blastradius; nothing was sent to Claude\.$/);
  assert.match(answer('  Blastradius OFF. ').reason, /already OFF/);
  assert.match(answer('blastradius on').reason, /ON again/);
  assert.match(answer('blastradius review ok').reason, /Accepted: feat\/work/);
  assert.match(answer('blastradius round ok').reason, /Allowed: one more review round/);
  assert.match(answer('blastradius round ok').reason, /Already allowed at .*Nothing changed: a repeat within a minute adds no round\./);
  assert.match(answer('blastradius reset').reason, /state is cleared/);
  assert.equal(answer('please run blastradius off'), null, 'a phrase inside a sentence is not a command');
  assert.equal(answer('blastradius off and then on'), null);
});

// ------------------------------------------------------------------ reminders, core and injection

test('reminders: the weight at the first edit of each turn, and at every delegation that is not a review', () => {
  const repo = makeRepo('remind');
  commit(repo, { '.github/workflows/ci.yml': 'on: push\n' });
  const edit = (extra = {}) => blastradius.remind(toolPayload('', 'remind', repo, { tool_name: 'Edit', tool_input: { file_path: pathTools.join(repo, 'x') }, ...extra }));
  blastradius.prompt({ session_id: 'remind', prompt: 'go', cwd: repo });
  const first = contextOf(edit());
  assert.match(first, /^blastradius: first edit this turn\. Say the weight in one line before you go on\.\n\nBranch feat\/work so far:\n {2}Weight: heavy \(1 of 1 changed paths\)\n {4}- \.github\/workflows\/ci\.yml: CI and release path/);
  assert.equal(edit(), null, 'once a turn');
  assert.equal(outcome(edit({ agent_id: 'worker' })), 'context', 'each subagent gets its own first edit');
  blastradius.prompt({ session_id: 'remind', prompt: 'next', cwd: repo });
  assert.equal(outcome(edit()), 'context', 'and the next turn again');
  const delegated = contextOf(blastradius.remind(agentPayload('remind', repo, 'general-purpose')));
  assert.match(delegated, /^blastradius: you are delegating\. Put the weight in the brief\./);
  assert.match(delegated, /a fix round on a heavy change is heavy too/);
  assert.equal(blastradius.remind(agentPayload('remind', repo)), null, 'the reviewer needs no brief reminder');
});

test('the core: under the hook-output cap, holds the rules, and is what session start and every subagent get', () => {
  const core = blastradius.skillCore();
  assert.ok(core.startsWith('## Core') && core.length < blastradius.CORE_CHARACTER_CAP);
  const flat = core.replace(/\s+/g, ' ');
  for (const needle of ['Heavy is the default', 'CI or the release path', 'pinned output', 'dependencies', 'concurrency or time handling',
    'Classified light: additive, no golden touched, no CI, covered by existing tests, no new dependency.', 'blastradius:reviewer',
    'A third review round on one branch needs the user', 'write the weight and what it requires into the brief',
    'A fix round on a heavy change is heavy', `node "${PLUGIN_ROOT}/hooks/blastradius.js" control <action>`, 'No hook can check that line']) {
    assert.ok(flat.includes(needle), needle);
  }
  assert.ok(!core.includes('${CLAUDE_PLUGIN_ROOT}'));
  assert.equal(blastradius.session({ session_id: 'core', cwd: scratch }).hookSpecificOutput.additionalContext, core);
  assert.equal(blastradius.subagent({ session_id: 'core' }).hookSpecificOutput.additionalContext, core);
  const longSkill = pathTools.join(scratch, 'long.md');
  fileSystem.writeFileSync(longSkill, `## Core\n${'word '.repeat(4000)}\n## Next\n`);
  const cut = blastradius.skillCore(longSkill);
  assert.ok(cut.length < 10000 && /core cut at 9000 characters/.test(cut), 'printed text never passes the hook-output cap');
  const skillText = fileSystem.readFileSync(pathTools.join(PLUGIN_ROOT, 'skills', 'blastradius', 'SKILL.md'), 'utf8');
  assert.match(skillText, /^## Delegation\n/m);
  assert.match(skillText, /^## Fix rounds\n\nA fix round on a heavy change is itself heavy\./m);
  blastradius.expand(expandPayload('off', 'core-off', scratch));
  assert.equal(blastradius.session({ session_id: 'core-off', cwd: scratch }), null);
  assert.equal(blastradius.subagent({ session_id: 'core-off' }), null);
});

// ------------------------------------------------------------------ beside lastmile

// Claude Code's documented precedence when several PreToolUse hooks answer one call: deny > defer > ask > allow.
function combined(...responses) {
  const rank = { deny: 4, defer: 3, ask: 2, allow: 1 };
  return responses.map(outcome).filter((decision) => rank[decision]).sort((first, second) => rank[second] - rank[first])[0] || 'silent';
}

test('beside lastmile on the same call, the stricter answer wins', () => {
  // lastmile's answers to `gh pr create` as its gate printed them at 4cad6b7: open work denies, the split prefix asks.
  const lastmileDeny = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Not created: pull request' } };
  const lastmileAsk = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: 'lastmile: create this pull request even though work is open?' } };
  const heavy = makeRepo('beside');
  commit(heavy, { 'src/app.js': 'module.exports = 2;\n' });
  const light = makeRepo('beside-light');
  commit(light, { 'docs/a.md': 'a\n' });
  assert.equal(combined(lastmileAsk, createRequest('beside', heavy)), 'deny', 'lastmile would ask, blastradius denies: denied');
  assert.equal(combined(lastmileDeny, createRequest('beside', light)), 'deny', 'lastmile denies, blastradius is silent: denied');
  assert.equal(combined(lastmileAsk, createRequest('beside', light)), 'ask', 'lastmile asks, blastradius is silent: the user is asked');
  assert.equal(combined(null, createRequest('beside', light)), 'silent');
  const lastmileSource = [process.env.LASTMILE_SOURCE, pathTools.join(PLUGIN_ROOT, '..', 'lastmile', 'hooks', 'lastmile.js')].find((candidate) => candidate && fileSystem.existsSync(candidate));
  if (lastmileSource) { // the live lastmile gate on the same payload, where a checkout is beside this one
    const lastmile = require(lastmileSource);
    const payload = toolPayload('gh pr create -t x', 'beside-live', heavy);
    assert.equal(combined(lastmile.gate(payload), blastradius.gate(payload)), 'deny');
  }
});

// ------------------------------------------------------------------ state, switches, launcher, wiring

test('state lives under the plugin data directory; files older than 14 days are pruned; review records outlive the session', () => {
  const repo = makeRepo('state');
  commit(repo, { 'src/app.js': 'module.exports = 2;\n' });
  blastradius.prompt({ session_id: 'state-one', prompt: 'go', cwd: repo });
  assert.ok(fileSystem.existsSync(pathTools.join(process.env.CLAUDE_PLUGIN_DATA, 'sessions', 'state-one.json')));
  blastradius.record(finishedReview(agentPayload('state-one', repo)));
  assert.equal(outcome(createRequest('state-two', repo)), 'silent', 'a review from another session still counts for the tip');
  const old = pathTools.join(process.env.CLAUDE_PLUGIN_DATA, 'branches', 'old.json');
  const recent = pathTools.join(process.env.CLAUDE_PLUGIN_DATA, 'sessions', 'recent.json');
  fileSystem.writeFileSync(old, '{}');
  fileSystem.writeFileSync(recent, '{}');
  const fifteenDaysAgo = new Date(Date.now() - 15 * 86400000);
  fileSystem.utimesSync(old, fifteenDaysAgo, fifteenDaysAgo);
  blastradius.prompt({ session_id: 'state-one', prompt: 'again', cwd: repo });
  assert.ok(!fileSystem.existsSync(old));
  assert.ok(fileSystem.existsSync(recent));
});

test('twenty concurrent writers lose no update and leave no staging file', async () => {
  const runs = Array.from({ length: 20 }, () => new Promise((resolve) => {
    const child = childProcess.spawn(process.execPath, ['-e', `require(${JSON.stringify(SCRIPT)}).main('prompt')`], { stdio: ['pipe', 'ignore', 'ignore'] });
    child.on('exit', resolve);
    child.stdin.end(JSON.stringify({ session_id: 'parallel', prompt: 'go', cwd: scratch }));
  }));
  await Promise.all(runs);
  assert.equal(blastradius.loadSession('parallel').turn, 20);
  assert.deepEqual(fileSystem.readdirSync(pathTools.join(process.env.CLAUDE_PLUGIN_DATA, 'sessions')).filter((name) => name.includes('staging')), []);
});

test('switches: BLASTRADIUS_GATE=remind turns denials into context, =off and BLASTRADIUS_DISABLE silence the hooks', () => {
  const repo = makeRepo('switches');
  commit(repo, { 'src/app.js': 'module.exports = 2;\n' });
  process.env.BLASTRADIUS_GATE = 'remind';
  try {
    const reminded = createRequest('switches', repo);
    assert.equal(outcome(reminded), 'context');
    assert.match(contextOf(reminded), /^Not created: pull request/);
  } finally {
    delete process.env.BLASTRADIUS_GATE;
  }
  const payload = toolPayload('gh pr create -t x', 'switches', repo);
  assert.match(runHook('gate', payload).stdout, /"permissionDecision":"deny"/);
  assert.equal(runHook('gate', payload, { BLASTRADIUS_GATE: 'off' }).stdout, '');
  assert.equal(runHook('gate', payload, { BLASTRADIUS_DISABLE: 'remind,gate' }).stdout, '');
});

test('the launcher: the same command line denies from sh and from pwsh (and Windows PowerShell on Windows)', () => {
  const repo = makeRepo('launcher');
  commit(repo, { 'src/app.js': 'module.exports = 2;\n' });
  const payload = toolPayload('gh pr create -t x', 'launcher', repo);
  const shells = ['sh', 'pwsh', ...(process.platform === 'win32' ? ['powershell'] : [])];
  for (const shell of shells) {
    if (!hasShell(shell)) {
      assert.notEqual(process.env.BLASTRADIUS_REQUIRE_SHELLS, '1', `${shell} is missing, and CI requires it`);
      continue;
    }
    const ran = runHook('gate', payload, {}, shell);
    assert.equal(ran.status, 0, shell);
    assert.match(ran.stdout, /"permissionDecision":"deny"/, shell);
  }
});

test('refusals are short labelled sections: outcome first, blank lines between, no line near 90 characters', () => {
  const repo = makeRepo('layout');
  commit(repo, { [`src/${'very-long-directory-name/'.repeat(4)}module-with-a-long-name.js`]: 'x\n', '.github/workflows/ci.yml': 'on: push\n' });
  const reasons = [
    reasonOf(createRequest('layout', repo)),
    reasonOf(blastradius.gate(toolPayload(controlForm('skip'), 'layout', repo))),
    reasonOf(blastradius.gate(toolPayload(controlForm('off'), 'layout', repo, { permission_mode: 'dontAsk' }))),
    reasonOf(blastradius.gate(toolPayload('git commit -am x', 'layout', repo, { agent_id: 'a', agent_type: 'blastradius:reviewer' }))),
  ];
  for (const reason of reasons) {
    assert.match(reason, /^(?:Not created|Not done|Not run|Not started): .*\n/);
    assert.match(reason, /\n\n/);
    for (const line of reason.split('\n').filter((text) => !/^(?:Repository: | {6}node ")/.test(text))) {
      assert.ok(line.length < 90, `short enough not to wrap: ${line}`);
    }
  }
  assert.match(reasons[0], / {2}- …[^ ]*module-with-a-long-name\.js: nothing shows it light/, 'a long path is cut from the left');
});

test('wiring, metadata and README agree; one launcher, no shell constructs, no paths written in', () => {
  const metadata = JSON.parse(fileSystem.readFileSync(pathTools.join(PLUGIN_ROOT, 'hooks', 'hooks.metadata.json'), 'utf8')).entries;
  const readme = fileSystem.readFileSync(pathTools.join(PLUGIN_ROOT, 'README.md'), 'utf8');
  const wired = [];
  for (const [eventName, groups] of Object.entries(LAUNCHER)) {
    for (const group of groups) {
      for (const handler of group.hooks) {
        const roleName = /main\('(\w+)'\)/.exec(handler.command)[1];
        assert.ok(blastradius.ROLES[roleName], roleName);
        assert.equal(handler.onFailure, undefined);
        assert.equal(handler.command, `node -e "require(require('path').join(process.env.CLAUDE_PLUGIN_ROOT,'hooks','blastradius.js')).main('${roleName}')"`);
        wired.push(`${roleName}:${eventName}`);
      }
    }
  }
  const declared = metadata.flatMap((entry) => entry.events.map((eventName) => `${entry.id}:${eventName}`));
  assert.deepEqual(wired.sort(), declared.sort());
  for (const entry of metadata) assert.ok(readme.includes(`| \`${entry.id}\` |`), `README hook table lists ${entry.id}`);
  for (const action of ['status', 'on', 'off', 'review-ok', 'round']) assert.ok(readme.includes(`/blastradius:${action}`), `README names /blastradius:${action}`);
});
