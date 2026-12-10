import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

// The extension resolves the agent directory once per call, so pointing
// PI_CODING_AGENT_DIR at a fixture directory keeps every test off the real
// ~/.pi/agent.
const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-strata-engine-test-"));
process.env.PI_CODING_AGENT_DIR = agentDir;

const { clearConfigValueCache, readStoredApiKey, resolveConfigValue } = await import("../credentials.js");
const { default: strataExtension, discoverModels, getStrataConfig, normalizeBaseUrl, toPiModel } = await import(
  "../strata.js"
);

const AUTH_PATH = path.join(agentDir, "auth.json");
const MODELS_PATH = path.join(agentDir, "models.json");

function writeAuthJson(value) {
  fs.writeFileSync(AUTH_PATH, JSON.stringify(value, null, 2));
}

function writeModelsJson(value) {
  fs.writeFileSync(MODELS_PATH, JSON.stringify(value, null, 2));
}

function removeConfigFiles() {
  fs.rmSync(AUTH_PATH, { force: true });
  fs.rmSync(MODELS_PATH, { force: true });
}

/** A `/v1/models` payload shaped like the one terminal/serve/server.py builds. */
function strataModelsPayload(overrides = {}) {
  return {
    object: "list",
    data: [
      {
        id: "qwen3.8-flash-next",
        object: "model",
        created: 1760000000,
        owned_by: "strata",
        status: { value: "loaded" },
        max_model_len: 131072,
        context_length: 131072,
        limit: { context: 131072, output: 16384 },
        meta: { n_ctx: 131072, llamaswap: { max_output_tokens: 16384 } },
        architecture: { input_modalities: ["text"], output_modalities: ["text"] },
        ...overrides,
      },
      {
        id: "qwen3.8-flash-next-short",
        object: "model",
        owned_by: "strata",
        alias_of: "qwen3.8-flash-next",
        context_length: 131072,
        limit: { context: 131072, output: 16384 },
        architecture: { input_modalities: ["text"], output_modalities: ["text"] },
      },
      {
        id: "strata-flux",
        object: "model",
        owned_by: "strata",
        status: { value: "loaded" },
        architecture: { input_modalities: ["text"], output_modalities: ["image"] },
      },
    ],
  };
}

function withFetch(handler) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  return () => {
    globalThis.fetch = original;
  };
}

function createPi() {
  const commands = new Map();
  const providers = new Map();
  return {
    commands,
    providers,
    registerCommand(name, options) {
      commands.set(name, options);
    },
    registerProvider(name, provider) {
      providers.set(name, provider);
    },
  };
}

beforeEach(() => {
  removeConfigFiles();
  clearConfigValueCache();
  delete process.env.STRATA_BASE_URL;
  delete process.env.STRATA_API_KEY;
});

afterEach(() => {
  removeConfigFiles();
  clearConfigValueCache();
});

describe("normalizeBaseUrl", () => {
  it("appends /v1 to a server root", () => {
    assert.equal(normalizeBaseUrl("http://127.0.0.1:8080"), "http://127.0.0.1:8080/v1");
    assert.equal(normalizeBaseUrl("http://127.0.0.1:8080/"), "http://127.0.0.1:8080/v1");
  });

  it("keeps an OpenAI-style base as printed by strata connect", () => {
    assert.equal(normalizeBaseUrl("http://127.0.0.1:8095/v1"), "http://127.0.0.1:8095/v1");
    assert.equal(normalizeBaseUrl("http://127.0.0.1:8095/v1/"), "http://127.0.0.1:8095/v1");
  });
});

describe("getStrataConfig", () => {
  it("uses the defaults with no configuration", () => {
    const config = getStrataConfig({ env: {} });
    assert.equal(config.baseUrl, "http://127.0.0.1:8080/v1");
    assert.equal(config.api, "openai-completions");
    // A local server without a key accepts the placeholder.
    assert.equal(config.key, "strata-local");
  });

  it("reads baseUrl and apiKey from the environment", () => {
    const config = getStrataConfig({ env: { STRATA_BASE_URL: "http://127.0.0.1:9999", STRATA_API_KEY: "sk-local" } });
    assert.equal(config.baseUrl, "http://127.0.0.1:9999/v1");
    assert.equal(config.key, "sk-local");
  });

  it("prefers models.json over the environment", () => {
    writeModelsJson({
      providers: { strata: { baseUrl: "http://127.0.0.1:9000/v1", apiKey: "sk-file" } },
    });
    const config = getStrataConfig({ env: { STRATA_BASE_URL: "http://127.0.0.1:9999", STRATA_API_KEY: "sk-env" } });
    assert.equal(config.baseUrl, "http://127.0.0.1:9000/v1");
    assert.equal(config.key, "sk-file");
  });

  it("falls back to a stored auth.json credential", () => {
    writeAuthJson({ strata: { type: "api_key", key: "sk-stored" } });
    const config = getStrataConfig({ env: {} });
    assert.equal(config.key, "sk-stored");
  });

  it("interpolates $VAR values from models.json", () => {
    writeModelsJson({ providers: { strata: { apiKey: "$STRATA_API_KEY" } } });
    const config = getStrataConfig({ env: { STRATA_API_KEY: "sk-env" } });
    assert.equal(config.key, "sk-env");
  });
});

describe("resolveConfigValue", () => {
  it("resolves a !command", () => {
    assert.equal(resolveConfigValue("!printf sk-from-command"), "sk-from-command");
  });

  it("resolves $NAME and ${NAME} templates", () => {
    assert.equal(resolveConfigValue("$HOME_X", { HOME_X: "value" }), "value");
    assert.equal(resolveConfigValue("pre-${HOME_X}-post", { HOME_X: "value" }), "pre-value-post");
    assert.equal(resolveConfigValue("$UNSET_X", {}), undefined);
  });

  it("applies $$ and $! escapes", () => {
    assert.equal(resolveConfigValue("$$literal", {}), "$literal");
    assert.equal(resolveConfigValue("$!bang", {}), "!bang");
  });
});

describe("readStoredApiKey", () => {
  it("rejects non-api_key credentials", () => {
    writeAuthJson({ strata: { type: "oauth", token: "x" } });
    const result = readStoredApiKey("strata");
    assert.equal(result.key, undefined);
    assert.match(result.reason, /of type "oauth"/);
  });

  it("reads an api_key credential", () => {
    writeAuthJson({ strata: { type: "api_key", key: "sk-stored" } });
    assert.equal(readStoredApiKey("strata").key, "sk-stored");
  });
});

describe("toPiModel", () => {
  it("maps a loaded Strata model", () => {
    const model = toPiModel(strataModelsPayload().data[0]);
    assert.equal(model.id, "qwen3.8-flash-next");
    assert.equal(model.reasoning, true);
    assert.deepEqual(model.input, ["text"]);
    assert.equal(model.contextWindow, 131072);
    assert.equal(model.maxTokens, 16384);
    assert.deepEqual(model.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });

  it("declares image input when the model has vision", () => {
    const model = toPiModel(strataModelsPayload({ architecture: { input_modalities: ["text", "image"] } }).data[0]);
    assert.deepEqual(model.input, ["text", "image"]);
  });

  it("skips the image generation model", () => {
    assert.equal(toPiModel(strataModelsPayload().data[2]), undefined);
  });

  it("falls back to defaults when the entry carries no limits", () => {
    const model = toPiModel({ id: "bare" });
    assert.equal(model.contextWindow, 32768);
    assert.equal(model.maxTokens, 4096);
  });
});

describe("discoverModels", () => {
  it("sends the bearer token and maps the payload, keeping aliases and dropping duplicates", async () => {
    let seenUrl;
    let seenAuth;
    const restore = withFetch(async (url, options) => {
      seenUrl = url;
      seenAuth = options.headers.Authorization;
      return { ok: true, json: async () => strataModelsPayload() };
    });
    try {
      const models = await discoverModels({ baseUrl: "http://127.0.0.1:8080/v1", apiKey: "sk-x" }, {});
      assert.equal(seenUrl, "http://127.0.0.1:8080/v1/models");
      assert.equal(seenAuth, "Bearer sk-x");
      // The chat model plus its alias; the image model is skipped.
      assert.deepEqual(
        models.map((model) => model.id),
        ["qwen3.8-flash-next", "qwen3.8-flash-next-short"],
      );
    } finally {
      restore();
    }
  });

  it("throws on a non-ok response", async () => {
    const restore = withFetch(async () => ({ ok: false, status: 401, statusText: "Unauthorized" }));
    try {
      await assert.rejects(discoverModels({ baseUrl: "http://x/v1", apiKey: "k" }, {}), /HTTP 401/);
    } finally {
      restore();
    }
  });

  it("throws on a payload without a data array", async () => {
    const restore = withFetch(async () => ({ ok: true, json: async () => ({ object: "list" }) }));
    try {
      await assert.rejects(discoverModels({ baseUrl: "http://x/v1", apiKey: "k" }, {}), /data array/);
    } finally {
      restore();
    }
  });
});

describe("extension registration", () => {
  it("registers the strata provider with compat flags and a refreshModels callback", async () => {
    const restore = withFetch(async () => ({ ok: true, json: async () => strataModelsPayload() }));
    const pi = createPi();
    try {
      await strataExtension(pi);
    } finally {
      restore();
    }

    const provider = pi.providers.get("strata");
    assert.ok(provider, "the strata provider is registered");
    assert.equal(provider.name, "Strata (local)");
    assert.equal(provider.baseUrl, "http://127.0.0.1:8080/v1");
    assert.equal(provider.api, "openai-completions");
    assert.equal(provider.apiKey, "strata-local");
    assert.deepEqual(provider.compat, { supportsDeveloperRole: false, supportsReasoningEffort: false });
    assert.equal(provider.models.length, 2);
    assert.equal(typeof provider.refreshModels, "function");
    assert.ok(pi.commands.has("strata-status"));
  });

  it("registers with no models when the server is not reachable, and refreshModels recovers", async () => {
    const pi = createPi();
    const restore = withFetch(async () => {
      throw new Error("ECONNREFUSED");
    });
    try {
      await strataExtension(pi);
    } finally {
      restore();
    }

    const provider = pi.providers.get("strata");
    assert.ok(provider);
    assert.equal(provider.models, undefined, "no models are registered when discovery failed");

    const recover = withFetch(async () => ({ ok: true, json: async () => strataModelsPayload() }));
    try {
      const models = await provider.refreshModels({ signal: new AbortController().signal });
      assert.equal(models.length, 2);
    } finally {
      recover();
    }
  });

  it("refreshModels returns an empty list when discovery fails", async () => {
    const pi = createPi();
    const restore = withFetch(async () => ({ ok: true, json: async () => strataModelsPayload() }));
    try {
      await strataExtension(pi);
    } finally {
      restore();
    }

    const provider = pi.providers.get("strata");
    const failing = withFetch(async () => {
      throw new Error("ECONNREFUSED");
    });
    try {
      const models = await provider.refreshModels({ signal: new AbortController().signal });
      assert.deepEqual(models, []);
    } finally {
      failing();
    }
  });

  it("refreshModels propagates cancellation instead of warning", async () => {
    const pi = createPi();
    const restore = withFetch(async () => ({ ok: true, json: async () => strataModelsPayload() }));
    try {
      await strataExtension(pi);
    } finally {
      restore();
    }

    const provider = pi.providers.get("strata");
    const controller = new AbortController();
    controller.abort();
    const cancelled = withFetch(async (_url, options) => {
      // fetch rejects with an AbortError once the signal is aborted
      options.signal.throwIfAborted();
      return { ok: true, json: async () => strataModelsPayload() };
    });
    try {
      await assert.rejects(
        provider.refreshModels({ signal: controller.signal }),
        (error) => error.name === "AbortError",
      );
    } finally {
      cancelled();
    }
  });
});
