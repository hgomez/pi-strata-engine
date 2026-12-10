# DECISIONS.md — pi-strata-engine

Log of design decisions, in a lightweight ADR format (context → decision →
consequences). Numbered: future discussions can reference "decision N".

---

## 1. Adapt to upstream Strata, no fork

**Context.** Strata ([Niko1221/strata](https://github.com/Niko1221/strata))
is a local inference server that speaks OpenAI Chat Completions on
`<baseUrl>/v1`. One could be tempted to patch it to expose richer metadata or
control routes that would be convenient for this extension.

**Decision.** The extension requires **nothing on the server side beyond
standard Strata**: only fields the standard server understands are sent, and
discovery uses just `GET <baseUrl>/v1/models`.

**Consequences.** No fork to maintain, no Strata update can break the
extension. In exchange, anything the standard server does not do (changing the
model remotely, control routes) is out of scope — see decision 9.

## 2. Live catalog via dynamic discovery, not a static list

**Context.** Strata loads **one model at a time**: only the loaded model shows
up in `/v1/models`. A static list in the extension would be wrong on every
load/unload.

**Decision.** Mirror pi's built-in llama.cpp provider: discovery at startup,
then **`refreshModels`** asks for the list again on every model refresh by pi.
The catalog tracks the server's real state.

**Consequences.** Pi's model picker never shows an unloaded model; when Strata
loads another one, pi sees it at the next refresh. Startup discovery is
best effort with a bounded timeout (`STARTUP_TIMEOUT_MS = 3 s`) because it
runs while pi is still starting up.

## 3. Fail silently when the server is off

**Context.** A local engine not started yet is a **normal** case, not a
configuration error: pi often starts before Strata.

**Decision.** Discovery failure at startup → `console.warn` and the extension
registers with no models. Failure inside `refreshModels` → empty list +
`console.warn`, never an exception (except cancellation, see decision 4).

**Consequences.** The extension never makes pi's startup fail. The recoverer
can wait for the server to come back: `refreshModels` retries on its own.
`/strata-status` remains the only place that surfaces the error to the user,
for diagnosis.

## 4. Refresh cancellation propagates, it is not treated as failure

**Context.** Pi cancels a `refreshModels` superseded by a newer refresh
(AbortController). Treating that `AbortError` as a discovery failure would
produce spurious `console.warn` messages.

**Decision.** In `refreshModels`, if `signal.aborted` or the error is an
`AbortError`, the error is **rethrown** as is.

**Consequences.** The "refreshModels propagates cancellation instead of
warning" test locks this behavior in. Do not "improve" it by swallowing the
error.

## 5. `openai-completions` API with frozen compat flags

**Context.** `strata connect pi` registers the provider with compatibilities
tested against Strata.

**Decision.** `api: "openai-completions"` and
`compat: { supportsDeveloperRole: false, supportsReasoningEffort: false }`,
exactly as the tested `strata connect pi` output. Strata has no `developer`
role, and its reasoning levels (none/low/medium/high) do not fit pi's effort
scale.

**Consequences.** Strata's reasoning (always on for its chat models, see
decision 7) flows through pi's standard reasoning channel without effort
mapping. Changing these flags requires re-verifying on the Strata side.

## 6. `strata-local` placeholder for servers without authentication

**Context.** A local Strata without an `api_key` accepts any bearer token.
Requiring a key for that case would make configuration needlessly painful.

**Decision.** Without a configured key, discovery and requests use the
placeholder `strata-local`. A missing key is **never** an error
(`credentials.js` documents this explicitly).

**Consequences.** Zero configuration for the nominal local case. For a
protected remote server, the key must be configured (decision 8) — otherwise
discovery fails silently (decision 3), which can be confusing;
`/strata-status` then shows the real HTTP error.

## 7. Every Strata chat model is declared `reasoning: true`

**Context.** Every Strata chat model "thinks" before answering (streamed as
reasoning content).

**Decision.** `toPiModel` sets `reasoning: true` on every registered model.

**Consequences.** Pi's reasoning folding/display works with no configuration.
If Strata introduces chat models without reasoning, this mapping will have to
read a modality/flag instead of hardcoding the constant.

## 8. Connection resolution: `models.json` → `auth.json` → environment variables → defaults

**Context.** Pi already stores provider config in
`~/.pi/agent/models.json` and credentials in `auth.json`; the user can also
pass them through the environment.

**Decision.** Resolution order (same for `baseUrl` and the key):

| Setting | 1 | 2 | 3 | Default |
| --- | --- | --- | --- | --- |
| `baseUrl` | `providers.strata.baseUrl` | `$STRATA_BASE_URL` | — | `http://127.0.0.1:8080/v1` |
| key | `providers.strata.apiKey` | `api_key` in `auth.json` | `$STRATA_API_KEY` | placeholder (decision 6) |

Values accept pi's config-value semantics: literal, `$VAR`/`${NAME}` (with
`$$`/`$!` escapes), or `!command` (trimmed stdout, cached per process, 10 s
timeout, pi's configured shell on Windows).

**Consequences.** The key can stay in a secrets manager (`!secret-tool …`)
without being copied in clear text: **a resolved key never rewrites
`models.json`** and lives only in memory. Because discovery bypasses pi's
request pipeline, the extension resolves these values itself
(`credentials.js`), mirroring pi's own reader (`readStoredCredential`,
`getShellConfig`).

## 9. Read only on the server side: no model load/unload

**Context.** Recurring question: can the Strata model be changed from pi?
Strata does expose control routes (`POST /load`, `/unload`, `/v1/load`,
`/v1/unload`) in `terminal/serve/server.py`, but:

- they require `Content-Type: application/json` and refuse a foreign origin
  (protected against third-party web pages);
- `/v1/load` rejects any model different from the configured one
  (`model not found`): **the model is fixed at launch by the server's
  config**;
- changing the model means reconfiguring and relaunching Strata, not an HTTP
  call.

**Decision.** The extension stays **read only**: discovery (`/v1/models`),
chat, and `/strata-status`. No `/strata-load` command.

**Consequences.** Changing the model happens on the Strata side (CLI, desktop
app, or restart with another config); pi follows automatically via
`refreshModels` (decision 2). Adding a write command on protected control
routes would go against Strata's design and against decision 1 (nothing
private on the server side).

## 10. The image generation model is dropped

**Context.** Strata's `/v1/models` list can include its image *generation*
model (`output_modalities: ["image"]` without `text`).

**Decision.** `toPiModel` returns `undefined` for any entry whose output
modalities exclude `text`: **only a chat model is registered**.

**Consequences.** No risk of selecting the image model as a chat model. The
test fixture (`strata-flux`) locks this case in.

## 11. Strata aliases are kept under their own id

**Context.** The Strata config allows `aliases` (entries with `alias_of` in
`/v1/models`) pointing at the loaded model.

**Decision.** Every entry is mapped under its own id; duplicate ids are
deduplicated (first entry wins).

**Consequences.** A Strata alias stays usable in pi just like in the Strata
UI; the server's list order is respected.

## 12. Context window and output cap read across several names, with defaults

**Context.** Strata reports the context limit under several names depending on
version/backend (`context_length`, `max_model_len`, `limit.context`,
`meta.n_ctx`) and the output cap under `limit.output` or
`meta.llamaswap.max_output_tokens`.

**Decision.** `toPiModel` tries each name in that order and falls back to
32768 (context) / 4096 (output) when nothing is declared.

**Consequences.** The extension survives payload shape variations; the
defaults are conservative. A "bare" entry (`{ id: "bare" }`) is a test case.

## 13. `baseUrl` accepts both the root and the OpenAI-style base

**Context.** `strata connect pi` prints a `…/v1` base, but users often know
the root `http://127.0.0.1:8080`.

**Decision.** `normalizeBaseUrl` adds `/v1` when missing, strips trailing
slashes, and never doubles `/v1`.

**Consequences.** Both spellings work; no other transformation (no path
resolution, no host check — a remote server works as long as its `baseUrl` is
reachable and authenticated).


## 14. Tests without network or pi package: stub via resolver hook

**Context.** The peer dependency `@earendil-works/pi-coding-agent` is not
installed in this repo (pi provides it at runtime), and no test may touch the
real `~/.pi/agent` or the network.

**Decision.** `test-support/pi-stub.mjs` registers a resolver hook
(`registerHooks`) that answers the package's specifier with itself,
mirroring `getAgentDir`, `readStoredCredential` and `getShellConfig`. The
suite points `PI_CODING_AGENT_DIR` at a temporary directory and doubles
`fetch` per test.

**Consequences.** `npm test` works without an installation. Accepted
limitation: the tests exercise the extension's **handling** of a credential,
not pi's own file parsing (covered by pi's tests); the real reader is
exercised end to end by running the extension under pi. The stub must stay
outside `test/` (every file under `test/` is a test file for the Node
runner).

## 15. `main` is protected: every change lands through a PR

**Context.** The repository had no branch protection; the scanner
(getplumber) flagged `ISSUE-501: Branch main is not protected`. With a
single maintainer, a protection rule that demands an approving review would
block every merge (GitHub does not let you approve your own PR).

**Decision.** `main` is protected via the GitHub API: pull requests are
required to land, **including for the admin** (`enforce_admins: true`), with
`required_approving_review_count: 0`; force pushes and branch deletion are
refused. Every change goes through a branch and a PR (`gh pr create` /
`gh pr merge`), with `npm test` green before committing.

**Consequences.** A direct `git push origin main` is rejected by GitHub —
the workflow documented in AGENTS.md ("Workflow: every change lands through a
PR") is enforced by the platform, not just by convention. Solo merges stay
possible (0 required approvals). The protection is repository configuration,
not code: nothing in `strata.js` or `credentials.js` depends on it.

## 16. CI runs the test suite on Node 22.x and 24.x

**Context.** With `main` protected (decision 15) every change lands through a
PR, but nothing ran the suite automatically: "npm test stays green" relied on
each contributor remembering to run it.

**Decision.** `.github/workflows/ci.yml` runs `npm test` on a `22.x`/`24.x`
matrix for every pull request and on pushes to `main`. There is deliberately
**no install step**: the peer dependency `@earendil-works/pi-coding-agent` is
provided by pi at runtime and doubled by the test stub, so CI runs the exact
same zero-dependency command as locally. Node 22.x is the floor because
`test-support/pi-stub.mjs` uses `registerHooks` from `node:module`
(Node >= 22.15 / 23.5). The test job is a required status check on `main`.

**Consequences.** A PR cannot be merged with a red check. Do not add a build
or lint step "because CI exists" — the project has none by design (AGENTS.md,
"Quick start"). Bumping the Node floor requires a matching change in the
matrix and in the stub's documented requirement.

## 17. Plumber CI/CD security analysis runs in CI

**Context.** The repository's security posture (branch protection, action
pinning, permissions blocks) was checked by hand — and the first manual run
of the Plumber CLI flagged two issues in `ci.yml` itself (ISSUE-307:
checkout persisted credentials; ISSUE-801: no `permissions:` block). Nothing
would have caught a regression.

**Decision.** `.github/workflows/plumber.yml` runs the Plumber GitHub Action
(`getplumber/plumber`, **pinned by commit SHA** — v0.7.32 — per the action's
own recommendation and Plumber's ISSUE-701 control) on every PR and on
pushes to `main`, with `contents: read` + `security-events: write` (SARIF
into Code Scanning) and `score-push: false`. `ci.yml` was fixed in the same
change so the repo starts at 100/100. No `min-score` gate is set: the
default 100-point gate already fails on any finding, which is the intent —
a workflow change that regresses the score fails the PR.

**Consequences.** Workflow changes must keep `plumber analyze` at 100/100
locally before pushing (AGENTS.md). The action is pinned by SHA, not tag;
bumping it means resolving the new release tag to its commit SHA and
updating the comment. The plumber job is **not** a required status check
(only the test matrix is, decision 16) — but since the default gate fails on
any finding, a red plumber run still blocks a healthy merge in practice.

## 18. Every workflow `uses:` is pinned by commit SHA, first-party included

**Context.** Plumber's `actionsMustBePinnedByCommitSha` control exempts
first-party `actions/*` and `github/*` by default, so `actions/checkout@v5`
and `actions/setup-node@v5` passed the scan while still being floating tags —
a mutable ref that could be moved upstream. The maintainer asked for all
`uses:` to be pinned, not just the third-party ones.

**Decision.** Every `uses:` in `.github/workflows/` references a 40-character
commit SHA with the release tag in a trailing comment (`# v5`). Current pins:
`actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09` (v5),
`actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444` (v5),
`getplumber/plumber@45d0888f0d89a86373de6bbf4958aa7010b7e8ca` (v0.7.32).

**Consequences.** No workflow reference can move under us. Bumping an action
is a deliberate change: resolve the new tag to its commit SHA
(`gh api repos/<owner>/<repo>/commits/<tag> --jq .sha`), update the pin and
the comment in the same PR. `plumber analyze` stays at 100/100 — SHA pinning
also feeds its ISSUE-707/708 checks (the SHA must exist upstream and match
the comment).

## 19. `.plumber.yaml` scopes `branchMustBeProtected` to `main`

**Context.** Plumber's baseline `branchMustBeProtected` expects `main`,
`master`, `release/*`, `production` and `dev` to be protected. The
`release/v0.1.0` work branch matched `release/*` and failed the CI gate
(ISSUE-501) even though the repository deliberately protects `main` only
(decision 15).

**Decision.** A `.plumber.yaml` overlay (extends `plumber:default`, per the
CLI's recommended overlay mode) narrows `branchMustBeProtected.namePatterns`
to `main`. Every other control keeps its baseline default.

**Consequences.** Work branches named `release/...` (or any other name) no
longer need protection; `main` still does. If the repository ever protects
more branches, widen `namePatterns` in the same change. The overlay must stay
minimal — an overlay that re-lists unchanged baseline settings defeats the
point of the overlay mode.
