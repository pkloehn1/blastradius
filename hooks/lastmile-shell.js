'use strict';
// A verbatim copy of lastmile's hooks/lastmile.js (https://github.com/pkloehn1/lastmile) at commit f6c3369, from its
// `shell parsing` marker up to its `the gate` marker: shell parsing, recognising creations and identity, so
// blastradius parses a command and names its target as lastmile does, without lastmile installed.
// The region between the markers is pinned: tests/hooks.test.js fails when it no longer hashes to COPIED_SHA256,
// and, where a lastmile checkout is found, when lastmile's own span differs.
// A newer lastmile is taken by copying that span again and recording the new hash and commit.

const fileSystem = require('node:fs');
const pathTools = require('node:path');

const COPIED_FROM = 'f6c3369';
const COPIED_SHA256 = '23ad19c1f88f768f01f111cb50f15588207112be51df26d663f3d05a60353c57';

// >>> copied region begins
// ------------------------------------------------------------------ shell parsing

const WRAPPERS = new Set(['sudo', 'env', 'command', 'builtin', 'exec', 'nice', 'nohup', 'time', 'timeout', 'stdbuf', 'xargs']);
const CHANGE_DIR = new Set(['cd', 'pushd', 'chdir', 'set-location', 'sl', 'push-location', 'popd', 'pop-location']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'pwsh', 'powershell', 'cmd']);
const FORGE_TOOLS = new Set(['git', 'gh', 'glab']);
// Bash words that open a compound command; the command after them is a stage of its own.
const RESERVED_WORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '{', '}', '!']);
const PRECHECK_TOOL = /(?:^|[\s;&|(`'"$=])(?:[^\s;&|'"]*[\\/])?(?:git|gh|glab)(?:\.exe)?(?=[\s'"])/i;
const PRECHECK_VERB = /\b(?:switch|checkout|branch|worktree|stash|create|develop|api)\b/;
const MCP_CREATE = /^mcp__.+__(create_branch|create_pull_request\w*|create_merge_request)$/;

class ParseFailure extends Error {}

// Words and separators. Handles single, double and ANSI-C quotes, backslash and backtick escapes,
// here-documents (bodies dropped), PowerShell here-strings and block comments, comments, arithmetic
// and redirections (dropped). Command substitutions inside double quotes are kept in
// tokens.substitutions for splitStages to read as commands of their own.
function tokenize(commandText, powershell) {
  const tokens = [];
  tokens.substitutions = [];
  let word = '';
  let inWord = false;
  let position = 0;
  const finishWord = () => {
    if (inWord) tokens.push({ word });
    word = '';
    inWord = false;
  };
  const pendingHeredocs = [];
  while (position < commandText.length) {
    const char = commandText[position];
    const pair = commandText.slice(position, position + 2);
    if (powershell && !inWord && (pair === "@'" || pair === '@"') && commandText[position + 2] === '\n') {
      const closing = commandText.indexOf(`\n${pair[1]}@`, position + 3);
      if (closing < 0) throw new ParseFailure('unterminated here-string');
      word = commandText.slice(position + 3, closing);
      inWord = true;
      position = closing + 3;
    } else if (powershell && pair === '<#') {
      const closing = commandText.indexOf('#>', position + 2);
      position = closing < 0 ? commandText.length : closing + 2;
    } else if (!powershell && commandText.startsWith('$((', position)) {
      const closing = commandText.indexOf('))', position + 3);
      if (closing < 0) throw new ParseFailure('unterminated arithmetic');
      word += '0';
      inWord = true;
      position = closing + 2;
    } else if (char === ' ' || char === '\t' || char === '\r') {
      finishWord();
      position += 1;
    } else if (char === '\n') {
      finishWord();
      tokens.push({ separator: ';' });
      position += 1;
      for (const delimiter of pendingHeredocs.splice(0)) position = skipHeredocBody(commandText, position, delimiter);
    } else if (char === '#' && !inWord) {
      while (position < commandText.length && commandText[position] !== '\n') position += 1;
    } else if (pair === '&>' && !powershell) { // `&>` and `&>>` redirect both streams; the `>` is read next
      position += 1;
    } else if (pair === '&&' || pair === '||') {
      finishWord();
      tokens.push({ separator: pair });
      position += 2;
    } else if (';|&()'.includes(char) || (char === '`' && !powershell) || (powershell && (char === '{' || char === '}'))) {
      finishWord();
      tokens.push({ separator: char });
      position += 1;
    } else if (char === '<' && commandText[position + 1] === '<' && commandText[position + 2] !== '<' && !powershell) {
      finishWord();
      const heredoc = /^<<-?\s*(['"]?)([\w.-]+)\1/.exec(commandText.slice(position));
      if (!heredoc) throw new ParseFailure('unreadable here-document');
      pendingHeredocs.push({ delimiter: heredoc[2], indented: heredoc[0].startsWith('<<-') });
      position += heredoc[0].length;
    } else if (char === '>' || char === '<') {
      if (inWord && /^\d+$/.test(word)) inWord = false; // the file descriptor of `2>&1`
      if (inWord) finishWord();
      word = '';
      position += 1;
      while ('<>&|'.includes(commandText[position] || 'x')) position += 1; // also the here-string `<<<`
      while (commandText[position] === ' ' || commandText[position] === '\t') position += 1;
      const target = readWord(commandText, position, powershell, tokens.substitutions); // the redirect target is dropped
      position = target.end;
    } else {
      const piece = readPiece(commandText, position, powershell, tokens.substitutions);
      word += piece.text;
      inWord = true;
      position = piece.end;
    }
  }
  if (pendingHeredocs.length) throw new ParseFailure('unterminated here-document');
  finishWord();
  return tokens;
}

function skipHeredocBody(commandText, position, heredoc) {
  let lineStart = position;
  while (lineStart < commandText.length) {
    const lineEnd = commandText.indexOf('\n', lineStart);
    const line = commandText.slice(lineStart, lineEnd < 0 ? commandText.length : lineEnd).replace(/\r$/, '');
    const next = lineEnd < 0 ? commandText.length : lineEnd + 1;
    if ((heredoc.indented ? line.replace(/^\t+/, '') : line) === heredoc.delimiter) return next;
    lineStart = next;
  }
  throw new ParseFailure('unterminated here-document');
}

function readWord(commandText, start, powershell, substitutions) {
  let position = start;
  let text = '';
  while (position < commandText.length && !/[\s;&|()<>]/.test(commandText[position])) {
    const piece = readPiece(commandText, position, powershell, substitutions);
    text += piece.text;
    position = piece.end;
  }
  return { text, end: position };
}

// One quoted string, one escaped character, or one plain character.
function readPiece(commandText, position, powershell, substitutions) {
  const char = commandText[position];
  const escapeChar = powershell ? '`' : '\\';
  if (char === "'" || (char === '$' && commandText[position + 1] === "'" && !powershell)) {
    const ansi = char === '$';
    let text = '';
    let cursor = position + (ansi ? 2 : 1);
    for (;;) {
      if (cursor >= commandText.length) throw new ParseFailure('unterminated single quote');
      const current = commandText[cursor];
      if (ansi && current === '\\') {
        text += commandText[cursor + 1] || '';
        cursor += 2;
      } else if (current === "'" && powershell && commandText[cursor + 1] === "'") {
        text += "'";
        cursor += 2;
      } else if (current === "'") {
        return { text, end: cursor + 1 };
      } else {
        text += current;
        cursor += 1;
      }
    }
  }
  if (char === '"') {
    let text = '';
    let cursor = position + 1;
    for (;;) {
      if (cursor >= commandText.length) throw new ParseFailure('unterminated double quote');
      const current = commandText[cursor];
      if (current === escapeChar && cursor + 1 < commandText.length) {
        const escaped = commandText[cursor + 1];
        text += powershell || '"\\$`\n'.includes(escaped) ? escaped : current + escaped;
        cursor += 2;
      } else if (current === '"' && powershell && commandText[cursor + 1] === '"') {
        text += '"';
        cursor += 2;
      } else if (!powershell && (commandText.startsWith('$(', cursor) || current === '`') && substitutionCloses(commandText, cursor)) {
        const inner = substitutionEnd(commandText, cursor);
        substitutions.push(commandText.slice(inner.start, inner.end));
        text += commandText.slice(cursor, inner.close);
        cursor = inner.close;
      } else if (current === '"') {
        return { text, end: cursor + 1 };
      } else {
        text += current;
        cursor += 1;
      }
    }
  }
  if (char === escapeChar && position + 1 < commandText.length) {
    return { text: commandText[position + 1] === '\n' ? '' : commandText[position + 1], end: position + 2 };
  }
  return { text: char, end: position + 1 };
}

// An unclosed `$(` or backtick inside double quotes is plain text, so the command around it still parses.
function substitutionCloses(commandText, start) {
  try {
    return Boolean(substitutionEnd(commandText, start));
  } catch (error) {
    return false;
  }
}

// The body of a `$(...)` (nesting counted) or `` `...` `` starting at `start`, and where it closes.
function substitutionEnd(commandText, start) {
  if (commandText[start] === '`') {
    const closing = commandText.indexOf('`', start + 1);
    if (closing < 0) throw new ParseFailure('unterminated backtick');
    return { start: start + 1, end: closing, close: closing + 1 };
  }
  let depth = 0;
  for (let cursor = start + 1; cursor < commandText.length; cursor += 1) {
    if (commandText[cursor] === '(') depth += 1;
    if (commandText[cursor] === ')' && --depth === 0) return { start: start + 2, end: cursor, close: cursor + 1 };
  }
  throw new ParseFailure('unterminated command substitution');
}

function programName(word) {
  const name = String(word).split(/[\\/]/).pop().toLowerCase();
  return name.endsWith('.exe') ? name.slice(0, -4) : name;
}

function expandVariables(text) {
  const home = require('node:os').homedir();
  return text
    .replace(/\$env:(\w+)/gi, (whole, name) => process.env[name] ?? whole)
    .replace(/\$\{(\w+)\}|\$(\w+)/g, (whole, braced, bare) => process.env[braced || bare] ?? whole)
    .replace(/^~(?=$|[\\/])/, home);
}

// Where a directory change leaves the command. One the gate cannot read (a variable it cannot expand, a substitution,
// `-`, the directory stack, no operand) is kept as typed in `unresolved` until an absolute path replaces it.
function movedTo(operand, typed, directory, unresolved) {
  const target = operand === undefined ? '' : expandVariables(operand);
  if (!target || target === '-' || /[$`]/.test(target)) return { directory, unresolved: typed };
  if (unresolved && !pathTools.isAbsolute(target)) return { directory, unresolved };
  return { directory: pathTools.resolve(directory, target), unresolved: '' };
}

const LIST_GOES_ON = new Set(['&&', '||', '|']);
const OPENS_GROUP = /^(?:if|then|else|elif|do|while|until|for|case|select|\{|\}|!)$/;
const EXPORTS = /^(?:export|declare|typeset|local|readonly|set)$/i; // `set` is cmd's
const REPOSITORY_VARIABLE = /^(?:GH_REPO|GH_HOST|GIT_DIR|GIT_WORK_TREE)(?:=|$)/i;

// Simple commands with their directory, the separators around them and their environment prefix.
// A directory change moves the stages after its and-or list only when nothing can skip it or run it apart: it starts
// its list, is neither piped nor in the background, and no group, substitution or compound command opened before it.
// Otherwise only the stages joined to it by && run where it moved; every other stage after it is unresolved.
function splitStages(commandText, workingDir, powershell, depth = 0, unresolvedDir = '') {
  const stages = [];
  let current = [];
  let before = '';
  let settled = { directory: workingDir, unresolved: unresolvedDir };
  let chained = null; // where a directory change leaves the stages joined to it by &&
  let moved = null; // the current and-or list's directory change: as typed, and where the stages after the list run
  let grouped = false;
  let changedDirectory = false;
  let exported = ''; // a command that set a variable naming the repository, for every stage after it
  let environment = {};
  const tokenized = tokenize(commandText, powershell);
  const tokens = [...tokenized, { separator: '' }];
  for (const token of tokens) {
    if (token.word !== undefined) {
      current.push(token.word);
      continue;
    }
    const after = token.separator;
    let words = current;
    if (words.length && !powershell && OPENS_GROUP.test(words[0])) grouped = true;
    while (words.length && !powershell && RESERVED_WORDS.has(words[0])) words = words.slice(1);
    // A variable set for the rest of the command, not as one command's prefix: its value is not followed, so it refuses.
    const setsRepository = words.length && (EXPORTS.test(words[0]) ? words.slice(1).some((word) => REPOSITORY_VARIABLE.test(word))
      : powershell ? /^\$env:\w+=?$/i.test(words[0]) && REPOSITORY_VARIABLE.test(words[0].slice(5))
        : words.every((word) => /^[A-Za-z_]\w*=/.test(word)) && words.some((word) => REPOSITORY_VARIABLE.test(word)));
    const setting = setsRepository ? words.join(' ') : '';
    while (words.length && /^(?:\$env:)?[A-Za-z_]\w*=/i.test(words[0])) {
      const assignment = words.shift();
      const equals = assignment.indexOf('=');
      environment[assignment.slice(0, equals).split(':').pop().toUpperCase()] = assignment.slice(equals + 1);
    }
    let runsElsewhere = '';
    if (words.length && WRAPPERS.has(programName(words[0]))) {
      const wrapper = programName(words[0]);
      // command, builtin and time run a cd in this shell; sudo cannot, and the others run a program.
      const position = words.findIndex((word, index) => FORGE_TOOLS.has(programName(word)) || SHELLS.has(programName(word))
        || (['command', 'builtin', 'time'].includes(wrapper) && CHANGE_DIR.has(programName(word))
          && words.slice(1, index).every((option) => option.startsWith('-'))));
      if (wrapper === 'env') {
        for (const assignment of words.slice(1, position < 0 ? words.length : position).filter((word) => /^[A-Za-z_]\w*=/.test(word))) {
          environment[assignment.slice(0, assignment.indexOf('=')).toUpperCase()] = assignment.slice(assignment.indexOf('=') + 1);
        }
      }
      const directoryOption = { env: /^(?:-[A-Za-z]*C|--chdir)/, sudo: /^(?:-[A-Za-z]*D|--chdir)/ }[wrapper];
      if (position > 0 && directoryOption && words.slice(1, position).some((word) => directoryOption.test(word))) {
        runsElsewhere = words.slice(0, position).join(' ');
      }
      words = position >= 0 ? words.slice(position) : [];
    }
    if (words.length) {
      const name = programName(words[0]);
      const onChain = Boolean(chained) && before === '&&';
      let { directory, unresolved } = onChain ? chained : moved ? { directory: settled.directory, unresolved: moved.typed } : settled;
      if (CHANGE_DIR.has(name)) {
        changedDirectory = true;
        const operand = name.startsWith('pop') ? undefined : words.slice(1).find((word) => !/^-./.test(word)); // options skipped; a lone `-` is kept
        const typed = words.join(' ');
        ({ directory, unresolved } = movedTo(operand, typed, directory, unresolved));
        const settles = !grouped && !LIST_GOES_ON.has(before) && after !== '|' && after !== '&';
        moved = { typed, leaves: settles ? { directory, unresolved } : { directory: settled.directory, unresolved: typed } };
        chained = after === '&&' ? { directory, unresolved } : null;
      } else {
        if (SHELLS.has(name) && depth < 3) {
          const flagAt = words.findIndex((word, index) => index > 0 && /^(?:-[a-z]*c[a-z]*|-command|\/c)$/i.test(word));
          if (flagAt > 0 && words[flagAt + 1] !== undefined) {
            stages.push(...splitStages(words[flagAt + 1], directory, name === 'pwsh' || name === 'powershell', depth + 1,
              unresolved || runsElsewhere || exported));
          }
        }
        chained = after === '&&' && onChain ? chained : null;
      }
      stages.push({ words, directory, unresolved: unresolved || runsElsewhere || exported, before, after, environment: { ...environment },
        nested: depth > 0 });
      if (!powershell) environment = {}; // a bash prefix applies to one command; PowerShell's $env: lasts
    }
    exported = exported || setting;
    if (after && '(){}`'.includes(after)) grouped = true;
    if (!LIST_GOES_ON.has(after) && after !== '(' && after !== '{') { // the and-or list ends; `&` runs all of it apart
      if (moved) settled = after === '&' ? { directory: settled.directory, unresolved: moved.typed } : moved.leaves;
      moved = null;
      chained = null;
    }
    current = [];
    before = after;
  }
  // shortcut: a quoted substitution is read after the whole command, not where it stands, so any directory change in the
  // command leaves it unresolved; upgrade by recording in tokenize where each substitution stands.
  const substitutionUnresolved = (changedDirectory && 'a $(…) substitution in a command that changes directory') || exported
    || settled.unresolved;
  for (const substitution of depth < 3 ? tokenized.substitutions : []) {
    try {
      stages.push(...splitStages(substitution, workingDir, powershell, depth + 1, substitutionUnresolved));
    } catch (error) {
      if (!(error instanceof ParseFailure)) throw error; // an unreadable substitution hides nothing around it
    }
  }
  return stages;
}

// ------------------------------------------------------------------ recognising creations

const BRANCH_READ_ONLY_LONG = new Set(['--delete', '--move', '--list', '--all', '--remotes', '--show-current', '--contains',
  '--no-contains', '--merged', '--no-merged', '--verbose', '--set-upstream-to', '--unset-upstream', '--edit-description',
  '--points-at', '--format', '--sort', '--column', '--help']);

// The branch a git subcommand would create ("?" when unnamed), else ''.
function createdBranch(subcommand, subArguments) {
  const createLetters = { switch: 'cC', checkout: 'bB' }[subcommand];
  if (createLetters) {
    for (let index = 0; index < subArguments.length; index += 1) {
      const argument = subArguments[index];
      if (['--create', '--force-create', '--orphan'].includes(argument) || new RegExp(`^-[a-zA-Z]*[${createLetters}]$`).test(argument)) {
        return subArguments[index + 1] || '?';
      }
      if (new RegExp(`^-[${createLetters}].`).test(argument)) return argument.slice(2);
      if (/^--(?:force-)?create=|^--orphan=/.test(argument)) return argument.split('=').slice(1).join('=');
    }
    return '';
  }
  const positional = subArguments.filter((argument) => !argument.startsWith('-'));
  const shortFlags = subArguments.filter((argument) => /^-[a-zA-Z]/.test(argument)).map((argument) => argument.slice(1)).join('');
  const longFlags = new Set(subArguments.filter((argument) => argument.startsWith('--')).map((argument) => argument.split('=')[0]));
  if (subcommand === 'branch') {
    if (/[dDmMlarvuh]/.test(shortFlags) || [...longFlags].some((flag) => BRANCH_READ_ONLY_LONG.has(flag))) return '';
    if (/[cC]/.test(shortFlags) || longFlags.has('--copy')) return positional[positional.length - 1] || '?';
    return positional[0] || '';
  }
  if (subcommand === 'worktree' && subArguments[0] === 'add') {
    const branchFlag = subArguments.findIndex((argument) => ['-b', '-B', '--orphan'].includes(argument));
    if (branchFlag >= 0) return subArguments[branchFlag + 1] || '?';
    if (subArguments.includes('--detach') || subArguments.includes('-d') || positional.length !== 2) return '';
    return pathTools.basename(positional[1]); // `worktree add <path>` alone makes a branch named after it
  }
  if (subcommand === 'stash' && subArguments[0] === 'branch') return subArguments[1] || '?';
  return '';
}

// A merge request is a pull request here: the same rules apply to both, including the current-branch exemption.
function creationsIn(stage) {
  const splitRequested = 'LASTMILE_SPLIT' in stage.environment;
  return creationsOf(stage).map((creation) => ({ ...creation, splitRequested }));
}

function creationsOf(stage) {
  const words = stage.words;
  const name = programName(words[0]);
  // GIT_DIR, GIT_WORK_TREE, --git-dir and --work-tree move git, and gh and glab through it, off any checkout to judge;
  // GH_HOST moves gh to another host.
  const gitEnvironment = ['GIT_DIR', 'GIT_WORK_TREE', 'GH_HOST'].find((variable) => variable in stage.environment);
  let elsewhere = gitEnvironment ? `${gitEnvironment}=${stage.environment[gitEnvironment]}` : '';
  if (name === 'git') {
    let { directory, unresolved } = stage;
    let position = 1;
    while (position < words.length && words[position].startsWith('-')) {
      if (/^--(?:git-dir|work-tree)=/.test(words[position])) elsewhere = `git ${words[position]}`;
      if (['-C', '-c', '--git-dir', '--work-tree'].includes(words[position]) && position + 1 < words.length) {
        if (words[position] === '-C') {
          ({ directory, unresolved } = movedTo(words[position + 1], `git -C ${words[position + 1]}`, directory, unresolved));
        } else if (words[position] !== '-c') elsewhere = `git ${words[position]} ${words[position + 1]}`;
        position += 1;
      }
      position += 1;
    }
    const branchName = position < words.length ? createdBranch(words[position].toLowerCase(), words.slice(position + 1)) : '';
    return branchName ? [{ kind: 'branch', directory, unresolved: elsewhere || unresolved, repoSlug: '', forge: '', branchName, sourceBranch: '' }] : [];
  }
  const valueFlags = VALUE_FLAGS.get(name) || new Set();
  const repositoryFlags = flagValues(words, '-R', '--repo', valueFlags);
  const repository = oneValue([...repositoryFlags, name === 'gh' ? stage.environment.GH_REPO : '']);
  const plainWords = words.slice(1).filter((word) => !word.startsWith('-')).map((word) => word.toLowerCase());
  const leading = plainWords.slice(0, 2).join(' ');
  const place = { directory: stage.directory, unresolved: elsewhere || stage.unresolved, repoSlug: repository.value, branchName: '?',
    sourceBranch: '', ambiguous: (repositoryFlags.doubt && `its repository may be another flag's value: ${repositoryFlags.doubt}`)
      || (repository.twice && `its repository is named more than once: ${repository.twice}`) };
  const withSource = (flags, toBranch = (value) => value) => {
    const named = oneValue(flags.map(toBranch));
    const why = (flags.doubt && `its source branch may be another flag's value: ${flags.doubt}`)
      || (named.twice && `its source branch is named more than once: ${named.twice}`);
    return why && !place.ambiguous ? { ambiguous: why } : { sourceBranch: named.value };
  };
  // An issue is never gated: it is the record work starts from, and the branch is where new work starts.
  if (name === 'glab' && leading === 'mr create') {
    return [{ ...place, kind: 'pull request', forge: place.repoSlug ? 'gitlab' : '', ...withSource(flagValues(words, '-s', '--source-branch', valueFlags)) }];
  }
  if (name !== 'gh') return [];
  const forge = place.repoSlug ? 'github' : '';
  if (leading === 'pr create') { // head may be owner:branch
    return [{ ...place, kind: 'pull request', forge, ...withSource(flagValues(words, '-H', '--head', valueFlags), (head) => head.split(':').pop()) }];
  }
  if (leading === 'issue develop') return [{ ...place, kind: 'branch', forge }];
  if (plainWords[0] === 'api') {
    const joined = words.join(' ');
    const methodGiven = /(?:-X|--method)[\s=]*(\w+)/i.exec(joined);
    const posts = methodGiven ? methodGiven[1].toUpperCase() === 'POST' : /\s(?:-f|-F|--field|--raw-field|--input)[\s=]/.test(joined);
    const endpoint = /repos\/([^/\s]+\/[^/\s?]+)\/(pulls|git\/refs)\/?(?:\s|$|\?)/.exec(joined);
    if (posts && endpoint) {
      const kind = endpoint[2] === 'pulls' ? 'pull request' : 'branch';
      // `{owner}/{repo}` is gh's placeholder for the working directory's repository, or GH_REPO's; a literal name is the target.
      if (endpoint[1].includes('{')) return [{ ...place, kind, forge }];
      return [{ ...place, kind, forge: 'github', repoSlug: endpoint[1], ambiguous: '' }];
    }
    const mutation = /\bgraphql\b/.test(joined) && /\bcreate(PullRequest|Ref)\b/.exec(joined);
    if (mutation) {
      return [{ ...place, kind: mutation[1] === 'PullRequest' ? 'pull request' : 'branch', forge,
        unreadable: `a GraphQL create${mutation[1]} names its repository by an ID lastmile cannot read` }];
    }
  }
  return [];
}

// shortcut: the value-taking flags of gh pr create and gh issue develop, and of glab mr create, from memory of their
// documented flags; a flag after a value-taking flag missing here is still read as a flag, so add any seen misread.
const VALUE_FLAGS = new Map([
  ['gh', new Set(['-t', '--title', '-b', '--body', '-F', '--body-file', '-B', '--base', '-a', '--assignee', '-l', '--label', '-m',
    '--milestone', '-r', '--reviewer', '-T', '--template', '-p', '--project', '--recover', '-n', '--name', '--branch-repo', '-R', '--repo',
    '-H', '--head'])],
  ['glab', new Set(['-t', '--title', '-d', '--description', '-b', '--target-branch', '-a', '--assignee', '-l', '--label', '-m', '--milestone',
    '--reviewer', '-i', '--issue', '--target-project', '--related-issue', '--recover', '-R', '--repo', '-s', '--source-branch'])],
]);

// Every value a flag is given, as `-R v`, `-Rv`, `-R=v`, `--repo v` or `--repo=v`. `doubt` is set to a word that may be
// another flag's value or hide the flag: a joined form after a flag word, an exact or `=` form after a value-taking
// flag, a short cluster holding the flag's letter (`-cR`), or a match holding a space.
function flagValues(words, short, long, valueFlags) {
  const values = [];
  for (let index = 1; index < words.length; index += 1) {
    const [previous, word] = [words[index - 1], words[index]];
    let value;
    if (word === short || word === long) {
      value = words[(index += 1)] || '';
      if (valueFlags.has(previous)) values.doubt = word;
    } else if (word.startsWith(`${long}=`)) {
      value = word.slice(long.length + 1);
      if (valueFlags.has(previous)) values.doubt = word;
    } else if (word.startsWith(short)) {
      value = word.slice(short.length).replace(/^=/, '');
      if (previous.startsWith('-') && !previous.includes('=')) values.doubt = word;
    } else {
      if (/^-[A-Za-z]{2,}/.test(word) && word.includes(short[1])) values.doubt = word;
      continue;
    }
    if (/\s/.test(word) || /\s/.test(value)) values.doubt = word;
    values.push(value);
  }
  return values;
}

// The one value given, '' for none; `twice` lists them when they differ (gh and glab take the last, the gate cannot).
function oneValue(values) {
  const distinct = [...new Set(values.filter(Boolean))];
  return distinct.length > 1 ? { value: '', twice: distinct.join(', ') } : { value: distinct[0] || '', twice: '' };
}

// A URL-encoded GitLab project path as a path; a stray % is kept as written.
function decodedPath(text) {
  try {
    return decodeURIComponent(text);
  } catch (error) {
    return text;
  }
}

// Every creation the call makes. Anything that cannot be parsed creates nothing the gate can see.
function recognise(hookPayload) {
  const toolName = String(hookPayload.tool_name || '');
  const toolInput = hookPayload.tool_input || {};
  const cwd = String(hookPayload.cwd || process.cwd());
  const mcpMatch = MCP_CREATE.exec(toolName);
  if (mcpMatch) {
    // GitLab's tools name the project by project_id (a URL-encoded path or a numeric ID), GitHub's by owner and repo.
    const projectId = String(toolInput.project_id ?? '');
    // Only GitLab's tools are named create_merge_request, and they ignore owner and repo.
    const githubSlug = mcpMatch[1] !== 'create_merge_request' && toolInput.owner && toolInput.repo ? `${toolInput.owner}/${toolInput.repo}` : '';
    const repoSlug = projectId ? decodedPath(projectId) : githubSlug;
    // Both namings at once would let the one the tool ignores choose which repository is read.
    const ambiguous = projectId && githubSlug ? 'the call names a GitLab project_id and a GitHub owner and repo' : '';
    const forge = projectId ? 'gitlab' : githubSlug ? 'github' : '';
    const kind = mcpMatch[1] === 'create_branch' ? 'branch' : 'pull request';
    const sourceBranch = String(toolInput.source_branch || toolInput.head || '').split(':').pop(); // GitHub's head may be owner:branch
    return [{ kind, directory: cwd, unresolved: '', repoSlug, forge, ambiguous, branchName: '?', sourceBranch, splitRequested: false }];
  }
  const commandText = toolName === 'Bash' || toolName === 'PowerShell' ? String(toolInput.command || '') : '';
  if (!PRECHECK_TOOL.test(commandText) || !PRECHECK_VERB.test(commandText)) return [];
  try {
    return splitStages(commandText, cwd, toolName === 'PowerShell').flatMap(creationsIn);
  } catch (error) {
    if (error instanceof ParseFailure) return [];
    throw error;
  }
}

// ------------------------------------------------------------------ identity
// One identity for what a creation targets: { forge, host, repo, branch, tip, directory }. forge is github, gitlab or
// local; host is lower case, or `?` when nothing shows it (a literal, never a wildcard); repo is the project path in
// lower case, or a local checkout's root; directory is the root of a local checkout of the target, or ''. Approvals
// compare repositoryKey, exactly.

// One spelling per directory, as git prints it: a Windows 8.3 short name becomes the long name and a symbolic link its
// target, so paths from the payload and from git compare and key alike. A path that does not exist is kept as given.
function canonicalPath(directory) {
  try {
    return fileSystem.realpathSync.native(directory);
  } catch (error) {
    return directory;
  }
}

// The nearest ancestor holding .git, found without running git.
function repoRoot(directory) {
  let candidate = pathTools.resolve(directory || '.');
  for (;;) {
    if (fileSystem.existsSync(pathTools.join(candidate, '.git'))) return canonicalPath(candidate);
    const parent = pathTools.dirname(candidate);
    if (parent === candidate) return '';
    candidate = parent;
  }
}

// Git Bash spells C:\x as /c/x, which Node on Windows resolves to <drive>:\c\x; read that back as C:\x when only it exists.
function gitBashDirectory(directory, toolName) {
  const drivePath = /^[A-Za-z]:\\([A-Za-z])(?:\\(.*))?$/.exec(directory);
  if (process.platform !== 'win32' || toolName !== 'Bash' || !drivePath || fileSystem.existsSync(directory)) return directory;
  return `${drivePath[1].toUpperCase()}:\\${drivePath[2] || ''}`;
}

// This section's own runner, so the copy in the sibling plugin needs nothing from outside it. Trimmed output, '' on failure.
function identityGit(directory, gitArguments, timeoutMilliseconds) {
  const result = require('node:child_process').spawnSync('git', ['-C', directory, ...gitArguments], {
    encoding: 'utf8', timeout: Math.max(timeoutMilliseconds, 100), env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
  });
  return result.status === 0 ? String(result.stdout || '').trim() : '';
}

function remoteHost(remoteUrl) {
  const found = /^[a-z+]+:\/\/(?:[^@/]+@)?([^/:]+)/.exec(remoteUrl) || /^(?:[^@/]+@)?([^:/]+):/.exec(remoteUrl);
  return found ? found[1] : '';
}

// A remote URL, scp-style address or repository name as `host/path` (or the path alone), lower case, without `.git`.
function repoLocation(text) {
  const lower = String(text).trim().toLowerCase();
  const location = /^[a-z+]+:\/\//.test(lower) ? lower.replace(/^[a-z+]+:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?/, '$1')
    : lower.replace(/^(?:[^@/]+@)?([^:/]+):/, '$1/');
  return location.replace(/(?:\.git)?\/*$/, '').replace(/^\/+/, '');
}

const LOCAL_ORIGIN = /^(?:file:|[a-z]:[\\/]|\/|\.{1,2}[\\/]|\\\\)/;

// GitHub's own hosts, and a dotless host (an SSH alias, or a GitLab on localhost), are read with gh, which reads github.com.
// shortcut: they all key as github.com, so an SSH alias for another host shares github.com's keys; upgrade with
// GitHub Enterprise support.
function readWithGh(host) {
  return !host.includes('.') || /(^|\.)github\.com$/.test(host);
}

// The forge, host and project path an origin URL names; forge local for none or a local path.
function originIdentity(originUrl) {
  const url = String(originUrl).trim().toLowerCase();
  if (!url || LOCAL_ORIGIN.test(url)) return { forge: 'local', host: '', repo: '' };
  const host = remoteHost(url);
  const location = repoLocation(url);
  const repo = host && location.startsWith(`${host}/`) ? location.slice(host.length + 1) : location;
  return readWithGh(host) ? { forge: 'github', host: 'github.com', repo } : { forge: 'gitlab', host, repo };
}

// A repository named by `-R`, a GitLab project_id or GitHub's owner and repo. gh reads `HOST/OWNER/REPO`; for glab a
// plain path is always the project path (subgroups), on the host of the GitLab checkout it runs in, where glab reads;
// `?` when no GitLab checkout supplies one.
function namedIdentity(forge, name, origin) {
  let host = remoteHost(String(name).trim().toLowerCase());
  let repo = repoLocation(name);
  if (host) repo = repo.slice(host.length + 1);
  else if (forge === 'github' && repo.split('/').length === 3) [host, repo] = [repo.split('/')[0], repo.split('/').slice(1).join('/')];
  if (forge === 'github') return { forge, host: !host || readWithGh(host) ? 'github.com' : host, repo };
  return { forge, host: host || (origin && origin.forge === 'gitlab' ? origin.host : '?'), repo };
}

function repositoryKey(identity) {
  return `${identity.forge}:${identity.forge === 'local' ? identity.repo : `${identity.host}/${identity.repo}`}`;
}

// The checkout a directory is in: its root, its origin's identity and its current branch; null outside a repository.
function checkoutOf(directory, timeoutMilliseconds) {
  const root = repoRoot(directory);
  if (!root) return null;
  const origin = originIdentity(identityGit(root, ['remote', 'get-url', 'origin'], timeoutMilliseconds));
  if (origin.forge === 'local') origin.repo = root;
  return { ...origin, root, branch: identityGit(root, ['symbolic-ref', '-q', '--short', 'HEAD'], timeoutMilliseconds) };
}

// What a creation targets, and the checkout its command runs in (`here`, or null); { refusal, text } when the gate
// cannot tell: a repository or branch named two ways, one named in a form it cannot read, or a directory it cannot
// resolve. Never the session's directory instead.
function creationTarget(creation, cwd, toolName, timeoutMilliseconds = 3000) {
  if (creation.ambiguous) return { refusal: 'ambiguous', text: creation.ambiguous };
  if (creation.unreadable) return { refusal: 'unreadable', text: creation.unreadable };
  if (creation.unresolved) return { refusal: 'directory', text: creation.unresolved };
  const directory = gitBashDirectory(creation.directory || cwd, toolName);
  if (creation.directory !== cwd && !fileSystem.statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    return { refusal: 'directory', text: directory };
  }
  const here = checkoutOf(directory, timeoutMilliseconds);
  const named = creation.forge ? namedIdentity(creation.forge, creation.repoSlug, here) : null;
  const target = named || (here ? { forge: here.forge, host: here.host, repo: here.repo } : { forge: 'local', host: '', repo: '' });
  const own = Boolean(here) && repositoryKey(here) === repositoryKey(target);
  const branch = creation.sourceBranch || (own ? here.branch : '');
  const tip = own && branch ? identityGit(here.root, ['rev-parse', '-q', '--verify', `refs/heads/${branch}`], timeoutMilliseconds) : '';
  return { target: { ...target, branch, tip, directory: own ? here.root : '' }, here };
}

const FORGE_NAMES = { github: 'GitHub', gitlab: 'GitLab' };

// The three lines that show a target wherever one is shown; a line whose value is unknown is left out.
function targetLines(target) {
  const repository = target.forge === 'local' ? `Repository: ${target.repo} (local)`
    : `Repository: ${target.repo} (${FORGE_NAMES[target.forge]}, ${target.host === '?' ? 'host unknown' : target.host})`;
  const branch = target.branch && `Branch: ${target.branch}${target.tip ? ` (tip ${target.tip.slice(0, 7)})` : ''}`;
  return [target.repo && repository, target.directory && `Checkout: ${target.directory}`, branch].filter(Boolean).join('\n');
}

// A target's fields for a decision-log entry.
function targetFields(target) {
  return { target: target ? repositoryKey(target) : '', ...(target?.branch ? { branch: target.branch } : {}),
    ...(target?.directory ? { directory: target.directory } : {}) };
}

const REFUSED_CAP = 9;

// The targets refused this session in the order first refused, one entry per repository key, each with the number it
// was shown with; entries of another shape are dropped.
function refusedTargets(list) {
  return Array.isArray(list) ? list.filter((entry) => entry && typeof entry === 'object' && typeof entry.key === 'string'
    && Number.isInteger(entry.number)) : [];
}

// The list after refusing a creation in `target`: an entry for its key is updated where it stands and keeps its
// number; a new key is added at the end as `next`, a number the session has never given.
function withRefusal(list, target, clock, next) {
  const key = repositoryKey(target);
  const entries = refusedTargets(list);
  const older = entries.find((entry) => entry.key === key);
  const entry = { key, number: older ? older.number : next, forge: target.forge,
    host: target.host, repo: target.repo, branch: target.branch, tip: target.tip, directory: target.directory, clock };
  return older ? entries.map((each) => (each === older ? entry : each)) : [...entries, entry].slice(-REFUSED_CAP);
}

// The list as shown for a choice: `1. Repository: ...`, the other lines indented under it.
function numberedTargets(list) {
  return refusedTargets(list).map((entry) => `${entry.number}. ${targetLines(entry).split('\n').join('\n   ')}`).join('\n');
}

// <<< copied region ends

module.exports = { COPIED_FROM, COPIED_SHA256, tokenize, splitStages, programName, expandVariables, recognise, ParseFailure,
  creationTarget, checkoutOf, repoRoot, gitBashDirectory, repositoryKey, targetLines, targetFields, refusedTargets, numberedTargets,
  REFUSED_CAP };
