# blastradius

Sizes the process an AI agent applies to a change based on what the change can
**reach**, not how many lines it touches. A two-line fix and a new subsystem
should not cost the same ceremony — but the cheap proxy for "small" is diff
size, and diff size is wrong.

> Reach, not size.

## The evidence it is built on

Two changes from the same week in the same repo:

| Change | Diff | Blast radius |
|---|---|---|
| Removed one `ubuntu-latest` entry from a CI matrix | **1 line** | Silently disabled an encoding check that only ran on that leg, and orphaned a required status check — which would have frozen **every pull request indefinitely** |
| Renamed an identifier across 51 sites | **29 files** | None. Under 22% churn per file, behaviour byte-identical |

Any rule keyed to line count gets both of these backwards.

## Install

```sh
claude plugin marketplace add pkloehn1/blastradius
claude plugin install blastradius@blastradius
```

`claude plugin update blastradius@blastradius` moves it to the latest release —
a copied directory has no such path, which is why this installs as a plugin.

The hooks need `node` 22 or later on `PATH`, as ECC, ponytail and lastmile do.
They use only Node's standard library, and `git`. Without `node`, each hook
fails and Claude Code shows a hook error; the tool call still goes ahead,
because no blastradius hook is configured to block when it fails.

Deliberately a **separate plugin** from
[lastmile](https://github.com/pkloehn1/lastmile) so it can be disabled on
its own. lastmile makes an agent do *more*; this one lets it do *less*, and you
should be able to remove the second without losing the first. It carries its
own copy of lastmile's shell parser (`hooks/lastmile-shell.js`), so it needs
nothing from lastmile.

## Commands

Each action has three routes:
- **A slash command:** type it, and blastradius carries it out before the model
  reads anything. The model then states the outcome in one line.
- **Ordinary words:** the model picks the action, says which one and why, and
  sends it. You confirm the three loosening actions at Claude Code's own
  permission prompt, which the model cannot answer.
- **A typed phrase,** as the whole prompt: the fallback that never involves the
  model. Its answer shows under Claude Code's "blocked by hook" label, which is
  how Claude Code presents a hook that consumes a prompt.

| Action | Slash command | Typed phrase | In ordinary words, for example | Who confirms |
|---|---|---|---|---|
| See the weight and the review state | `/blastradius:status` | `blastradius status` | "what does blastradius make of this?" | Nobody: it only reads |
| Switch back on | `/blastradius:on` | `blastradius on` | "turn blastradius back on" | Nobody: it adds care; it works while blastradius is off |
| Switch off for this session | `/blastradius:off` | `blastradius off` | "stop blastradius" | You: the slash command or the phrase, or Yes at the prompt |
| Count a branch's tip as reviewed without a review | `/blastradius:review-ok [n]` | `blastradius review ok [n]` | "skip the review, open the pull request" | You, the same ways |
| Allow one more review round on a branch | `/blastradius:round [n]` | `blastradius round ok [n]` | "run the reviewer once more" | You, the same ways |

`blastradius reset`, typed, also clears the session's state.

`review-ok` and `round` apply to one branch from the session's list: every
branch blastradius has weighed this session, in the order first weighed, each
with a number it keeps for the session. With an empty list they grant nothing.
With one branch, they apply to it. With several and no number, they apply
nothing and show the numbered list. A number, digits only, picks that branch,
as in `/blastradius:review-ok 2`; a denial prints its branch's number. Every
answer names the branch in full. `review-ok` covers the tip the list shows: a
newer commit needs a review.

How each rule is held:
- **The model cannot run the user-only three.** Their skills set
  `disable-model-invocation: true`, and the gate denies a Skill call for them.
  Their work is done only by the `expand` hook, which Claude Code runs when you
  type the command, never when the model calls the Skill tool.
- **For ordinary words,** the model sends
  `node "<plugin>/hooks/blastradius.js" control <action>` as the whole command,
  with nothing chained, piped, substituted or redirected. The gate answers only
  that exact form:
  - it lets `status` and `on` run at once;
  - it asks you about `off`, `review-ok` and `round`;
  - it denies an action that does not exist, with the list of valid ones.

  `review-ok` and `round` take an optional number, `control review-ok <n>`.
  The gate picks the branch when it asks, and the question names it, so a
  branch weighed between the question and your Yes changes nothing. With
  several branches and no number it asks you nothing; the model gets the
  numbered list to put to you.

  The `record` hook applies the action only for the call the gate answered, so
  your No changes nothing. Any other form gets no answer from the gate, and
  `record` tells the model nothing changed.
- **A subagent is refused** `off`, `review-ok` and `round`, with no override.
- **Where Claude Code cannot show you a prompt,** the gate denies the three
  loosening actions and names the slash command. That covers
  `bypassPermissions`, `dontAsk`, a missing mode and any mode blastradius does
  not know.

## What the hooks enforce

The skill text is read once and then summarised, so the hooks act at the moment
a rule applies, on facts git reports rather than on the model's account of
them.

### The weight of a branch

The weight comes from the paths the branch changes, against its merge base with
the default branch (`origin/HEAD`, else `origin/main`, `origin/master`, `main` or
`master`). The commits always count; for the checked-out branch, staged,
unstaged and untracked files count on top; a remote's copy of the branch is
weighed too, or refused (see below). The two
lists live in `skills/blastradius/SKILL.md`, in the `blastradius-heavy` and
`blastradius-light` blocks:

- A path on the heavy list is heavy, with that list's reason: CI and release
  path, pinned output, public surface or data shape, required checks or
  repository configuration, security or privacy policy, dependencies, and
  user-visible output.
- A path neither list covers is heavy: "nothing shows it light". So any source
  change is heavy.
- Light needs every path to be shown light, as a new test file or
  documentation. An edited or deleted test is heavy.

Concurrency and time handling cannot be seen from a path. Source code is heavy
anyway, so a review covers them. Nor can the three heavy entries in
[What heavy requires](#what-heavy-requires): a first-time control, a restart of
a shared single point of failure, and an open sibling branch. The model weighs
those from the skill text alone.

### A review before a pull or merge request on a heavy branch (`gate`, `record`)

`gh pr create`, `glab mr create`, a `gh api` pull-request POST or GraphQL
mutation, and the MCP create-pull-request tools are recognised by structure,
not text. On a heavy branch they are denied until a review is recorded for the
branch's current tip.

The branch weighed is the one the request targets, found by the code copied
from lastmile, as lastmile finds it:
- **Repository:** the one `gh -R`, `glab mr create -R`, a `GH_REPO=` prefix, a
  `gh api` path, a GitLab MCP `project_id` or a GitHub MCP `owner` and `repo`
  names; else the `origin` of the directory the command runs in.
- **Checkout:** that directory, moved by `cd`, `pushd`, `Set-Location` or
  `git -C`; a Git Bash path such as `/c/work/shop` counts as `C:\work\shop`. It
  must be a checkout of the repository: same forge, host and path.
- **Branch:** the source branch the request names (`--head`, `-H`,
  `--source-branch`, `-s`, MCP `head` or `source_branch`), else the checkout's
  current branch. A branch not checked out is weighed from its commits alone.

Refused with no override, in lastmile's words: a directory the gate cannot
resolve, a repository or branch named two ways, a GraphQL `createPullRequest`,
a repository the directory is not a checkout of, and a detached HEAD with no
source branch named. Never the session's directory instead.

Every denial, question, answer and status report shows the target in up to
three lines, as lastmile does; each decision-log entry carries its key, branch
and checkout. A denial reads:

```text
Not created: pull request
Repository: acme/shop (GitHub, github.com)
Checkout: C:\work\shop
Branch: feat/cart (tip 1a2b3c4)

Weight: heavy (2 of 3 changed paths)
  - .github/workflows/ci.yml: CI and release path
  - src/cart.js: nothing shows it light

Review: none recorded for tip 1a2b3c4.
  Rounds on this branch: 0 of 2.

Choices:
  1. Review this tip, then create it again: run the blastradius:reviewer
     agent in the foreground, with this line in its brief:
       Target: C:\work\shop feat/cart
  2. Create it without a review: the user says so, or types /blastradius:review-ok 1

For Claude:
  Stop and tell the user the weight and the two choices in plain words.
  Skip the review only after the user says so in their own words. Then:
  - first write one line naming the action, for example:
    "You asked to skip the review, so I am sending blastradius's review-ok;
    you will be asked to confirm."
  - then send, as the whole command:
      node "<plugin>/hooks/blastradius.js" control review-ok 1
  The user then confirms at the prompt.
```

A review is recorded when the `blastradius:reviewer` agent finishes in the
foreground and its report carries `Necessity:` and `Sizing:` lines. Its brief
must name the branch on one line, `Target: <checkout> <branch>`, as the denial
prints it. The review counts for that branch, at the tip it had when the
reviewer started, and for no other; a launch the gate did not see is not
counted, and the reviewer runs again. A launch with no such line, two, or one
naming no existing checkout and branch is refused with the session's numbered
list: a hook cannot offer a choice at an agent launch. A fix round needs a
review of its own. Each finished reviewer run counts as a round on the branch;
a third is denied until you type `/blastradius:round <n>`. Records are kept per
repository and branch, so a review from an earlier session still counts for the
same tip.

When git cannot say, the creation is denied with the real cause and its fix:
- git not found, including the case of a terminal opened before the install;
- no default branch;
- not a git repository;
- a branch the checkout does not have;
- a branch whose copy on any configured remote is ahead of it: "Fix: pull";
- a branch whose remote copy has diverged from it (an amend or rebase after a
  push, or commits pushed by someone else): the request waits until the two
  agree;
- more than 8 distinct remote copies of the branch: prune stale remotes;
- when the checkout is ahead of a remote copy, the commits that copy holds,
  from that copy's own merge base, are weighed too;
- git's own first line of error.

### The reviewer agent (`agents/reviewer.md`, `gate`, `reviewer`)

A read-only reviewer with `Read`, `Grep`, `Glob` and `Bash`. Its prompt opens
with the necessity ladder: does each part need to exist, does something already
do it, is it the smallest complete change. Two hooks hold it to that:
- The gate denies any reviewer shell command that writes: anything but
  read-only git subcommands and reading tools, any redirect, `tee` or
  `Set-Content`, and `find` with an action.
- When its report lacks `Necessity:` or `Sizing:`, the `reviewer` hook keeps it
  going once.

### Reminders and the core (`remind`, `session`, `subagent`)

The first file edit of each turn, and every delegation to an agent other than
the reviewer, gets the branch's weight as context, with what belongs in a
brief. The skill's `## Core` section (about 4.3 KB, under the hook-output cap)
is injected at session start and into every subagent: the heavy list, what
heavy requires, the light claim line, the five rider tests, the gate and the
controls.

### Beside lastmile

Both plugins can answer `gh pr create`. Claude Code takes the stricter answer
(deny, then defer, then ask, then allow), so lastmile's open-work denial and
blastradius's review denial each stand. A tip that blastradius lets through can
still be asked about or denied by lastmile.

## Hooks and switches

| Id | Event | Does |
|---|---|---|
| `gate` | PreToolUse | Denies a pull or merge request on a heavy target branch until a review is recorded for its tip, and one whose target it cannot read; denies a reviewer launch without a `Target:` line, and a third review round without you; keeps the reviewer's shell read-only; answers the model's control form; denies the model a Skill call for `/blastradius:off`, `review-ok` and `round` |
| `remind` | PreToolUse | Gives the branch's weight at the first edit of a turn and at every delegation |
| `record` | PostToolUse | Records a finished review round against the tip of the branch its brief's `Target:` line names, and applies a control action for the one call the gate answered |
| `reviewer` | SubagentStop | Keeps the reviewer going once when its report lacks `Necessity:` or `Sizing:` |
| `session` | SessionStart | Injects the core |
| `subagent` | SubagentStart | Injects the core into each subagent |
| `prompt` | UserPromptSubmit | Counts turns, prunes state older than 14 days, and consumes your typed phrases |
| `expand` | UserPromptExpansion | Carries out a `/blastradius:<action>` you type, and gives the model the outcome |

Set these in the environment you start Claude Code from, so the model cannot
change them:

| Variable | Effect |
|---|---|
| `BLASTRADIUS_GATE=remind` | Denials become context only |
| `BLASTRADIUS_GATE=off` | Every blastradius hook exits as soon as it starts |
| `BLASTRADIUS_DISABLE=<ids>` | A comma-separated list of hook ids to switch off, for example `remind` |

Session state and review records are kept under Claude Code's plugin data
directory, and files older than 14 days are pruned.

## What is not enforced, and the known ways round

- **The light line itself.** No hook can check that the model wrote "Classified
  light: …" before a light change, or that a brief carries the weight. The
  reminders put the weight in front of it; the sentence stays an instruction.
- **Commands the parser cannot see:** a script file, `python -c`, a git alias,
  or a request made with `curl`, as for lastmile.
- **The base branch:** the weight is taken against the default branch, even
  when `--base` names another.
- **A repository with no checkout where the command runs** cannot be weighed,
  so a request for it is refused: `gh pr create -R other/repo` from a checkout
  of another repository, or an MCP tool naming another project. Run it from a
  checkout of the target. A numeric GitLab `project_id` never matches a
  checkout's path, so it is refused the same way.
- **A source branch only on the remote,** not in the checkout, cannot be
  weighed, and is refused.
- **The reminders** weigh the current branch of the session's directory, not
  the repository a file edit is in.
- **The list** keeps the last nine branches weighed. Records written before
  branches were keyed by repository are not read: they grant nothing and age
  out after 14 days.
- **`reset`** clears the session's list and its numbering, so a number from
  before a reset can name another branch after it.
- **The `Target:` line** is what the hook credits: it cannot tell that the
  brief's prose asked for another branch, so the line and the prose must agree.
- **A push to a URL that matches no configured remote** writes no tracking
  ref, so that copy is not seen; closing it needs a forge call, which is out
  of scope.
- **A tip that moves away and back** to the launch tip while a reviewer runs is
  credited, since the hook compares the tip at launch and at the end.
- **Copied wording:** a GraphQL refusal says "lastmile cannot read", since the
  text comes from the copied code.
- **A reviewer run in the background** is not recorded: its report is not in
  the result.
- **Rounds** count each finished reviewer run, including one whose report was
  not counted.

Not verified yet, by any test or live session:

- How Claude Code lays out a deny reason and the permission prompt for these
  messages.
- The deny in `bypassPermissions` and `dontAsk` modes, in a real session.
- A model trying a user-only command itself, in a real session.
- The `Agent` result shape for a reviewer that ends with a hand-back. The
  `reviewer` hook marks the report at `SubagentStop` for that case.
- macOS.

## How it works

**Heavy is the default.** A change is automatically heavy if it touches CI or
release, anything a golden file pins, a public surface or data model, required
checks or repo configuration, security or data-collection policy, dependencies,
user-visible output, or concurrency and ordering. Three more make it heavy:

- switching on, for the first time, a control that exists but never applied
  (TLS options, a narrowed allow-list, traffic moved to another path);
- a deploy that restarts or reloads a shared single point of failure (a
  single-replica ingress, DNS, authentication, the VPN);
- an open sibling branch the change depends on or shares files with.

**Light must be earned** — additive or behaviour-equivalent, fully covered by
existing passing tests, no new dependency, and nothing on the heavy list. For
configuration, a check the project already runs against the rendered result
(lint, template render, check or dry-run mode) can stand in for the tests.
That lowers discretionary ceremony only: the hooks' light list holds only new
tests and documentation, so they still weigh a configuration path heavy and the
review gate still applies.

**Anything not clearly light is heavy.** There is no middle. Over-ceremonying a
small change costs minutes; the reverse costs a defect in the trunk.

**The claim is stated, never silent:**

> Classified light: additive, no golden touched, no CI, covered by existing
> tests, no new dependency.

For configuration, the line names the check that ran against the rendered
result instead of the tests. If the agent cannot write that line, it is heavy.
The sentence *is* the check — it forces the criteria to be enumerated rather
than felt, and leaves you something to disagree with at a glance instead of
auditing a diff.

## What heavy requires

The three newer heavy entries each carry a hold that no classification lifts:

| Heavy because | Before the deploy |
|---|---|
| Any control switched on for the first time (TLS options, a narrowed allow-list, traffic moved to another path, an access or security control) | List who and what it can lock out or break (clients, networks, automation, your own way in), check each path, and wait for your go-ahead |
| A restart or reload of a shared single point of failure | State the outage window and the recovery path, and wait for your go-ahead |
| An open sibling branch | Name every open branch on the same files or deploy unit and the merge order; after each merge, re-run the other siblings' tests on the merged base before calling them ready |

## Riders and batches

A change is classified on its own, but process is spent per deploy unit. A small
change found while doing other work may ride on an open branch, as its own
commit, only when five tests hold: found doing this work, same deploy unit, no
riskier than its host, reverts alone, finished and verified with the host's
checks. A rider takes its host's process and never lightens it. Several light
changes in one deploy unit may share one branch, one review and one pipeline
only when each passes the five tests with the branch's first change as its host,
each with its own classification line. A change you asked for separately gets
its own branch.

The five tests are the same words, character for character, as
[lastmile](https://github.com/pkloehn1/lastmile)'s ride-along test; see
[Shared wording with lastmile](#shared-wording-with-lastmile).

## The safety property

This skill is a lever for doing less, which makes it the one most likely to be
abused by the thing operating it. "It's an isolated change" is a comfortable,
defensible sentence. So the rules are written on the assumption that **the agent
cannot be trusted to grade its own homework**: default heavy, explicit
enumerated claims, and a hard floor it may never lower.

**Light means less discretionary ceremony. It never means less verification.**
Weight may modulate whether to run a multi-lens review, enter plan mode, or
gather evidence first. It may never touch your non-negotiables, the project's
own gates, running the artifact before claiming it works, or any rule you set.
A weight class is not an argument against an instruction.

## Composes with

> **ponytail** governs how much you build.
> **lastmile** governs whether you finish and verify it.
> **blastradius** governs how much process the change earns.

Where they conflict, the one demanding more care wins. Care is measured in
verification and reach checks, never in the count of branches, reviews or
pipelines: fewer branches with the same checks is not less care. blastradius
can never lighten lastmile's gate.

After lastmile changes anything from its `shell parsing` marker up to its
`the gate` marker (shell parsing, recognising creations and identity), copy
that span again into `hooks/lastmile-shell.js`, between its markers, and update
`COPIED_SHA256` and `COPIED_FROM`; the local test compares the copy with a
lastmile checkout beside this one, or at `LASTMILE_SOURCE`, and CI has no such
checkout.

## Shared wording with lastmile

The five ride-along tests sit between `<!-- shared:ride-along:start -->` and
`<!-- shared:ride-along:end -->` in `SKILL.md`, and lastmile carries the same
block. A CI step fetches lastmile's `skills/lastmile/SKILL.md` from the
lastmile branch with the same name as the branch under test, or from `main`
when lastmile has no such branch, and compares the text between the markers
byte for byte. A change to the shared text lands by giving both repositories'
branches the same name. A difference, a malformed block on either side (not
exactly one start marker before one end marker) or a failed fetch fails the
check; when lastmile's copy has no markers, the step prints a notice and
passes. The workflow also runs weekly, so a change merged in lastmile alone
shows up here.

Another CI step fails if any of the three newer heavy entries or the "What heavy
requires" heading is removed from `SKILL.md`.

## Turning it off

Type `/blastradius:off` (or `blastradius off`) for this session, or see
[Hooks and switches](#hooks-and-switches).

## License

MIT
