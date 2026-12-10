/**
 * Credential resolution for the Strata extension.
 *
 * Model discovery calls `<baseUrl>/v1/models` directly, outside pi's request
 * pipeline, so it needs the provider key itself when the server has one —
 * including a key that lives in a secret manager:
 *
 *   { "strata": { "type": "api_key", "key": "!secret-tool lookup strata api-key" } }
 *
 * Values follow pi's config-value semantics: a `!command` (trimmed stdout,
 * cached for the process, 10s timeout), a `$NAME`/`${NAME}` template, or a
 * literal. A resolved key is only ever held in memory; it is never written
 * back to `models.json`.
 *
 * Strata is a local server, so a missing key is not an error here: callers
 * fall back to the placeholder key the tested Strata configs use.
 */
import * as piCodingAgent from "@earendil-works/pi-coding-agent";
import { getAgentDir, readStoredCredential } from "@earendil-works/pi-coding-agent";
import { execSync, spawnSync } from "node:child_process";
import path from "node:path";

const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_VAR_NAME_PREFIX_RE = /^[A-Za-z_][A-Za-z0-9_]*/;
const COMMAND_TIMEOUT_MS = 10_000;

/** Shell-command results, cached for the process lifetime. */
const commandResultCache = new Map();

/** `models.json` and `auth.json`, at the agent directory pi reports. */
export function authJsonPath() {
  return path.join(getAgentDir(), "auth.json");
}

export function modelsJsonPath() {
  return path.join(getAgentDir(), "models.json");
}

/** Whether a config value is a `!command` reference. */
export function isCommandConfigValue(config) {
  return typeof config === "string" && config.startsWith("!");
}

/** Clear cached shell-command results. Exported for tests. */
export function clearConfigValueCache() {
  commandResultCache.clear();
}

/**
 * Resolve an API key or header value to its actual value: a `!command`
 * (trimmed stdout, cached for the process, 10s timeout, `undefined` on
 * failure), a value with `$NAME`/`${NAME}` interpolated (`undefined` if a
 * variable is unset, with `$$`/`$!` escaping a literal `$`/`!`), or a literal.
 */
export function resolveConfigValue(config, env) {
  if (typeof config !== "string" || config.length === 0) {
    return undefined;
  }
  return isCommandConfigValue(config) ? executeCommand(config) : resolveTemplate(config, env);
}

/**
 * Read the stored `api_key` credential for a provider, through pi's own
 * `readStoredCredential`: one synchronous read of `auth.json` that leaves
 * lock handling, BOM stripping and the file's shape to pi, and deliberately
 * does not resolve configured values — that is this module's job, below.
 */
export function readStoredApiKey(providerId, options = {}) {
  const authPath = options.authPath ?? authJsonPath();
  const credential = readStoredCredential(providerId, authPath);

  if (!credential || typeof credential !== "object") {
    return { reason: `no "${providerId}" credential in ${authPath}` };
  }
  if (credential.type !== "api_key") {
    return {
      reason: `the "${providerId}" credential in ${authPath} is of type "${credential.type}"; model discovery needs an "api_key" credential`,
    };
  }
  if (typeof credential.key !== "string" || credential.key.length === 0) {
    return { reason: `the "${providerId}" credential in ${authPath} has no key` };
  }

  const key = resolveConfigValue(credential.key, credential.env ?? options.env);
  if (key === undefined) {
    return {
      reason: `the "${providerId}" key in ${authPath} did not resolve (a failing command or an unset variable resolves to nothing)`,
    };
  }

  return { key, source: authPath };
}

/** Execute a `!command` value, caching the result for the process lifetime. */
function executeCommand(config) {
  if (commandResultCache.has(config)) {
    return commandResultCache.get(config);
  }
  const result = executeCommandUncached(config);
  commandResultCache.set(config, result);
  return result;
}

/**
 * Mirrors pi's command execution: on Windows pi runs `!command` values with its
 * configured shell (Git Bash) and falls back to the default shell only when
 * that shell cannot be started.
 */
function executeWithConfiguredShell(command) {
  if (typeof piCodingAgent.getShellConfig !== "function") {
    return { executed: false, value: undefined };
  }
  try {
    const { shell, args, commandTransport } = piCodingAgent.getShellConfig();
    const commandFromStdin = commandTransport === "stdin";
    const result = spawnSync(shell, commandFromStdin ? args : [...args, command], {
      encoding: "utf-8",
      input: commandFromStdin ? command : undefined,
      timeout: COMMAND_TIMEOUT_MS,
      stdio: [commandFromStdin ? "pipe" : "ignore", "pipe", "ignore"],
      shell: false,
      windowsHide: true,
    });
    if (result.error) {
      return { executed: result.error.code !== "ENOENT", value: undefined };
    }
    if (result.status !== 0) {
      return { executed: true, value: undefined };
    }
    return { executed: true, value: (result.stdout ?? "").trim() || undefined };
  } catch {
    return { executed: false, value: undefined };
  }
}

function executeWithDefaultShell(command) {
  try {
    const output = execSync(command, {
      encoding: "utf-8",
      timeout: COMMAND_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return output.trim() || undefined;
  } catch {
    return undefined;
  }
}

function executeCommandUncached(config) {
  const command = config.slice(1);
  if (process.platform === "win32") {
    const configured = executeWithConfiguredShell(command);
    if (configured.executed) {
      return configured.value;
    }
  }
  return executeWithDefaultShell(command);
}

function resolveTemplate(config, env) {
  let resolved = "";
  for (const part of parseTemplate(config)) {
    if (part.literal !== undefined) {
      resolved += part.literal;
      continue;
    }
    const value = env?.[part.name] || process.env[part.name];
    if (value === undefined) {
      return undefined;
    }
    resolved += value;
  }
  return resolved;
}

/**
 * Split a value into literal and `$NAME`/`${NAME}` parts, applying the `$$`
 * and `$!` escapes. A lone or malformed `$` stays literal.
 */
function parseTemplate(config) {
  const parts = [];
  let index = 0;

  while (index < config.length) {
    const dollarIndex = config.indexOf("$", index);
    if (dollarIndex < 0) {
      parts.push({ literal: config.slice(index) });
      break;
    }
    if (dollarIndex > index) {
      parts.push({ literal: config.slice(index, dollarIndex) });
    }

    const nextChar = config[dollarIndex + 1];
    if (nextChar === "$" || nextChar === "!") {
      parts.push({ literal: nextChar });
      index = dollarIndex + 2;
      continue;
    }
    if (nextChar === "{") {
      const endIndex = config.indexOf("}", dollarIndex + 2);
      if (endIndex < 0) {
        parts.push({ literal: "$" });
        index = dollarIndex + 1;
        continue;
      }
      const name = config.slice(dollarIndex + 2, endIndex);
      if (ENV_VAR_NAME_RE.test(name)) {
        parts.push({ name });
      } else {
        parts.push({ literal: config.slice(dollarIndex, endIndex + 1) });
      }
      index = endIndex + 1;
      continue;
    }

    const match = config.slice(dollarIndex + 1).match(ENV_VAR_NAME_PREFIX_RE);
    if (match) {
      parts.push({ name: match[0] });
      index = dollarIndex + 1 + match[0].length;
      continue;
    }
    parts.push({ literal: "$" });
    index = dollarIndex + 1;
  }

  return parts;
}
