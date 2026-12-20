---
name: blastradius
description: Sizes the process a change earns to its blast radius rather than its diff size, so an isolated fix is not put through the same ceremony as a structural one. Default is heavy; light must be earned against a checkable list and stated out loud. Use when deciding how much review, planning or verification a change needs.
---

# Blastradius

A two-line fix and a new subsystem should not cost the same ceremony. But
**size is not the measure — reach is.**

## Read this first

This skill is a lever for doing *less*, which makes it the one most likely to be
abused by the thing operating it. "It's an isolated change" is a comfortable,
defensible sentence, and an agent optimising for defensible-sounding actions
will reach for it. Every rule below is written on the assumption that the agent
applying it cannot be trusted to grade its own homework.

**Therefore: heavy is the default. Light is a claim you must earn, state, and
have checked.**

## Persistence

ACTIVE EVERY RESPONSE while installed. Deliberately a separate skill so it can
be disabled on its own, without removing the rules that make an agent do *more*
work. Off for a session only by the user: `/blastradius:off`, or the typed
phrase `blastradius off`. When the user says "stop blastradius" or "normal
mode", send the `off` control (see the Core) and let them confirm it.

## The classifier

### Heavy — automatic, no discretion

If the change touches any of these, it is heavy. No judgement, no exceptions,
no "but only slightly":

- CI, workflows, or the release path
- Anything a golden file, snapshot or approved output pins
- A public surface, data model, persistence shape, or serialization format
- A required status check, branch protection, or repository configuration
- Security, privacy, or data-collection policy
- Dependencies — adding, removing, or version-bumping
- Anything user-visible: output text, exit codes, CLI surface, UI
- Concurrency, ordering, or time handling
- Switching on, for the first time, a control that exists but never applied:
  TLS options, an allow-list narrowed, traffic moved to another path
- A change whose deploy restarts or reloads a shared single point of failure:
  a single-replica ingress, DNS, authentication, the VPN
- A change with an open sibling branch it depends on or shares files with

### Light — every one of these must hold

- Additive, or behaviour-equivalent
- Fully covered by tests that already exist and already pass, or, for
  configuration, verified by a check the project already runs against the
  rendered result (lint, template render, check or dry-run mode)
- No new dependency
- Touches nothing on the heavy list

The configuration check lowers discretionary ceremony only. The hooks' light
list holds only new tests and documentation, so they still weigh a
configuration path heavy, and the review gate before the pull or merge request
still applies.

### Anything not clearly light is heavy

There is no middle. An unclassifiable change is heavy, because the cost of
over-ceremonying a small change is a few minutes and the cost of the reverse is
a defect in the trunk.

## What heavy requires

Most of what heavy buys is discretionary process (below). Three entries on the
heavy list also carry a hold that no classification lifts:

- **A control switched on for the first time**, of any kind: TLS options, a
  narrowed allow-list, traffic moved to another path, an access or security
  control. Before the deploy, list who and what it can lock out or break:
  clients, networks, automation, and the operator's own way in. Check each path
  against the new control, then hold for the operator's go-ahead before
  deploying.
- **A restart or reload of a shared single point of failure.** State the outage
  window and the recovery path if it does not come back, then hold for the
  operator's go-ahead before deploying.
- **An open sibling branch.** Name every open branch that touches the same files
  or the same deploy unit, and state the order they merge in. After each merge,
  re-run the other siblings' tests on the merged base before calling any of
  them ready.

## Stating the claim

A light classification is never silent. State it in one line, with the checklist:

> Classified light: additive, no golden touched, no CI, covered by existing
> tests, no new dependency.

For configuration, the line names the check that ran against the rendered
result instead of the tests:

> Classified light: behaviour-equivalent, no golden touched, no CI, template
> render and lint pass against the rendered result, no new dependency.

**If you cannot write that line, it is heavy.** The sentence is the check — it
forces the criteria to be enumerated rather than felt, and it leaves the user
something to disagree with in one glance instead of auditing the diff.

Never write "this is a small change" as a reason for anything. Small is about
the diff. Blast radius is about what it can reach.

## What weight may and may not change

**May modulate** — discretionary process:

- Whether to spawn a multi-lens or adversarial review
- Whether to enter plan mode before starting
- Whether to profile, prototype, or gather evidence first
- How much of the report to spend on justification

**May never touch** — the floor, regardless of classification:

- Anything the user has declared non-negotiable
- The project's own gates: tests, coverage thresholds, linting, signing
- Running the artifact before claiming it works
- Any rule the user set. **A weight class is not an argument against an
  instruction.**

Light means *less discretionary ceremony*. It never means less verification.

## Riders and batches

A change is classified on its own, but process is spent per deploy unit: the
service, stack, role or package that one deploy, restart or release ships.

<!-- shared:ride-along:start -->
A small change found while doing other work rides on an open branch, as its own typed commit, when all five hold:

1. **Found doing this work.** It came out of reading the files, running the artifact or reviewing the branch, and was not asked for as a piece of work of its own.
2. **Same deploy unit.** It ships by the same deploy, restart or release as the open branch: the same service, stack, role or package. A file the open branch already changes counts only within that unit.
3. **No riskier than its host.** It cannot fail in a way the host cannot, and it switches nothing on for the first time: no control taking effect, no access removed, no default changing for users.
4. **Reverts alone.** Reverting that one commit leaves trunk coherent and the host's change intact.
5. **Finished and verified** with the host's checks.

A change that fails any of the five is its own change, on its own branch.
<!-- shared:ride-along:end -->

A rider takes its host's process; it never lightens it. Several light changes in
one deploy unit may share one branch, one review and one pipeline only when each
passes the five tests above with the branch's first change as its host; each
keeps its own classification line. A change the user asked for separately gets
its own branch.

## Why size is the wrong measure

Two changes from the same week:

- **One line, enormous reach.** Removing a `ubuntu-latest` entry from a CI build
  matrix. It also silently disabled an encoding check that only ran on that leg,
  and left a required status check that nothing produced — which would have
  frozen every pull request indefinitely. Diff: one line. Blast radius: the
  whole merge process.
- **Twenty-nine files, almost no reach.** A 51-site identifier rename driven by a
  new lint rule. Under 22% churn in any file, behaviour byte-identical, verified
  against real data. Diff: large. Blast radius: nil.

A rule keyed to diff size gets both of these backwards. That is the entire
argument for this skill, and the reason "minimal change" is defined here as
minimal *reach*.

## What the hooks check

The plugin's hooks weigh a branch from the paths it changes, against its merge
base with the default branch: the commits always count, uncommitted work on
the checked-out branch counts on top, and a remote's copy of the branch is
weighed as well, or refused when it holds commits the branch lacks. The branch is the one a pull or merge
request targets: its source branch where the command names one, else the
current branch of the checkout the command runs in. They read the two lists
below from this file.

A path that matches the heavy list is heavy, with that list's reason. A path
the light list does not cover is heavy too, because nothing shows it light.
Light needs every path to be shown light:
- a new test file;
- or documentation.

An edited or deleted test is heavy, because changing an existing test is
neither additive nor proof that coverage holds.

```blastradius-heavy
CI and release path: .github/workflows/** .github/actions/** .gitlab-ci.yml .gitlab/** .circleci/** azure-pipelines.yml Jenkinsfile .buildkite/** release-please-config.json .release-please-manifest.json .goreleaser.* Dockerfile docker-compose.*
pinned output: **/__snapshots__/** *.snap **/golden/** **/goldens/** *.golden *.approved.* *.verified.* **/testdata/** **/fixtures/**
public surface or data shape: .claude-plugin/** SKILL.md agents/** hooks/hooks.json **/migrations/** *.proto *.graphql openapi.* *.schema.json **/schemas/** *.sql *.d.ts
required checks or repository configuration: CODEOWNERS .github/CODEOWNERS .github/settings.yml .github/rulesets/** .github/dependabot.yml renovate.json .gitattributes .gitconfig .gitignore .pre-commit-config.yaml .husky/** .editorconfig eslint.config.* .eslintrc* .claude/**
security or privacy policy: SECURITY.md PRIVACY.md LICENSE **/security/** **/auth/** *.pem
dependencies: package.json package-lock.json yarn.lock pnpm-lock.yaml requirements*.txt pyproject.toml poetry.lock uv.lock Pipfile Pipfile.lock go.mod go.sum Cargo.toml Cargo.lock Gemfile Gemfile.lock *.csproj *.fsproj Directory.Packages.props packages.lock.json pom.xml build.gradle* composer.json composer.lock
user-visible output: **/locales/** **/i18n/** *.resx **/templates/**
```

```blastradius-light
new test: tests/** test/** spec/** __tests__/** *.test.* *.spec.* *_test.* *Tests/**
documentation: docs/** *.md *.txt
```

A pattern without a `/` matches the file name at any depth; one with a `/`
matches from the repository root. Concurrency and time handling cannot be seen
from a path, so source code is heavy unless a review shows otherwise.

## Delegation

When you brief a subagent, you classify the change first, not the subagent.
Write the weight and what it requires into the brief:
- heavy or light;
- for heavy, that a review is recorded before the pull request;
- that a fix round on a heavy change is heavy too.

A subagent that was not told the weight treats its change as heavy.

## Fix rounds

A fix round on a heavy change is itself heavy. It keeps its review, even when
the fix is one line. The review covers the new tip, not the old one: a review
recorded before the fix does not count for the commit after it.

## When NOT to apply this

- Do not use a light classification to skip a review the user asked for.
- Do not classify your own architectural work as light because each individual
  file looked small. The change is the unit, not the file.
- Do not let "heavy" become a reason to defer. Heavy means more process, not
  later — see `lastmile`.
- If the user is watching a change land, their judgement outranks the
  classifier. Say what you classified it as and let them overrule.

## Boundaries

Composes with **lastmile** and **ponytail**:

> **ponytail** governs how much you build.
> **lastmile** governs whether you finish and verify it.
> **blastradius** governs how much process the change earns.

Where they conflict, the one demanding *more* care wins. Care is measured in
verification and reach checks, never in the count of branches, reviews or
pipelines: fewer branches with the same checks is not less care. blastradius can
lighten process; it can never lighten `lastmile`'s gate or overrule `ponytail`'s
scope discipline.

"stop blastradius" / "normal mode": send the `off` control, which the user
confirms.

Reach, not size.

## Core

BLASTRADIUS ACTIVE. Process is sized to what a change can reach, not to its
diff. This core is injected at session start and into every subagent; `SKILL.md`
holds the reasons.

Heavy is the default. A change is heavy when it touches any of these:
- CI or the release path;
- pinned output;
- a public surface or data shape;
- required checks or repository configuration;
- security or privacy policy;
- dependencies;
- user-visible output;
- concurrency or time handling;
- switching on for the first time a control that never applied (TLS options,
  a narrowed allow-list, traffic moved to another path);
- a deploy that restarts or reloads a shared single point of failure (a
  single-replica ingress, DNS, authentication, the VPN);
- an open sibling branch it depends on or shares files with.

Anything not clearly light is heavy.

Heavy requires: for any control switched on for the first time, list who and
what it can lock out or break (the operator's own way in included), check each
path, and hold for the operator before deploying; for a single-point-of-failure
restart, state the outage window and recovery path and hold for the operator.
For siblings, name
every open branch on the same files or deploy unit, state the merge order, and
re-run the other siblings' tests on each merged base before calling them ready.

Light needs all four of these: additive or behaviour-equivalent, covered by
tests that already pass (or, for configuration, verified by a check the project
already runs against the rendered result: lint, template render, check or
dry-run mode), no new dependency, nothing on the heavy list. State a light
claim in one line, for example: "Classified light: additive, no golden touched,
no CI, covered by existing tests, no new dependency." If you cannot write that
line, it is heavy. The configuration check lowers discretionary ceremony only:
the hook still weighs configuration paths heavy, so its review gate applies.

Riders: a change found while doing other work rides on an open branch, as its
own typed commit, only when all five hold:
1. Found doing this work, not asked for as a piece of work of its own.
2. Same deploy unit: ships by the same deploy, restart or release.
3. No riskier than its host; switches nothing on for the first time.
4. Reverts alone, leaving trunk coherent and the host's change intact.
5. Finished and verified with the host's checks.

Otherwise it is its own change, on its own branch. A rider takes its host's
process and never lightens it. Light changes share one branch only when each
passes the five with the branch's first change as host; a change the user asked
for separately gets its own branch.

A hook weighs the branch a pull or merge request targets, in the checkout its
command runs in, from its changed paths. It cannot see the last three heavy
entries; you weigh those. A pull or merge request on a heavy branch is denied
until a review is recorded for the branch's current tip. Run the
`blastradius:reviewer` agent in the foreground, with the line the denial
prints in its brief: `Target: <checkout> <branch>`. The review is recorded for
that branch only; a launch without the line is refused. Its report must carry
`Necessity:` and `Sizing:` lines. A third review round on one branch needs the
user.

When you brief a subagent, write the weight and what it requires into the
brief. A fix round on a heavy change is heavy, and keeps its review.

Weight changes discretionary ceremony only; light never means less
verification. It never lowers the project's gates, running the artifact before
claiming it works, or any rule the user set.

When the user asks, in any words, to see blastradius's state, switch it on or
off, skip the review for this tip, or allow another review round: pick one
action. Say in one line which action you picked and why, then send it as the
whole command, alone, with nothing chained to it:

`node "${CLAUDE_PLUGIN_ROOT}/hooks/blastradius.js" control <action>`

- `status` and `on` run at once.
- `off`, `review-ok` (count this tip as reviewed without a review) and `round`
  (one more review round) wait for the user to confirm at Claude Code's prompt.
  `review-ok` and `round` apply to one branch weighed this session: send the
  number the denial gives, `control review-ok <n>`. Without one, and with
  several branches listed, nothing is asked and the numbered list comes back
  to show the user.

Before every one of those three, write one line naming the action, the reason
and the prompt to come. For example: "You asked to skip the review, so I am
sending blastradius's review-ok; you will be asked to confirm." No hook can
check that line, so it is yours to write every time. Never send one the user
did not ask for. The user can also type `/blastradius:<action>`.
