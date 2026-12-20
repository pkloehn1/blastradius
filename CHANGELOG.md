# Changelog

All notable changes to this plugin are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project
adheres to [Semantic Versioning](https://semver.org).

## [0.2.1](https://github.com/pkloehn1/blastradius/compare/v0.2.0...v0.2.1) (2026-12-20)


### Bug Fixes

* **hooks:** weigh a remote copy from its own merge base and take lastmile's parser ([1d8b2b6](https://github.com/pkloehn1/blastradius/commit/1d8b2b646a1d121a6db960dc35b48ea8b30c5d89))
* **hooks:** weigh and approve the branch a request targets, not the session's ([070fc5f](https://github.com/pkloehn1/blastradius/commit/070fc5fcdf9c989e7a1f5cff7dd83637ad07a5b7))
* **hooks:** weigh and approve the branch a request targets, not the session's ([4443007](https://github.com/pkloehn1/blastradius/commit/4443007a9fcf0a8f43110091cdb244414187070a))
* **hooks:** weigh every remote's copy of a branch and read stored state strictly ([c332c27](https://github.com/pkloehn1/blastradius/commit/c332c27ebabc7ca06123c6e874e84b0bdd7d6b62))
* **hooks:** weigh what a request publishes and count only a review the gate saw start ([d8d5f4b](https://github.com/pkloehn1/blastradius/commit/d8d5f4bdb35a7e8911dd44a711907989b34b6103))

## [0.2.0](https://github.com/pkloehn1/blastradius/compare/v0.1.0...v0.2.0) (2026-12-05)


### Features

* **hooks:** weigh a branch from its paths, and hold heavy ones to a review ([c4d3eb8](https://github.com/pkloehn1/blastradius/commit/c4d3eb8ae9653dfdfb755a5214c9cebf7e0d846c)), closes [#9](https://github.com/pkloehn1/blastradius/issues/9)
* **skill:** carry heavy holds, config light and riders into the core ([f0060f5](https://github.com/pkloehn1/blastradius/commit/f0060f5df43f9be35eb90a4f42cc35dfdf8b296e))
* **skill:** hold first-time controls, shared restarts and siblings ([ee00c83](https://github.com/pkloehn1/blastradius/commit/ee00c8313b96517ee99c65f3bc34fa22afbd70cf))


### Bug Fixes

* **hooks:** close the reviewer's write paths through sort, uniq, git grep and wrappers ([d70db5a](https://github.com/pkloehn1/blastradius/commit/d70db5a4c44d84b21e4abec429276ac11f16f066)), closes [#9](https://github.com/pkloehn1/blastradius/issues/9)
* **hooks:** read SKILL.md with CRLF line ends, and check out LF everywhere ([b6b993f](https://github.com/pkloehn1/blastradius/commit/b6b993f0adc1cc3f4d6370eb42adcedb5f17e144))
* **skill:** hold every first-time control and carry the five tests in the core ([d5c74b3](https://github.com/pkloehn1/blastradius/commit/d5c74b3f1f50da6f67e8ff01f8cc61844a5c1ca1))

## [0.1.0] - 2026-10-10

### Added

- `blastradius` skill (open Agent Skills format): sizes the process a change
  earns to what the change can reach rather than to its diff. Heavy is the
  default and automatic on contact with CI or releases, anything a golden pins,
  a public surface or data model, required checks or repository configuration,
  security and collection policy, dependencies, user-visible output, or
  concurrency and ordering; light is a claim the agent must enumerate and state.
  Weight modulates discretionary ceremony only — never verification, the
  project's own gates, or any rule the operator set. Composes with `lastmile`
  (whether you finish) and `ponytail` (how much you build).
- Packaging as a single-plugin marketplace, so the skill installs and updates
  through `claude plugin` instead of a copied directory.
- CI inherited from the `techdocs-authoring` template: manifest-driven SemVer
  release via release-please, structural validation of plugin and skill
  frontmatter, and CodeQL scanning of GitHub Actions workflows.
