/**
 * pi-strata-engine: a Strata provider for the Pi coding agent.
 *
 * Strata (https://github.com/Niko1221/strata) is a local inference server
 * that speaks OpenAI Chat Completions on `<baseUrl>/v1`. Only the *loaded*
 * model is listed on `/v1/models`, so the catalog is live: this extension
 * discovers it at startup and again on every model refresh through
 * `refreshModels`, the same way pi's built-in llama.cpp provider does.
 *
 * The connection is resolved like pi-requesty resolves Requesty's:
 *
 *   baseUrl   providers.strata.baseUrl in models.json, $STRATA_BASE_URL,
 *             or http://127.0.0.1:8080/v1
 *   apiKey    providers.strata.apiKey in models.json, a stored api_key
 *             credential in auth.json, $STRATA_API_KEY, or the placeholder
 *             key the tested Strata configs use for a server without a key
 *
 * A key is only ever needed for discovery and inference through pi's own
 * request pipeline; a local server without authentication accepts anything.
 */
import fs from "node:fs";

import { authJsonPath, modelsJsonPath, readStoredApiKey, resolveConfigValue } from "./credentials.js";

const PROVIDER = "strata";
const DEFAULT_BASE_URL = "http://127.0.0.1:8080/v1";
const DEFAULT_NAME = "Strata (local)";
const DEFAULT_API = "openai-completions";
/** The placeholder key the tested Strata configs use when the server has none. */
const DEFAULT_PLACEHOLDER_KEY = "strata-local";
const DEFAULT_CONTEXT_WINDOW = 32768;
const DEFAULT_MAX_TOKENS = 4096;
/** Bounded on purpose: this runs while pi is still starting up. */
const STARTUP_TIMEOUT_MS = 3_000;

/**
 * Accept both the server root (`http://127.0.0.1:8080`) and an OpenAI-style
 * base (`http://127.0.0.1:8080/v1`), which is what `strata connect` prints.
 */
export function normalizeBaseUrl(baseUrl) {
  const trimmed = String(baseUrl).trim().replace(/\/+$/, "");
  return trimmed.toLowerCase().endsWith("/v1") ? trimmed : `${trimmed}/v1`;
}

/**
 * Read models.json. A missing file is not an error: defaults are used. A
 * malformed one is: nothing here may quietly replace configuration it did
 * not understand.
 */
function readModelsJson() {
  const modelsPath = modelsJsonPath();
  if (!fs.existsSync(modelsPath)) {
    return { providers: {} };
  }

  const data = JSON.parse(fs.readFileSync(modelsPath, "utf8"));
  if (!data.providers || typeof data.providers !== "object" || Array.isArray(data.providers)) {
    throw new Error(`${modelsPath} does not define providers as an object`);
  }

  const configured = data.providers[PROVIDER];
  if (configured !== undefined && (typeof configured !== "object" || configured === null || Array.isArray(configured))) {
    throw new Error(`providers.${PROVIDER} in ${modelsPath} is not an object`);
  }

  return data;
}

/** The key for discovery: `models.json`, then `auth.json`, then `$STRATA_API_KEY`. */
function resolveStrataKey(provider, env) {
  const fromModelsJson = resolveConfigValue(provider?.apiKey, env);
  if (fromModelsJson) {
    return { key: fromModelsJson, source: `providers.${PROVIDER}.apiKey in ${modelsJsonPath()}` };
  }

  const stored = readStoredApiKey(PROVIDER, { env });
  if (stored.key) {
    return stored;
  }

  const fromEnv = resolveConfigValue("$STRATA_API_KEY", env);
  if (fromEnv) {
    return { key: fromEnv, source: "the STRATA_API_KEY environment variable" };
  }

  // A local server without a key accepts any bearer token.
  return { key: DEFAULT_PLACEHOLDER_KEY, source: "the built-in placeholder for a server without authentication" };
}

/** The connection settings: base URL, API and the key used to reach `/v1/models`. */
export function getStrataConfig(options = {}) {
  const env = options.env ?? process.env;
  const data = readModelsJson();
  const provider = data.providers[PROVIDER] ?? {};

  const baseUrl = normalizeBaseUrl(
    typeof provider.baseUrl === "string" && provider.baseUrl.length > 0
      ? provider.baseUrl
      : env.STRATA_BASE_URL || DEFAULT_BASE_URL,
  );

  const api = typeof provider.api === "string" && provider.api.length > 0 ? provider.api : DEFAULT_API;

  const resolved = resolveStrataKey(provider, env);

  return {
    name: typeof provider.name === "string" && provider.name.length > 0 ? provider.name : DEFAULT_NAME,
    baseUrl,
    api,
    key: resolved.key,
    keySource: resolved.source,
  };
}

/**
 * Map one entry of Strata's `/v1/models` list to a pi model definition.
 *
 * Strata reports, per loaded model, the context limit under several names
 * clients already read (`context_length`, `max_model_len`, `limit.context`,
 * `meta.n_ctx`), the answer cap (`limit.output`,
 * `meta.llamaswap.max_output_tokens`) and the input modalities. The list can
 * also contain the server's image *generation* model, which is not a chat
 * model and is skipped here.
 */
export function toPiModel(entry) {
  if (!entry || typeof entry.id !== "string" || entry.id.length === 0) {
    return undefined;
  }

  const outputModalities = entry.architecture?.output_modalities;
  if (Array.isArray(outputModalities) && !outputModalities.includes("text")) {
    return undefined; // the image generation model
  }

  const declared = entry.architecture?.input_modalities;
  const input = Array.isArray(declared) && declared.includes("image") ? ["text", "image"] : ["text"];

  const contextWindow =
    entry.context_length || entry.max_model_len || entry.limit?.context || entry.meta?.n_ctx || DEFAULT_CONTEXT_WINDOW;
  const maxTokens = entry.limit?.output || entry.meta?.llamaswap?.max_output_tokens || DEFAULT_MAX_TOKENS;

  return {
    id: entry.id,
    name: typeof entry.name === "string" && entry.name.length > 0 ? entry.name : entry.id,
    // Every Strata chat model thinks before answering (streamed as
    // `reasoning_content`); Inkling-2-Mini thinks at lower levels too.
    reasoning: true,
    input,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens,
  };
}

/** Fetch `/v1/models` and map it to pi model definitions. */
export async function discoverModels({ baseUrl, apiKey }, { signal, timeoutMs } = {}) {
  const response = await fetch(`${baseUrl}/models`, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: signal ?? (timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined),
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${response.statusText}`);
  }

  const payload = await response.json();
  if (!payload || !Array.isArray(payload.data)) {
    throw new Error("Expected an OpenAI-compatible response with a data array");
  }

  const byId = new Map();
  for (const model of payload.data.map(toPiModel)) {
    if (model && !byId.has(model.id)) {
      byId.set(model.id, model);
    }
  }
  return [...byId.values()];
}

export default async function (pi) {
  const config = getStrataConfig();

  // Discovery at startup is best effort: a server that is not running yet is
  // normal for a local engine, and `refreshModels` retries later.
  let models = [];
  try {
    models = await discoverModels(
      { baseUrl: config.baseUrl, apiKey: config.key },
      { timeoutMs: STARTUP_TIMEOUT_MS },
    );
  } catch (error) {
    console.warn(`[pi-strata-engine] startup discovery failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  pi.registerProvider(PROVIDER, {
    name: config.name,
    baseUrl: config.baseUrl,
    apiKey: config.key,
    api: config.api,
    compat: {
      // What `strata connect pi` writes for a tested setup: Strata has no
      // `developer` role, and its reasoning levels are none/low/medium/high
      // rather than pi's effort scale.
      supportsDeveloperRole: false,
      supportsReasoningEffort: false,
    },
    ...(models.length > 0 ? { models } : {}),
    async refreshModels({ signal }) {
      try {
        return await discoverModels({ baseUrl: config.baseUrl, apiKey: config.key }, { signal });
      } catch (error) {
        // Pi aborts a superseded refresh when a newer one starts; cancellation
        // is the caller's business, not a discovery failure to warn about.
        if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
          throw error;
        }
        console.warn(`[pi-strata-engine] model discovery failed: ${error instanceof Error ? error.message : String(error)}`);
        return [];
      }
    },
  });

  pi.registerCommand("strata-status", {
    description: "Show the model the local Strata server has loaded.",
    async handler(_args, ctx) {
      try {
        const fresh = await discoverModels(
          { baseUrl: config.baseUrl, apiKey: config.key },
          { timeoutMs: STARTUP_TIMEOUT_MS },
        );
        const lines =
          fresh.length === 0
            ? ["No model is loaded (the list is empty while Strata is idle or not running)."]
            : fresh.map((model) =>
                `${model.id} — context ${model.contextWindow}, max output ${model.maxTokens}, input ${model.input.join("+")}`,
              );
        ctx.ui.notify(`Strata at ${config.baseUrl}\n${lines.join("\n")}`, "info");
      } catch (error) {
        ctx.ui.notify(
          `Could not reach Strata at ${config.baseUrl}: ${error instanceof Error ? error.message : String(error)}`,
          "error",
        );
      }
    },
  });
}
