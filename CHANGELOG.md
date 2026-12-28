# Changelog

All notable changes to this project are documented in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.1] - 2026-12-28

### Added

- **Mise is the DevEx/AgentEx entrypoint**: `mise.toml` installs every repo
  tool pinned to an exact version (`node`, `gh`, `pi`,
  `github:getplumber/plumber`), and every repo operation lives in a task
  file under `.mise/tasks/` with a [usage](https://usage.jdx.dev) spec:
  `setup`, `test`, `plumber`, `ci`, `try`, `branch`, `pr:open`, `pr:merge`,
  `pin`.

### Changed

- **Pins bumped to latest**: `pi` 1.12.0, `github:getplumber/plumber`
  0.7.40, `gh` 2.108.0, `node` 24.24.0; workflow actions bumped to
  `actions/checkout` v7.0.1 and `actions/setup-node` v7.2.0 (SHAs resolved
  with `mise run pin`, decision 18).

## [Unreleased]

## [0.1.0] - 2026-12-10

First release: the Strata provider for the Pi coding agent.

### Added

- **Provider `strata`**: live model discovery from a local Strata server
  ([Niko1221/strata](https://github.com/Niko1221/strata)) via `GET /v1/models`
  — startup discovery (best effort, bounded 3 s timeout) plus `refreshModels`
  on every pi model refresh, like the built-in llama.cpp provider.
- **Model mapping** (`toPiModel`): context window and output cap read across
  the payload names Strata uses, input modalities including vision,
  `reasoning: true` for every chat model; the image *generation* model is
  dropped; Strata aliases are kept under their own id.
- **Connection resolution**: `baseUrl` from `models.json` → `$STRATA_BASE_URL`
  → `http://127.0.0.1:8080/v1`; API key from `models.json` → `auth.json` →
  `$STRATA_API_KEY` → the `strata-local` placeholder. Values accept literals,
  `$VAR`/`${NAME}` templates and `!command` (secrets managers supported);
  a resolved key lives only in memory.
- **`/strata-status`** command: shows the loaded model, read only.
- **CI**: `npm test` on Node 22.x/24.x (required status check) and the
  [Plumber](https://getplumber.io) CI/CD security analysis, every `uses:`
  pinned by commit SHA.

[Unreleased]: https://github.com/hgomez/pi-strata-engine/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/hgomez/pi-strata-engine/releases/tag/v0.1.0
