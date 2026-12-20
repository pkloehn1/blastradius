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

function agentPayload(sessionId, cwd, subagentType = 'blastradius:reviewer', extra = {}, brief = `Review the branch.\nTarget: ${cwd} feat/work`) {
  return toolPayload('', sessionId, cwd, { tool_name: 'Agent', tool_input: { subagent_type: subagentType, prompt: brief, description: 'review' }, ...extra });
}

const realPath = (directory) => fileSystem.realpathSync.native(directory);
const logOf = (sessionId) => fileSystem.readFileSync(pathTools.join(process.env.CLAUDE_PLUGIN_DATA, 'sessions', `${sessionId}.log.jsonl`), 'utf8')
  .split('\n').filter(Boolean).map((line) => JSON.parse(line));

function finishedReview(payload, text = REPORT, agentId = 'agent-1') {
  return ranPayload(payload, { status: 'completed', agentId, content: [{ type: 'text', text }], totalTokens: 10 });
}

// A reviewer launched through the gate, as Claude Code runs it, then finished; the record hook's answer.
function runReview(sessionId, cwd, text = REPORT, agentId = 'agent-1', brief = undefined) {
  const launch = agentPayload(sessionId, cwd, 'blastradius:reviewer', {}, brief);
  blastradius.gate(launch);
  return blastradius.record(finishedReview(launch, text, agentId));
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
    'Not created: pull request', `Repository: ${realPath(repo)} (local)`, `Checkout: ${realPath(repo)}`, `Branch: feat/work (tip ${tip})`, '',
    'Weight: heavy (1 of 1 changed paths)', '  - src/app.js: nothing shows it light', '',
    `Review: none recorded for tip ${tip}.`, '  Rounds on this branch: 0 of 2.', '',
    'Choices:', '  1. Review this tip, then create it again: run the blastradius:reviewer',
    '     agent in the foreground, with this line in its brief:', `       Target: ${realPath(repo)} feat/work`,
    '  2. Create it without a review: the user says so, or types /blastradius:review-ok 1', '',
    'For Claude:', '  Stop and tell the user the weight and the two choices in plain words.',
    '  Skip the review only after the user says so in their own words. Then:',
    '  - first write one line naming the action, for example:',
    '    "You asked to skip the review, so I am sending blastradius\'s review-ok;', '    you will be asked to confirm."',
    '  - then send, as the whole command:', `      node "${SCRIPT}" control review-ok 1`, '  The user then confirms at the prompt.',
  ].join('\n'));
  for (const commandText of ['glab mr create -t x', 'gh api repos/own/name/pulls -X POST -f title=x -f head=a -f base=main',
    'cd . && gh pr create --fill']) {
    assert.equal(outcome(blastradius.gate(toolPayload(commandText, 'flow', repo))), 'deny', commandText);
  }
  assert.equal(outcome(blastradius.gate(toolPayload('', 'flow', repo, { tool_name: 'mcp__github__create_pull_request', tool_input: { title: 'x' } }))), 'deny');
  assert.equal(outcome(blastradius.gate(toolPayload('echo "gh pr create"', 'flow', repo))), 'silent', 'a mention creates nothing');
  runReview('flow', repo);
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
  const bare = runReview('fields', repo, 'Looks fine to me.');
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
  runReview('fields', repo, 'Handed back to the caller.', 'agent-9');
  assert.equal(outcome(createRequest('fields', repo)), 'silent');
});

test('a third review round on one branch needs the user; other agents are never counted', () => {
  const repo = makeRepo('rounds');
  commit(repo, { 'src/app.js': 'module.exports = 2;\n' });
  for (let round = 0; round < 2; round += 1) {
    const launch = agentPayload('rounds', repo);
    assert.equal(outcome(blastradius.gate(launch)), 'silent', `round ${round + 1} runs`);
    blastradius.record(finishedReview(launch, 'no fields'));
  }
  const third = blastradius.gate(agentPayload('rounds', repo));
  assert.equal(outcome(third), 'deny');
  assert.match(reasonOf(third), /^Not started: review round 3\nRepository: .*\nCheckout: .*\nBranch: feat\/work \(tip [0-9a-f]{7}\)\n\nWhy: 2 review rounds have run on this branch; one more needs the user\./);
  assert.match(reasonOf(third), /types \/blastradius:round 1\n/);
  assert.equal(outcome(blastradius.gate(agentPayload('rounds', repo, 'Explore'))), 'silent');
  const granted = blastradius.expand({ session_id: 'rounds', cwd: repo, hook_event_name: 'UserPromptExpansion', expansion_type: 'slash_command',
    command_name: 'blastradius:round', command_args: '', command_source: 'plugin', prompt: '/blastradius:round', permission_mode: 'default' });
  assert.match(contextOf(granted), /Allowed: one more review round on the branch below \(2 run, 3 allowed\)\.\nRepository: .*\nCheckout: .*\nBranch: feat\/work/);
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

// ------------------------------------------------------------------ the target: what a request is for, and which branch

test('a request in another checkout is weighed there, not in the session\'s directory', () => {
  const heavy = makeRepo('there-heavy');
  commit(heavy, { 'src/app.js': 'module.exports = 2;\n' });
  const light = makeRepo('there-light');
  commit(light, { 'docs/a.md': 'a\n' });
  const denial = blastradius.gate(toolPayload(`cd "${heavy}" && gh pr create -t x`, 'there', light));
  assert.equal(outcome(denial), 'deny', 'heavy there, light here: denied');
  assert.match(reasonOf(denial), new RegExp(`\\nCheckout: ${realPath(heavy).replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}\\nBranch: feat/work \\(tip [0-9a-f]{7}\\)\\n`));
  assert.equal(outcome(blastradius.gate(toolPayload(`cd "${light}" && gh pr create -t x`, 'there', heavy))), 'silent', 'light there, heavy here: passes');
  assert.equal(outcome(blastradius.gate(toolPayload(`Set-Location "${heavy}"; gh pr create -t x`, 'there', light, { tool_name: 'PowerShell' }))), 'deny');
  if (process.platform === 'win32') { // Git Bash spells C:\x as /c/x
    const gitBash = realPath(heavy).replace(/^([A-Za-z]):\\/, (whole, drive) => `/${drive.toLowerCase()}/`).replace(/\\/g, '/');
    assert.equal(outcome(blastradius.gate(toolPayload(`cd ${gitBash} && gh pr create -t x`, 'there', light))), 'deny', gitBash);
  }
});

test('a GitLab project_id or glab -R naming another project is never weighed as the session\'s branch', () => {
  const repo = makeRepo('gitlab-light');
  commit(repo, { 'docs/a.md': 'a\n' });
  gitIn(repo, 'remote', 'set-url', 'origin', 'https://gitlab.example.com/group/proj.git');
  const mergeRequest = (projectId) => blastradius.gate(toolPayload('', 'gitlab', repo,
    { tool_name: 'mcp__gitlab__create_merge_request', tool_input: { project_id: projectId, title: 'x', source_branch: 'feat/work', target_branch: 'main' } }));
  const other = mergeRequest('other%2Fproj');
  assert.equal(outcome(other), 'deny', 'another project is not passed as light because this branch is light');
  assert.match(reasonOf(other), /^Not created: pull request\nRepository: other\/proj \(GitLab, gitlab\.example\.com\)\nBranch: feat\/work\n\nWhy: blastradius weighs a branch in a local checkout of its repository/);
  assert.equal(outcome(blastradius.gate(toolPayload('glab mr create -R other/proj -t x', 'gitlab', repo))), 'deny');
  assert.equal(outcome(mergeRequest('group%2Fproj')), 'silent', 'this checkout\'s own project is weighed here: light');
  assert.equal(outcome(blastradius.gate(toolPayload('glab mr create -R group/proj -t x', 'gitlab', repo))), 'silent');
  assert.equal(outcome(blastradius.gate(toolPayload('gh pr create -R someone/else -t x', 'gitlab', repo))), 'deny', 'a GitHub name for a GitLab checkout');
});

test('--head, -H, --source-branch and -s weigh the branch they name', () => {
  const repo = makeRepo('named-branch', 'docs/light');
  commit(repo, { 'docs/a.md': 'a\n' });
  gitIn(repo, 'switch', '-q', '-c', 'feat/heavy', 'main');
  commit(repo, { 'src/app.js': 'module.exports = 2;\n' });
  assert.equal(outcome(blastradius.gate(toolPayload('gh pr create --head docs/light -t x', 'named', repo))), 'silent', 'heavy here, light named');
  gitIn(repo, 'switch', '-q', 'docs/light');
  for (const commandText of ['gh pr create -H feat/heavy -t x', 'gh pr create --head owner:feat/heavy -t x', 'glab mr create -s feat/heavy -t x',
    'glab mr create --source-branch feat/heavy -t x']) {
    const denial = reasonOf(blastradius.gate(toolPayload(commandText, 'named', repo)));
    assert.match(denial, /\nBranch: feat\/heavy \(tip [0-9a-f]{7}\)\n/, commandText);
  }
  assert.match(reasonOf(blastradius.gate(toolPayload('', 'named', repo, { tool_name: 'mcp__github__create_pull_request', tool_input: { head: 'feat/heavy', base: 'main', title: 'x' } }))),
    /\nBranch: feat\/heavy /);
  assert.match(reasonOf(blastradius.gate(toolPayload('gh pr create --head no/such -t x', 'named', repo))), /Branch no\/such is not in this checkout/);
});

test('a directory, naming or creation the gate cannot read is refused, never weighed in the session\'s directory', () => {
  const light = makeRepo('unreadable-light');
  commit(light, { 'docs/a.md': 'a\n' });
  const reason = (commandText) => reasonOf(blastradius.gate(toolPayload(commandText, 'unreadable', light)));
  assert.match(reason('cd "$BLASTRADIUS_NO_SUCH_VARIABLE" && gh pr create -t x'), /^Not created: pull request\n\nWhy: it runs in a directory blastradius cannot resolve:/);
  assert.match(reason(`cd "${pathTools.join(scratch, 'no-such-directory')}" && gh pr create -t x`), /blastradius cannot resolve/);
  assert.match(reason('gh pr create -R a/b --repo c/d -t x'), /^Not created: pull request\n\nWhy: its repository is named more than once: a\/b, c\/d\.\nFix: name it one way, then try again\./);
  assert.match(reason('gh pr create -H a -H b -t x'), /its source branch is named more than once/);
  assert.match(reason('gh api graphql -f query="mutation { createPullRequest(input: {}) { clientMutationId } }"'),
    /^Not created: pull request\n\nWhy: a GraphQL createPullRequest names its repository by an ID lastmile cannot read\./);
  const detached = makeRepo('detached');
  commit(detached, { 'docs/a.md': 'a\n' });
  gitIn(detached, 'switch', '-q', '--detach');
  assert.match(reasonOf(createRequest('unreadable', detached)), /HEAD is detached, so there is no branch to weigh\./);
});

test('review-ok and round apply to one branch weighed this session: none, one, several, or the one numbered', () => {
  const first = makeRepo('list-first');
  commit(first, { 'src/app.js': 'module.exports = 2;\n' });
  const second = makeRepo('list-second');
  commit(second, { 'src/app.js': 'module.exports = 2;\n' });
  const slash = (action, args = '') => contextOf(blastradius.expand({ ...expandPayload(action, 'list', first), command_args: args }));
  const typed = (promptText) => blastradius.prompt({ session_id: 'list', prompt: promptText, cwd: first, hook_event_name: 'UserPromptSubmit' });
  assert.match(slash('review-ok'), /Nothing accepted: no branch has been weighed this session, so there is nothing to apply it to\./);
  assert.match(typed('blastradius round ok').reason, /Nothing allowed: no branch has been weighed this session/);
  assert.equal(outcome(createRequest('list', first)), 'deny', 'an approval with an empty list granted nothing');
  const one = slash('review-ok');
  assert.match(one, /Accepted: the tip below counts as reviewed, by your say-so\.\nRepository: .*\(local\)\nCheckout: .*list-first\nBranch: feat\/work \(tip [0-9a-f]{7}\)\n/);
  assert.equal(outcome(createRequest('list', first)), 'silent', 'one entry: applied to it');
  commit(first, { 'src/app.js': 'module.exports = 3;\n' });
  assert.equal(outcome(createRequest('list', first)), 'deny');
  assert.equal(outcome(createRequest('list', second)), 'deny');
  const several = slash('review-ok');
  assert.match(several, /^.*Nothing accepted: 2 branches were weighed this session; choose one by its number:\n1\. Repository: .*\n {3}Checkout: .*list-first\n {3}Branch: feat\/work \(tip [0-9a-f]{7}\)\n2\. Repository: .*\n {3}Checkout: .*list-second\n/m);
  assert.match(several, /To choose, type blastradius review ok <n> or \/blastradius:review-ok <n>\./);
  assert.equal(outcome(createRequest('list', first)), 'deny', 'several and no number: nothing applied');
  assert.equal(outcome(createRequest('list', second)), 'deny');
  assert.match(slash('review-ok', '2x'), /Nothing accepted: there is no number 2x; choose one of these:/);
  assert.equal(typed('blastradius review ok x'), null, 'a typed phrase with a word for a number is a message to Claude');
  assert.equal(typed('blastradius status 2'), null, 'only review ok and round ok take a number');
  assert.match(typed('blastradius review ok 2').reason, /Accepted: the tip below.*\n.*\nCheckout: .*list-second/);
  assert.equal(outcome(createRequest('list', second)), 'silent', 'the numbered entry');
  assert.equal(outcome(createRequest('list', first)), 'deny', 'and only that one');
  assert.match(slash('round', '1'), /Allowed: one more review round on the branch below \(0 run, 3 allowed\)\.\n.*\nCheckout: .*list-first/);
  assert.match(reasonOf(createRequest('list', first)), /Rounds on this branch: 0 of 3\./);
  commit(second, { 'src/app.js': 'module.exports = 3;\n' });
  assert.match(reasonOf(createRequest('list', second)), /Rounds on this branch: 0 of 2\./, 'the other branch keeps its two');
});

test('the control form names its choice, and pins the target when it asks', () => {
  const first = makeRepo('pin-first');
  commit(first, { 'src/app.js': 'module.exports = 2;\n' });
  const second = makeRepo('pin-second');
  commit(second, { 'src/app.js': 'module.exports = 2;\n' });
  assert.match(reasonOf(blastradius.gate(toolPayload(controlForm('review-ok'), 'pin', first))),
    /^Not done: blastradius review-ok\n\nWhy: no branch has been weighed this session, so there is nothing to apply it to\.$/);
  createRequest('pin', first);
  const asked = toolPayload(controlForm('review-ok'), 'pin', first);
  assert.match(reasonOf(blastradius.gate(asked)), /^blastradius: count this tip as reviewed, without a review\?\nRepository: .*\nCheckout: .*pin-first\nBranch: feat\/work/);
  createRequest('pin', second); // a second branch is weighed between the question and its confirmation
  assert.match(contextOf(blastradius.record(ranPayload(asked))), /Accepted: the tip below.*\n.*\nCheckout: .*pin-first/);
  assert.equal(outcome(createRequest('pin', first)), 'silent');
  assert.equal(outcome(createRequest('pin', second)), 'deny', 'the pinned target, not the newest');
  const unchosen = reasonOf(blastradius.gate(toolPayload(controlForm('round'), 'pin', first)));
  assert.match(unchosen, /^Not done: blastradius round\n\nWhy: 2 branches were weighed this session; choose one by its number:\n\n1\. Repository: /);
  assert.match(unchosen, /Then send control round <n> alone, for the user to confirm\./);
  assert.match(reasonOf(blastradius.gate(toolPayload(`${controlForm('round')} 2`, 'pin', first))), /^blastradius: allow one more review round on this branch\?\n.*\nCheckout: .*pin-second/);
  assert.match(reasonOf(blastradius.gate(toolPayload(`${controlForm('status')} 1`, 'pin', first))), /^Not done: blastradius status 1\n\nWhy: only review-ok and round take a number\./);
});

test('a review is credited only through the reviewer brief\'s Target: line, to that branch and tip', () => {
  const repo = makeRepo('target-line');
  commit(repo, { 'src/app.js': 'module.exports = 2;\n' });
  gitIn(repo, 'switch', '-q', '-c', 'feat/other');
  commit(repo, { 'src/other.js': 'module.exports = 4;\n' });
  gitIn(repo, 'switch', '-q', 'feat/work');
  createRequest('target', repo);
  const bare = blastradius.gate(agentPayload('target', repo, 'blastradius:reviewer', {}, 'Review the branch.'));
  assert.equal(outcome(bare), 'deny');
  assert.match(reasonOf(bare), /^Not started: blastradius:reviewer\n\nWhy: its brief has no Target: line\.\n\nBranches weighed this session:\n1\. Repository: .*\n {3}Checkout: .*target-line\n {3}Branch: feat\/work/);
  assert.match(reasonOf(bare), /Target: <checkout> <branch>/);
  for (const brief of [`Target: ${pathTools.join(scratch, 'no-such')} feat/work`, `Target: ${repo} no/such`, `Target: ${repo}`,
    `Target: ${repo} feat/work\nTarget: ${repo} feat/other`]) {
    assert.equal(outcome(blastradius.gate(agentPayload('target', repo, 'blastradius:reviewer', {}, brief))), 'deny', brief);
  }
  const noted = blastradius.record(finishedReview(agentPayload('target', repo, 'blastradius:reviewer', {}, 'Review the branch.')));
  assert.match(contextOf(noted), /did not record this review: its brief has no Target: line/);
  const other = agentPayload('target', repo, 'blastradius:reviewer', {}, `Review it.\n- Target: ${repo} feat/other`);
  assert.equal(outcome(blastradius.gate(other)), 'silent');
  assert.match(contextOf(blastradius.record(finishedReview(other))), /recorded this review for tip [0-9a-f]{7} \(round 1 of 2\)\.\nRepository: .*\nCheckout: .*\nBranch: feat\/other/);
  assert.equal(outcome(createRequest('target', repo)), 'deny', 'a review of feat/other does not let feat/work through');
  assert.equal(outcome(blastradius.gate(toolPayload('gh pr create -H feat/other -t x', 'target', repo))), 'silent', 'it lets feat/other through');
  const moved = agentPayload('target', repo, 'blastradius:reviewer', {}, `Target: ${repo} feat/work`);
  blastradius.gate(moved);
  commit(repo, { 'src/app.js': 'module.exports = 9;\n' }, 'moved during the review');
  assert.match(contextOf(blastradius.record(finishedReview(moved))), /did not count this review: feat\/work moved from [0-9a-f]{7} to [0-9a-f]{7} while it ran/);
  assert.equal(outcome(createRequest('target', repo)), 'deny');
});

test('every denial, approval and review in the decision log carries its target', () => {
  const repo = makeRepo('logged');
  commit(repo, { 'src/app.js': 'module.exports = 2;\n' });
  createRequest('logged', repo);
  blastradius.expand(expandPayload('review-ok', 'logged', repo));
  createRequest('logged', repo);
  runReview('logged', repo);
  blastradius.gate(toolPayload('gh pr create -R a/b --repo c/d', 'logged', repo));
  const entries = logOf('logged');
  for (const decision of ['deny-unreviewed', 'user-review-ok', 'pass-reviewed', 'review-recorded']) {
    const entry = entries.find((each) => each.decision === decision);
    assert.ok(entry, decision);
    assert.equal(entry.target, `local:${realPath(repo)}`, decision);
    assert.equal(entry.branch, 'feat/work', decision);
    assert.equal(entry.directory, realPath(repo), decision);
  }
  assert.equal(entries.find((each) => each.decision === 'deny-ambiguous').target, '', 'a target never identified is logged as none');
});

test('the commits are always weighed: a heavy commit restored in the working tree stays heavy', () => {
  const repo = makeRepo('restored');
  commit(repo, { 'src/app.js': 'module.exports = 2;\n' });
  writeFiles(repo, { 'src/app.js': 'module.exports = 1;\n' }); // the working tree matches main again, uncommitted
  assert.equal(outcome(createRequest('restored', repo)), 'deny', 'a request publishes the commits');
  assert.deepEqual(blastradius.weigh(repo).heavy, [{ path: 'src/app.js', reason: 'nothing shows it light' }]);
});

test('origin\'s copy of the branch: commits the checkout lacks are refused; commits it holds are weighed', () => {
  const repo = makeRepo('origin-copy', 'docs/light');
  commit(repo, { 'docs/a.md': 'a\n' });
  gitIn(repo, 'switch', '-q', '-c', 'feat/heavy', 'main');
  commit(repo, { 'src/app.js': 'module.exports = 2;\n' });
  gitIn(repo, 'push', '-q', 'origin', 'feat/heavy:docs/light');
  gitIn(repo, 'fetch', '-q', 'origin');
  const pushedOver = reasonOf(blastradius.gate(toolPayload('gh pr create --head docs/light -t x', 'origin-copy', repo)));
  assert.match(pushedOver, /origin\/docs\/light has diverged from docs\/light/, 'neither holds the other: diverged');
  gitIn(repo, 'push', '-q', 'origin', 'feat/heavy'); // origin holds the heavy commit
  gitIn(repo, 'revert', '--no-edit', 'HEAD');
  commit(repo, { 'docs/b.md': 'b\n' }); // locally light again, ahead of origin
  assert.equal(outcome(blastradius.gate(toolPayload('gh pr create -t x', 'origin-copy', repo))), 'deny', 'origin\'s heavy commit is weighed');
});

test('every remote\'s copy of the branch counts: behind means pull, diverged means wait for the next push', () => {
  const repo = makeRepo('every-remote', 'docs/light');
  commit(repo, { 'docs/a.md': 'a\n' });
  gitIn(repo, 'remote', 'add', 'upstream', gitIn(repo, 'remote', 'get-url', 'origin').trim());
  gitIn(repo, 'switch', '-q', '-c', 'feat/heavy', 'main');
  commit(repo, { 'src/app.js': 'module.exports = 2;\n' });
  gitIn(repo, 'push', '-q', 'upstream', 'feat/heavy:docs/light');
  const request = () => reasonOf(blastradius.gate(toolPayload('gh pr create --head docs/light -t x', 'every-remote', repo)));
  const diverged = request();
  assert.match(diverged, /upstream\/docs\/light has diverged from docs\/light: an amend or rebase after a push,\s+or commits pushed by someone else\./);
  assert.match(diverged, /The request can be created once the two agree\./);
  assert.doesNotMatch(diverged, /Fix: pull|\bpush (?:the|it)\b/);
  gitIn(repo, 'switch', '-q', 'docs/light');
  commit(repo, { 'src/app.js': 'module.exports = 3;\n' }, 'heavy on top');
  gitIn(repo, 'push', '-q', '-f', 'upstream', 'docs/light');
  gitIn(repo, 'reset', '-q', '--hard', 'HEAD~1'); // the local branch is now behind upstream's copy
  const behind = request();
  assert.match(behind, /upstream\/docs\/light has commits the checkout's docs\/light does not/);
  assert.match(behind, /Fix: pull, then try again\./);
});

test('a remote copy is weighed from its own merge base: main merged into a light branch does not make it heavy', () => {
  const repo = makeRepo('merged-main', 'docs/light');
  commit(repo, { 'docs/a.md': 'a\n' });
  gitIn(repo, 'push', '-q', 'origin', 'docs/light'); // pushed early, while light
  gitIn(repo, 'switch', '-q', 'main');
  commit(repo, { '.github/workflows/ci.yml': 'on: push\n' }, 'main gains a CI file');
  gitIn(repo, 'push', '-q', 'origin', 'main');
  gitIn(repo, 'switch', '-q', 'docs/light');
  gitIn(repo, 'merge', '-q', '--no-edit', 'main');
  assert.equal(outcome(createRequest('merged-main', repo)), 'silent', 'main\'s CI file is not the branch\'s change');
});

test('remote copies are read once per commit, and too many distinct ones are refused', () => {
  const repo = makeRepo('many-remotes', 'docs/light');
  const url = gitIn(repo, 'remote', 'get-url', 'origin').trim();
  for (let index = 0; index < 9; index += 1) commit(repo, { [`docs/${index}.md`]: `${index}\n` }, `docs ${index}`);
  commit(repo, { 'docs/last.md': 'last\n' });
  const shared = gitIn(repo, 'rev-parse', 'HEAD~1').trim();
  for (let index = 0; index < 9; index += 1) {
    gitIn(repo, 'remote', 'add', `mirror${index}`, url);
    gitIn(repo, 'update-ref', `refs/remotes/mirror${index}/docs/light`, shared);
  }
  assert.equal(outcome(createRequest('many-remotes', repo)), 'silent', 'nine remotes holding one older commit are one copy');
  for (let index = 0; index < 9; index += 1) {
    gitIn(repo, 'update-ref', `refs/remotes/mirror${index}/docs/light`, gitIn(repo, 'rev-parse', `HEAD~${index + 1}`).trim());
  }
  const refused = reasonOf(createRequest('many-remotes', repo));
  assert.match(refused, /9 remote copies of docs\/light hold different commits/);
  assert.match(refused, /prune/);
});

test('an ancestry check git cannot answer is a git failure, not a divergence', () => {
  const repo = makeRepo('broken-copy', 'docs/light');
  commit(repo, { 'docs/a.md': 'a\n' });
  const parent = gitIn(repo, 'commit-tree', '-m', 'lost parent', `${gitIn(repo, 'rev-parse', 'HEAD').trim()}^{tree}`).trim();
  const child = gitIn(repo, 'commit-tree', '-p', parent, '-m', 'copy', `${gitIn(repo, 'rev-parse', 'HEAD').trim()}^{tree}`).trim();
  gitIn(repo, 'remote', 'add', 'upstream', gitIn(repo, 'remote', 'get-url', 'origin').trim());
  gitIn(repo, 'update-ref', 'refs/remotes/upstream/docs/light', child);
  fileSystem.rmSync(pathTools.join(repo, '.git', 'objects', parent.slice(0, 2), parent.slice(2)), { force: true });
  const reason = reasonOf(createRequest('broken-copy', repo));
  assert.match(reason, /git failed while/);
  assert.doesNotMatch(reason, /diverged/);
});

test('a review with no launch tip and no report fields says both', () => {
  const repo = makeRepo('both-missing');
  commit(repo, { 'src/app.js': 'module.exports = 2;\n' });
  const note = contextOf(blastradius.record(finishedReview(agentPayload('both-missing', repo), 'no fields')));
  assert.match(note, /the gate did not see it start/);
  assert.match(note, /no Necessity: and Sizing: lines/);
});

test('session state is read strictly: a stored off of "false" does not switch the gate off', () => {
  const repo = makeRepo('off-string');
  commit(repo, { 'src/app.js': 'module.exports = 2;\n' });
  blastradius.updateSession('off-string', (latest) => { latest.off = 'false'; });
  assert.equal(outcome(createRequest('off-string', repo)), 'deny');
  assert.match(contextOf(blastradius.expand(expandPayload('status', 'off-string', repo))), /blastradius is ON for this session/);
  const launch = agentPayload('off-string', repo);
  blastradius.gate(launch);
  blastradius.updateSession('off-string', (latest) => { latest.review_calls[launch.tool_use_id] = 'not-a-tip'; });
  assert.match(contextOf(blastradius.record(finishedReview(launch))), /the gate did not see it start/, 'a stored launch tip that is no tip');
});

test('a reviewer call with no tool_use_id cannot be tied to a tip, and says so', () => {
  const repo = makeRepo('no-call-id');
  commit(repo, { 'src/app.js': 'module.exports = 2;\n' });
  const launch = { ...agentPayload('no-call-id', repo), tool_use_id: undefined };
  blastradius.gate(launch);
  const note = contextOf(blastradius.record(finishedReview(launch)));
  assert.match(note, /did not count this review: the call has no tool_use_id, so blastradius cannot tie the review to a tip\./);
  assert.equal(outcome(createRequest('no-call-id', repo)), 'deny');
});

test('a review whose launch the gate did not see is not counted, moved or not', () => {
  const repo = makeRepo('unseen');
  commit(repo, { 'src/app.js': 'module.exports = 2;\n' });
  const unseen = blastradius.record(finishedReview(agentPayload('unseen', repo)));
  assert.match(contextOf(unseen), /did not count this review: the gate did not see it start, so the tip it read is unknown\. Run the reviewer again\./);
  assert.equal(outcome(createRequest('unseen', repo)), 'deny');
  const launch = agentPayload('unseen-moved', repo);
  commit(repo, { 'src/app.js': 'module.exports = 3;\n' });
  assert.match(contextOf(blastradius.record(finishedReview(launch))), /the gate did not see it start/);
  assert.equal(outcome(createRequest('unseen-moved', repo)), 'deny');
});

test('numbers are never reused: ten branches keep 2 to 10, 1 is gone, an updated entry keeps its number', () => {
  const repo = makeRepo('ten', 'b1');
  for (let index = 2; index <= 10; index += 1) gitIn(repo, 'branch', `b${index}`, 'main');
  const request = (branch) => blastradius.gate(toolPayload(`gh pr create --head ${branch} -t x`, 'ten', repo));
  for (let index = 1; index <= 10; index += 1) request(`b${index}`);
  const listed = blastradius.loadSession('ten').weighed;
  assert.deepEqual(listed.map((entry) => [entry.number, entry.branch]), Array.from({ length: 9 }, (unused, index) => [index + 2, `b${index + 2}`]));
  const typed = (promptText) => blastradius.prompt({ session_id: 'ten', prompt: promptText, cwd: repo, hook_event_name: 'UserPromptSubmit' }).reason;
  assert.match(typed('blastradius review ok 1'), /Nothing accepted: there is no number 1;/);
  commit(repo, { 'docs/x.md': 'x\n' }); // b1 is checked out; b5 is updated in place below
  gitIn(repo, 'branch', '-f', 'b5', 'HEAD');
  request('b5');
  const updated = blastradius.loadSession('ten').weighed.find((entry) => entry.branch === 'b5');
  assert.equal(updated.number, 5);
  assert.equal(updated.tip, gitIn(repo, 'rev-parse', 'HEAD').trim());
  request('b1');
  assert.equal(blastradius.loadSession('ten').weighed.find((entry) => entry.branch === 'b1').number, 11, 'a dropped branch comes back with a new number');
  assert.equal('reviewed' in updated, false, 'the list stores no review state; status reads it live');
});

test('state of an unexpected type grants nothing: a string of tips, a count that is not an integer', () => {
  const repo = makeRepo('typed-state');
  commit(repo, { 'src/app.js': 'module.exports = 2;\n' });
  const tip = gitIn(repo, 'rev-parse', 'HEAD').trim();
  const file = blastradius.branchFile({ forge: 'local', host: '', repo: realPath(repo), branch: 'feat/work' });
  fileSystem.mkdirSync(pathTools.dirname(file), { recursive: true });
  fileSystem.writeFileSync(file, JSON.stringify({ reviewed_tips: `x${tip}x`, user_ok_tips: `y${tip}y`, rounds: '1', extra_rounds: 'lots' }));
  const denial = reasonOf(createRequest('typed-state', repo));
  assert.match(denial, /Review: none recorded for tip/);
  assert.match(denial, /Rounds on this branch: 0 of 2\./);
  blastradius.updateSession('typed-state', (latest) => { latest.weighed_count = 'many'; });
  const other = makeRepo('typed-state-other');
  commit(other, { 'src/app.js': 'module.exports = 2;\n' });
  assert.match(reasonOf(createRequest('typed-state', other)), /types \/blastradius:review-ok 2\n/);
});

test('a branch key cannot be shared: a # in a path and in a branch name', () => {
  const first = { forge: 'local', host: '', repo: 'C:\\work\\a#b', branch: 'c' };
  const second = { forge: 'local', host: '', repo: 'C:\\work\\a', branch: 'b#c' };
  assert.notEqual(blastradius.branchKey(first), blastradius.branchKey(second));
  assert.notEqual(blastradius.branchFile(first), blastradius.branchFile(second));
});

test('an empty agent id never marks a report as reviewed', () => {
  const repo = makeRepo('empty-id');
  commit(repo, { 'src/app.js': 'module.exports = 2;\n' });
  blastradius.reviewer({ session_id: 'empty-id', cwd: repo, hook_event_name: 'SubagentStop', stop_hook_active: false, agent_id: '',
    agent_type: 'blastradius:reviewer', last_assistant_message: REPORT });
  assert.deepEqual(blastradius.loadSession('empty-id').reviewed_agents || [], []);
  blastradius.updateSession('empty-id', (latest) => { latest.reviewed_agents = ['']; }); // as an earlier version stored it
  const launch = agentPayload('empty-id', repo);
  blastradius.gate(launch);
  const note = blastradius.record(ranPayload(launch, { status: 'completed', content: [{ type: 'text', text: 'Looks fine.' }] }));
  assert.match(contextOf(note), /has no Necessity: and Sizing: lines/);
  assert.equal(outcome(createRequest('empty-id', repo)), 'deny');
});

// ------------------------------------------------------------------ failures name the real cause

test('a branch that cannot be weighed is denied with the real cause and its fix', () => {
  const repo = makeRepo('causes');
  commit(repo, { 'src/app.js': 'module.exports = 2;\n' });
  process.env.BLASTRADIUS_GIT = pathTools.join(scratch, 'no-such-git');
  try {
    const missing = reasonOf(createRequest('causes', repo));
    assert.match(missing, /^Not created: pull request\nRepository: .*\nCheckout: .*\nBranch: feat\/work \(tip [0-9a-f]{7}\)\n\nCould not weigh the branch:\n {2}git was not found\.\n {2}Fix: install git\. If it is installed, start Claude Code from a new terminal:\n {7}a terminal opened before the install does not see it\./);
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
    /^Not created: pull request\nRepository: someone\/else \(GitHub, github\.com\)\n\nWhy: blastradius weighs a branch in a local checkout of its repository,\nand the directory this runs in is not one:/);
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
  assert.match(status, /blastradius is ON for this session\.\nRepository: .*\nCheckout: .*\nBranch: feat\/work \(tip [0-9a-f]{7}\)\n\nWeight: heavy/);
  assert.match(contextOf(blastradius.expand(expandPayload('review-ok', 'slash', repo))), /Nothing accepted: no branch has been weighed this session/,
    'nothing was weighed while blastradius was off');
  assert.equal(outcome(createRequest('slash', repo)), 'deny');
  assert.match(contextOf(blastradius.expand(expandPayload('status', 'slash', repo))),
    /\n\nWeighed this session \(blastradius review ok <n> or round ok <n> picks one\):\n1\. Repository: .*\n {3}Checkout: .*\n {3}Branch: feat\/work \(tip [0-9a-f]{7}\)\n {3}Weight: heavy; no review recorded for this tip\n/);
  assert.match(contextOf(blastradius.expand(expandPayload('review-ok', 'slash', repo))), /Accepted: the tip below counts as reviewed, by your say-so\.\nRepository: /);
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
  for (const session of ['loosen', 'modes']) createRequest(session, repo);
  const reviewOk = toolPayload(controlForm('review-ok'), 'loosen', repo);
  assert.equal(reasonOf(blastradius.gate(reviewOk)), ['blastradius: count this tip as reviewed, without a review?', `Repository: ${realPath(repo)} (local)`,
    `Checkout: ${realPath(repo)}`, `Branch: feat/work (tip ${tip})`, '', 'Approve only if you asked for it.'].join('\n'));
  assert.equal(outcome(createRequest('loosen', repo)), 'deny', 'asking changes nothing: a No never reaches record');
  assert.match(contextOf(blastradius.record(ranPayload(reviewOk))), /^blastradius review-ok \(\d\d:\d\d:\d\d\): Accepted: the tip below/);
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
    /^Not done: blastradius has no action "skip"\.\n\nValid actions:\n {2}status, on +sent at once\n {2}off, review-ok \[n\], round \[n\] +the user confirms each/);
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
  assert.match(answer('blastradius review ok').reason, /Nothing accepted: no branch has been weighed this session/);
  createRequest('typed', repo);
  assert.match(answer('blastradius review ok').reason, /Accepted: the tip below.*\nRepository: .*\nCheckout: .*\nBranch: feat\/work/);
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
  runReview('state-one', repo);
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
    for (const line of reason.split('\n').filter((text) => !/^(?:Repository: |Checkout: | {6}node "| {7}Target: )/.test(text))) {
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
