# AGENTS.md — pi-strata-engine

[Pi](https://pi.dev) extension for the **Strata** provider: live model
discovery from a Strata server ([Niko1221/strata](https://github.com/Niko1221/strata)),
with no fork on the server side. Design decisions are recorded in
[`docs/DECISIONS.md`](docs/DECISIONS.md) — read that file before changing
behavior.

## Quick start

**Mise is the entrypoint of DevEx and AgentEx**: every tool this repo uses is
installed by [`mise.toml`](mise.toml), pinned to an exact version, and every
operation lives in a task file under [`.mise/tasks/`](.mise/tasks), described
with a [usage](https://usage.jdx.dev) spec. `mise tasks` lists them; each one
prints its own help with `mise run <task> --help`.

```bash
mise setup                        # trust the project + install the pinned tools (once)
mise test                         # node --import ./test-support/pi-stub.mjs --test
mise try                          # launch pi with the extension, without installing
mise run plumber                  # the CI/CD security analysis, at 100/100
mise ci                           # everything CI runs, locally
```

There is no build and no lint: the project is plain JavaScript ESM, tested
with Node's built-in runner (`node:test` + `node:assert/strict`).

CI has two workflows (see docs/DECISIONS.md, decisions 16 and 17):

- `.github/workflows/ci.yml` runs `npm test` on Node 22.x and 24.x for every
  PR and on `main`; the test job is a required status check. Node 22.x is the
  floor: the test stub uses `registerHooks` from `node:module`
  (Node >= 22.15).
- `.github/workflows/plumber.yml` runs the [Plumber](https://getplumber.io)
  CI/CD security analysis (the action, pinned by commit SHA) on every PR and
  on `main`: branch protection, action pinning, permissions blocks, SARIF in
  Code Scanning. Keep it at 100/100 — run it locally before pushing a
  workflow change: `mise run plumber` (mise installs the pinned
  [Plumber](https://github.com/getplumber/plumber/releases) binary).

## Layout

| File | Role |
| --- | --- |
| `strata.js` | Extension entry point: config (`getStrataConfig`), URL normalization, `/v1/models` → pi models mapping (`toPiModel`), discovery (`discoverModels`), provider registration + `refreshModels`, the `/strata-status` command |
| `credentials.js` | Key resolution: `!command`, `$VAR`/`${NAME}`, literals; reading the stored `api_key` from `auth.json` via pi's `readStoredCredential` |
| `test/strata.test.js` | Test suite (Node runner). Every file under `test/` is treated as a test — keep helpers out of it |
| `test-support/pi-stub.mjs` | Doubles the peer dependency `@earendil-works/pi-coding-agent` via a resolver hook (`registerHooks`): `getAgentDir`, `readStoredCredential`, `getShellConfig`. Deliberately outside `test/` |
| `package.json` | `pi.extensions` field = `["./strata.js"]`; published `files`: `strata.js`, `credentials.js`, `README.md` |
| `mise.toml` | The DevEx/AgentEx entrypoint: every repo tool (`node`, `gh`, `pi`, `github:getplumber/plumber`), pinned to an exact version |
| `.mise/tasks/` | Mise task files — every repo operation: `setup`, `test`, `plumber`, `ci`, `try`, `branch`, `pr:open`, `pr:merge`, `pin`. Each carries `#MISE`/`#USAGE` headers ([usage spec](https://usage.jdx.dev)) |

The peer dependency `@earendil-works/pi-coding-agent` is **not installed** in
this repo (pi provides it at runtime) — that is the test stub's job. Do not
add it as a dependency.

## Contracts not to break

1. **Never write to pi's config.** `models.json` and `auth.json` are read,
   never rewritten. A resolved key lives only in memory.
2. **An unreachable server is a normal case, not an error.** Startup
   discovery is best effort (bounded 3 s timeout); `refreshModels` returns
   `[]` and does a `console.warn`. A local engine not started yet must never
   make the extension fail.
3. **Cancellation propagates, it is not swallowed.** In `refreshModels`, an
   `AbortError`/`signal.aborted` is rethrown as is (pi cancels a superseded
   refresh when a newer one starts) — it is not a discovery failure to warn
   about.
4. **Malformed config = loud error; missing file = defaults.**
   `readModelsJson` throws on invalid JSON or a non-object `providers.strata`;
   a missing file falls back to defaults. Do not make the extension
   "tolerant" of broken configs.
5. **Only standard OpenAI-compatible fields are sent or expected.** Nothing
   is required on the Strata side beyond a standard server; do not add calls
   to undocumented private routes (the control routes `/load`, `/unload`,
   `/v1/load` are protected and deliberately unused — see
   docs/DECISIONS.md, decision 9).
6. **Only a chat model is registered.** Strata's image *generation* model is
   dropped in `toPiModel` (output modalities without `text`).
7. **Compat flags are frozen**: `supportsDeveloperRole: false`,
   `supportsReasoningEffort: false` — the values tested by `strata connect
   pi`. Changing them without re-verifying on the Strata side will break
   reasoning.

## Conventions

- **Mise is the entrypoint of DevEx and AgentEx.** Every tool the repo uses
  is installed by `mise.toml`, pinned to an **exact** version; every
  operation a human or an agent may run in the repo exists as a task file in
  `.mise/tasks/`, described with a `usage` spec (`mise run <task> --help`).
  A new operation without a task file does not land; bumping a pin is a
  deliberate, tested change. The GitHub workflows are the *contract* those
  operations keep green, not operations themselves — they stay as they are.
- **Every `uses:` in `.github/workflows/` is pinned by 40-character commit
  SHA**, with the release tag in a trailing comment (`# v5`). Plumber exempts
  first-party `actions/*` by default, but this repo pins everything anyway
  (docs/DECISIONS.md, decision 18). Bumping an action means resolving the new
  tag to its commit SHA — `mise run pin <owner/repo> <tag>` — in the same
  change.
- **ESM only**, no TypeScript, no transpilation.
- **Comments in English** in the code; **README and docs in English** too.
- The named exports of `strata.js` (`normalizeBaseUrl`, `toPiModel`,
  `discoverModels`, `getStrataConfig`) are the tested surface: keep their
  signatures or update the tests in the same change.
- Tests stay isolated: `PI_CODING_AGENT_DIR` points at a temporary directory
  at the top of `test/strata.test.js`; `fetch` is doubled per test by a local
  helper (`withFetch`); `clearConfigValueCache()` runs between tests. Never
  touch the real `~/.pi/agent` from tests.
- Every new config-resolution or mapping behavior deserves a test in
  `test/strata.test.js`; test payload shapes follow Strata's
  `terminal/serve/server.py` (see the `strataModelsPayload` fixture).

## Workflow: every change lands through a PR

`main` is a **protected branch** (PR required, admins included; no force
push, no deletion — see docs/DECISIONS.md, decision 15). Never commit
straight to `main`:

1. Branch from `main`: `mise run branch <type> <short-description>`
   (`fix/...`, `feat/...`, `docs/...`, `test/...`; the task switches to an
   up-to-date `main` first).
2. Make the change, then `mise test` — it must stay green before committing
   (CI re-runs it on the PR; do not merge with a red check). A workflow
   change must also keep `mise run plumber` at 100/100 locally.
3. Commit on the branch with a clear message; one branch per change.
4. Open a PR: `mise run pr:open "<title>" --body "<description>"` (pushes
   the branch, targets `main`; reference the relevant decision in
   docs/DECISIONS.md when behavior changes).
5. Merge with `mise run pr:merge`; the PR description explains the change,
   the tests lock the behavior in.

A direct `git push origin main` is rejected by GitHub — that is the point.

## Commands exposed in pi

- `/strata-status` — shows the loaded model (or the error when the server is
  unreachable). Read only: the extension never loads or unloads a model on
  the server (see docs/DECISIONS.md, decision 9).