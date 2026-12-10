# pi-strata-engine

[Pi](https://pi.dev) extension for the **Strata** provider: dynamic model
discovery from a local Strata server. The same idea as
[pi-requesty](https://github.com/requestyai/pi-requesty), adapted to a local
server ([Niko1221/strata](https://github.com/Niko1221/strata)): the catalog
lives, only the loaded model is listed, and pi rediscovers it on every model
refresh (`refreshModels`), like the built-in llama.cpp provider.

Designed for the **upstream Strata engine**
([Niko1221/strata](https://github.com/Niko1221/strata)), no fork: only fields
the standard server understands are sent, and nothing is required on the
server side beyond Strata itself.

## Installation (from the GitHub repository)

```bash
pi install git:github.com/hgomez/pi-strata-engine
```

For a local install:

```bash
pi install ./pi-strata-engine
```

To try it without installing:

```bash
pi -e ./pi-strata-engine
```

## How it works

At startup, the extension contacts `GET <baseUrl>/models` with the resolved
key as bearer token, maps each OpenAI-compatible entry onto a pi model
definition (context window, output cap, input modalities including vision,
reasoning enabled) and registers the `strata` provider with the
`openai-completions` API and the compatibilities tested by `strata connect pi`
(`supportsDeveloperRole: false`, `supportsReasoningEffort: false`).

Aliases defined in the Strata config (`aliases`) are listed under their own
id and stay usable. The server's image *generation* model is ignored: only a
chat model is registered.

Then, while pi runs, `refreshModels` asks for the list again: when Strata
loads a different model (or goes idle), the catalog follows. If the server is
off, discovery fails silently (a `console.warn`) and the list becomes empty —
a local engine not started yet is a normal case.

## Configuration

The connection is resolved in this order:

| Setting | 1 | 2 | 3 | Default |
| --- | --- | --- | --- | --- |
| `baseUrl` | `providers.strata.baseUrl` in `~/.pi/agent/models.json` | `$STRATA_BASE_URL` | — | `http://127.0.0.1:8080/v1` |
| API key | `providers.strata.apiKey` in `models.json` | `api_key` stored in `auth.json` | `$STRATA_API_KEY` | `strata-local` placeholder (server without authentication) |

`baseUrl` accepts both the server root (`http://127.0.0.1:8080`) and the
OpenAI-style base printed by `strata connect pi`
(`http://127.0.0.1:8080/v1`); `/v1` is added when missing.

Values in `models.json` and `auth.json` accept a literal, a `$VARIABLE`
reference, or a `!command` that prints the key — so the key can stay in your
secrets manager:

```json
{
  "strata": { "type": "api_key", "key": "!secret-tool lookup strata api-key" }
}
```

The key is never written back to `models.json`.

### Example with a configured port or key

```json
{
  "providers": {
    "strata": {
      "baseUrl": "http://127.0.0.1:8095/v1",
      "apiKey": "$STRATA_API_KEY"
    }
  }
}
```

## Command

In pi:

```text
/strata-status
```

Shows the model the Strata server has loaded (context, output cap,
vision), or the error if the server is unreachable.

## Tests

```bash
mise run test   # or npm test
```

Every operation this repo offers (tests, Plumber analysis, PR workflow, …)
is a [Mise](https://mise.jdx.dev) task with a documented usage spec —
`mise tasks` to list them, `mise run <task> --help` for details.

## License

Apache License 2.0 — see [LICENSE](LICENSE).