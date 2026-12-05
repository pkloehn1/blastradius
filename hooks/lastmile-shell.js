'use strict';
// A verbatim copy of the shell-parsing region of lastmile (https://github.com/pkloehn1/lastmile),
// hooks/lastmile.js at commit 4cad6b7, so blastradius works without lastmile installed.
// Do not edit between the markers: tests/hooks.test.js fails when this region no longer hashes to
// COPIED_SHA256, and, where a lastmile checkout is found, when lastmile's own region differs.
// To take a newer lastmile: copy its region again and record the new hash and commit.

const fileSystem = require('node:fs');
const pathTools = require('node:path');

const COPIED_FROM = '4cad6b7';
const COPIED_SHA256 = 'bd3e9d3cba6c8d099c4af949877381e62bbdba9af96abf1b69c76ef84923f556';

// >>> copied region begins
// ------------------------------------------------------------------ shell parsing

const WRAPPERS = new Set(['sudo', 'env', 'command', 'builtin', 'exec', 'nice', 'nohup', 'time', 'timeout', 'stdbuf', 'xargs']);
const CHANGE_DIR = new Set(['cd', 'pushd', 'chdir', 'set-location', 'sl', 'push-location']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'pwsh', 'powershell', 'cmd']);
const FORGE_TOOLS = new Set(['git', 'gh', 'glab']);
// Bash words that open a compound command; the command after them is a stage of its own.
const RESERVED_WORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '{', '}', '!']);
const PRECHECK_TOOL = /(?:^|[\s;&|(`'"$=])(?:[^\s;&|'"]*[\\/])?(?:git|gh|glab)(?:\.exe)?(?=[\s'"])/i;
const PRECHECK_VERB = /\b(?:switch|checkout|branch|worktree|stash|create|develop|api)\b/;
const MCP_CREATE = /^mcp__.+__(create_issue|issue_write|create_branch|create_pull_request\w*|create_merge_request)$/;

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

// Simple commands with their directory, the separators around them and their environment prefix.
function splitStages(commandText, workingDir, powershell, depth = 0) {
  const stages = [];
  let current = [];
  let before = '';
  let directory = workingDir;
  let environment = {};
  const tokenized = tokenize(commandText, powershell);
  const tokens = [...tokenized, { separator: '' }];
  for (const token of tokens) {
    if (token.word !== undefined) {
      current.push(token.word);
      continue;
    }
    let words = current;
    while (words.length && !powershell && RESERVED_WORDS.has(words[0])) words = words.slice(1);
    while (words.length && /^(?:\$env:)?[A-Za-z_]\w*=/i.test(words[0])) {
      const assignment = words.shift();
      const equals = assignment.indexOf('=');
      environment[assignment.slice(0, equals).split(':').pop().toUpperCase()] = assignment.slice(equals + 1);
    }
    if (words.length && WRAPPERS.has(programName(words[0]))) {
      const position = words.findIndex((word) => FORGE_TOOLS.has(programName(word)) || SHELLS.has(programName(word)));
      words = position >= 0 ? words.slice(position) : [];
    }
    if (words.length) {
      const name = programName(words[0]);
      if (CHANGE_DIR.has(name) && words[1] && !words[1].startsWith('-')) {
        directory = pathTools.resolve(directory, expandVariables(words[1]));
      } else if (SHELLS.has(name) && depth < 3) {
        const flagAt = words.findIndex((word, index) => index > 0 && /^(?:-[a-z]*c[a-z]*|-command|\/c)$/i.test(word));
        if (flagAt > 0 && words[flagAt + 1] !== undefined) {
          stages.push(...splitStages(words[flagAt + 1], directory, name === 'pwsh' || name === 'powershell', depth + 1));
        }
      }
      stages.push({ words, directory, before, after: token.separator, environment: { ...environment }, nested: depth > 0 });
      if (!powershell) environment = {}; // a bash prefix applies to one command; PowerShell's $env: lasts
    }
    current = [];
    before = token.separator;
  }
  for (const substitution of depth < 3 ? tokenized.substitutions : []) {
    try {
      stages.push(...splitStages(substitution, directory, powershell, depth + 1));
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
  if (name === 'git') {
    let directory = stage.directory;
    let position = 1;
    while (position < words.length && words[position].startsWith('-')) {
      if (['-C', '-c', '--git-dir', '--work-tree'].includes(words[position]) && position + 1 < words.length) {
        if (words[position] === '-C') directory = pathTools.resolve(directory, expandVariables(words[position + 1]));
        position += 1;
      }
      position += 1;
    }
    const branchName = position < words.length ? createdBranch(words[position].toLowerCase(), words.slice(position + 1)) : '';
    return branchName ? [{ kind: 'branch', directory, repoSlug: '', branchName }] : [];
  }
  const repoFlag = words.findIndex((word) => word === '-R' || word === '--repo');
  const repoSlug = repoFlag >= 0 && words[repoFlag + 1] ? words[repoFlag + 1] : '';
  const plainWords = words.slice(1).filter((word) => !word.startsWith('-')).map((word) => word.toLowerCase());
  const leading = plainWords.slice(0, 2).join(' ');
  if (name === 'glab' && (leading === 'issue create' || leading === 'mr create')) {
    return [{ kind: leading === 'issue create' ? 'issue' : 'pull request', directory: stage.directory, repoSlug: '', branchName: '?' }];
  }
  if (name !== 'gh') return [];
  const ghKinds = { 'issue create': 'issue', 'pr create': 'pull request', 'issue develop': 'branch' };
  if (ghKinds[leading]) return [{ kind: ghKinds[leading], directory: stage.directory, repoSlug, branchName: '?' }];
  if (plainWords[0] === 'api') {
    const joined = words.join(' ');
    const methodGiven = /(?:-X|--method)[\s=]*(\w+)/i.exec(joined);
    const posts = methodGiven ? methodGiven[1].toUpperCase() === 'POST' : /\s(?:-f|-F|--field|--raw-field|--input)[\s=]/.test(joined);
    const endpoint = /repos\/[^/\s]+\/[^/\s?]+\/(issues|pulls|git\/refs)\/?(?:\s|$|\?)/.exec(joined);
    if (posts && endpoint) {
      return [{ kind: { issues: 'issue', pulls: 'pull request' }[endpoint[1]] || 'branch', directory: stage.directory, repoSlug, branchName: '?' }];
    }
    const mutation = /\bgraphql\b/.test(joined) && /\bcreate(Issue|PullRequest|Ref)\b/.exec(joined);
    if (mutation) {
      return [{ kind: { Issue: 'issue', PullRequest: 'pull request' }[mutation[1]] || 'branch', directory: stage.directory, repoSlug, branchName: '?' }];
    }
  }
  return [];
}

// Every creation the call makes. Anything that cannot be parsed creates nothing the gate can see.
function recognise(hookPayload) {
  const toolName = String(hookPayload.tool_name || '');
  const toolInput = hookPayload.tool_input || {};
  const cwd = String(hookPayload.cwd || process.cwd());
  const mcpMatch = MCP_CREATE.exec(toolName);
  if (mcpMatch) {
    if (mcpMatch[1] === 'issue_write' && String(toolInput.method || 'create').toLowerCase() !== 'create') return [];
    const repoSlug = toolInput.owner && toolInput.repo ? `${toolInput.owner}/${toolInput.repo}` : '';
    const kind = { create_branch: 'branch', create_issue: 'issue', issue_write: 'issue' }[mcpMatch[1]] || 'pull request';
    return [{ kind, directory: cwd, repoSlug, branchName: '?', splitRequested: false }];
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

// <<< copied region ends

module.exports = { COPIED_FROM, COPIED_SHA256, tokenize, splitStages, programName, expandVariables, recognise, ParseFailure };
