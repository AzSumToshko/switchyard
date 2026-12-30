// Custom models: model servers of the user's own (Ollama, LM Studio, llama.cpp, vLLM), on this
// computer or another one on the network.
//
// Switchyard writes no agent of its own for them. A task on a custom model runs through an agent
// that already does the work well and can be pointed at another server: Claude Code for a server
// that speaks Anthropic's Messages API, Codex for one that speaks OpenAI's. The address, the model
// and the key reach that agent through its environment and command line only. It gets a settings
// folder of its own under ~/.switchyard/custom, so the user's ~/.claude and ~/.codex are neither read
// nor changed, and its conversations are not counted as use of the user's Claude or Codex plan.
//
// The endpoints are in config.toml ([custom_models.<id>], see config.ts). Their API keys are not:
// they are in model-keys.json beside it, sealed with Windows' DPAPI for this user (so the file
// alone, copied or backed up, gives nothing away), are never sent back to a window in full, and
// never logged. An address with a password in it is shown masked too.
import { mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { HOME, claudeUpdateEnv, harnessOf, managesClaudeUpdates, resolveLaunch, type AgentConfig, type Config, type CustomModelConfig, type Launch } from "./config";
import { hideAlso, redact, shareKnown } from "./reportkit";
import { readJson, writeJson } from "./store";
import { existsSync } from "./files";

/** A request the caller got wrong, or a server that cannot be used; reported back as a 400 with the message. */
export class CustomModelError extends Error {}

// ---------------- API keys ----------------

export const KEYS_PATH = () => join(HOME, "model-keys.json");

/** A stored key sealed with DPAPI: "dpapi:" and the sealed bytes in base64. */
const SEALED = "dpapi:";

/** The PowerShell that seals or opens the texts it reads as JSON on stdin, and writes them back as JSON. */
function dpapiScript(direction: "seal" | "open"): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Security",
    "$in = (New-Object IO.StreamReader([Console]::OpenStandardInput(), [Text.Encoding]::UTF8)).ReadToEnd() | ConvertFrom-Json",
    "$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser",
    "$out = @(foreach ($item in @($in)) { try {",
    direction === "seal"
      ? "  [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes([string]$item), $null, $scope))"
      : "  [Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String([string]$item), $null, $scope))",
    "} catch { $null } })",
    "[Console]::Out.Write((ConvertTo-Json -InputObject $out -Compress))",
  ].join("\n");
}

const dpapiResult = (out: string, count: number): (string | null)[] | undefined => {
  try {
    const parsed = JSON.parse(out || "null");
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list.length === count ? list.map((one) => (typeof one === "string" ? one : null)) : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Seals or opens texts with DPAPI for the current Windows user, all in one PowerShell call. The
 * texts go in on stdin and come out on stdout, never on a command line. Undefined when it cannot
 * be done (not Windows, PowerShell missing or failing); for opening, an entry that cannot be opened is null.
 */
async function powershellDpapi(direction: "seal" | "open", texts: string[]): Promise<(string | null)[] | undefined> {
  if (process.platform !== "win32") return undefined;
  try {
    const child = Bun.spawn(["powershell", "-NoProfile", "-NonInteractive", "-Command", dpapiScript(direction)], { stdin: new Blob([JSON.stringify(texts)]), stdout: "pipe", stderr: "ignore", windowsHide: true });
    const timer = setTimeout(() => child.kill(), 30_000);
    const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]).finally(() => clearTimeout(timer));
    return code === 0 ? dpapiResult(out, texts.length) : undefined;
  } catch {
    return undefined;
  }
}

/** What runs DPAPI; tests put a failing one in its place. */
export const dpapiRunner = { run: powershellDpapi };

/**
 * DPAPI through PowerShell, tried twice: a PowerShell that fails once (a slow start, a scanner
 * holding it) usually works the next time, and a failure here means a key cannot be read or kept.
 */
export async function dpapi(direction: "seal" | "open", texts: string[]): Promise<(string | null)[] | undefined> {
  if (!texts.length) return [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const out = await dpapiRunner.run(direction, texts);
    if (out) return out;
  }
  return undefined;
}

/**
 * The keys as last opened, with the file's stamp then. Opening them costs a PowerShell call, so
 * they are opened ahead of use (keysReady) and a key is then looked up here without waiting.
 */
let cached: { stamp: string; keys: Record<string, string> } | undefined;
let loading: Promise<void> | undefined;

const stampOf = (path: string): string => {
  try {
    const info = statSync(path);
    return `${info.mtimeMs}:${info.size}`;
  } catch {
    return "none";
  }
};

const isSealed = (value: string) => value.startsWith(SEALED);

/** The file's entries as stored: sealed ones, and any written in the clear before keys were sealed. */
function storedRaw(): Record<string, string> {
  const stored = readJson<Record<string, unknown>>(KEYS_PATH(), {});
  return Object.fromEntries(Object.entries(stored ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 0));
}

/**
 * Beside the keys, under a name no endpoint can have: the server each key was given for, as its
 * scheme, host and port. A key goes to that server only, however the address in the settings
 * changed since (the form, a settings restore, a hand edit).
 */
const SERVERS = "$servers";

/**
 * The server each stored key was given for, as far as it is known. Keys stored before 0.23.1 have
 * none until the daemon's start binds each to its endpoint's address (forgetMovedKeys).
 */
function storedServers(): Record<string, string> {
  const stored = readJson<Record<string, unknown>>(KEYS_PATH(), {})?.[SERVERS];
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return {};
  return Object.fromEntries(Object.entries(stored).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 0));
}

/** A server as a key is tied to it: its scheme, host and port; empty for an address that is none. */
export function serverOf(url: string): string {
  try {
    const parsed = new URL(url.trim());
    return `${parsed.protocol}//${parsed.host.toLowerCase()}`;
  } catch {
    return "";
  }
}

function writeKeys(raw: Record<string, string>, servers: Record<string, string>): void {
  const kept = Object.fromEntries(Object.entries(servers).filter(([id]) => id in raw));
  writeJson(KEYS_PATH(), { ...raw, ...(Object.keys(kept).length ? { [SERVERS]: kept } : {}) }, { pretty: true, mode: 0o600 });
}

/**
 * Opens every key in the file. Undefined when DPAPI could not run at all: then nothing is known,
 * which is different from a key that is not there. One sealed by another user or on another
 * computer cannot be opened and is left out, as if there were none.
 */
async function openAll(raw: Record<string, string>): Promise<Record<string, string> | undefined> {
  const sealed = Object.entries(raw).filter(([, value]) => isSealed(value));
  const opened = await dpapi("open", sealed.map(([, value]) => value.slice(SEALED.length)));
  if (!opened) return undefined;
  const keys: Record<string, string> = {};
  sealed.forEach(([id], i) => {
    if (opened[i]) keys[id] = opened[i]!;
  });
  for (const [id, value] of Object.entries(raw)) if (!isSealed(value)) keys[id] = value;
  return keys;
}

/**
 * Writes to the file wait for each other: two keys saved at once would otherwise each write the
 * file as it was before the other, and one of them would be lost.
 */
let writing: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(job: () => Promise<T>): Promise<T> {
  const run = writing.then(job, job);
  writing = run.catch(() => {});
  return run;
}

/** Reads and opens the keys when the file changed since; seals keys an older version stored in the clear. Runs inside oneAtATime. */
async function load(): Promise<void> {
  const stamp = stampOf(KEYS_PATH());
  if (cached?.stamp === stamp) return;
  const raw = storedRaw();
  const keys = await openAll(raw);
  // Nothing is cached when they could not be opened, so the next use tries again.
  if (!keys) return;
  cached = { stamp, keys };
  const plain = Object.entries(raw).filter(([, value]) => !isSealed(value));
  if (!plain.length || process.platform !== "win32") return;
  const sealed = await dpapi("seal", plain.map(([, value]) => value));
  // When they cannot be sealed now they stay as the older version left them, and a later start tries again.
  if (!sealed || !sealed.every(Boolean)) return;
  const next = { ...raw };
  plain.forEach(([id], i) => (next[id] = `${SEALED}${sealed[i]}`));
  writeKeys(next, storedServers());
  cached = { stamp: stampOf(KEYS_PATH()), keys };
}

/** Reads and opens the keys ahead of their first use (the health checks wait for it). */
export function keysReady(): Promise<void> {
  if (cached?.stamp === stampOf(KEYS_PATH())) return Promise.resolve();
  loading ??= oneAtATime(load).finally(() => (loading = undefined));
  return loading;
}

/**
 * An endpoint's key, without waiting: the keys as last opened. When the file has changed since,
 * they are opened again in the background and the next use sees the new ones. Given the address it
 * is about to be sent to, none when the key was given for another server, or when it is not known
 * yet which server it was given for: an older version's key goes nowhere until it is bound to its
 * endpoint's address (forgetMovedKeys, at the start), so an address changed meanwhile never gets it.
 */
export function keyFor(id: string, server?: string): string | undefined {
  if (cached?.stamp !== stampOf(KEYS_PATH())) void keysReady().catch(() => {});
  const key = cached?.keys[id];
  if (!key || server === undefined) return key;
  const given = storedServers()[id];
  return given && sameServer(given, server) ? key : undefined;
}

/** Whether the key stored for an endpoint was given for another server than this one. */
export function keyMoved(id: string, server: string): boolean {
  const given = storedServers()[id];
  return Boolean(given) && id in storedRaw() && !sameServer(given!, server);
}

/**
 * Takes out every stored key whose endpoint's address now leads to another server than the one it
 * was given for, and returns their ids. However the address changed (the form, a settings restore, a
 * hand edit read at the start), a key never follows it. A key from before servers were kept counts
 * as given for the address `before` had, or else the one it has now.
 */
export function forgetMovedKeys(models: Record<string, Pick<CustomModelConfig, "base_url">>, before: Record<string, Pick<CustomModelConfig, "base_url">> = {}): Promise<string[]> {
  return oneAtATime(async () => {
    const raw = storedRaw();
    const servers = storedServers();
    const forgotten: string[] = [];
    let changed = false;
    for (const id of Object.keys(raw)) {
      const model = models[id];
      if (!model) continue;
      const given = servers[id] ?? serverOf(before[id]?.base_url ?? model.base_url);
      if (given && sameServer(given, model.base_url)) {
        if (servers[id] !== given) changed = true;
        servers[id] = given;
        continue;
      }
      delete raw[id];
      delete servers[id];
      forgotten.push(id);
      changed = true;
    }
    if (!changed) return forgotten;
    const known = cached?.stamp === stampOf(KEYS_PATH()) ? cached.keys : undefined;
    writeKeys(raw, servers);
    if (known) {
      const keys = { ...known };
      for (const id of forgotten) delete keys[id];
      cached = { stamp: stampOf(KEYS_PATH()), keys };
    } else cached = undefined;
    return forgotten;
  });
}

// The keys are hidden wherever text is redacted (reports, logs, what an agent's tools return): one
// reaches the agent that runs the model, and so the programs that agent starts.
hideAlso((text) => {
  for (const key of Object.values(cached?.keys ?? {})) if (key.length >= 8 && text.includes(key)) text = text.split(key).join("[redacted]");
  return text;
}, "custom-models");
shareKnown("custom-models", () => Object.values(cached?.keys ?? {}).filter((key) => key.length >= 8).map((value) => ({ value })));

/**
 * Stores, replaces or (with an empty key) removes an endpoint's key. Only that entry changes: the
 * others are written back exactly as they were stored, so a key that could not be opened (DPAPI
 * failing for a moment, or one sealed elsewhere) is never lost. On Windows a key that cannot be
 * sealed is not saved at all, rather than written in the clear.
 */
export function setKey(id: string, key: string | undefined, server?: string): Promise<void> {
  return oneAtATime(async () => {
    await load();
    const before = stampOf(KEYS_PATH());
    const known = cached?.stamp === before ? cached.keys : undefined;
    const raw = storedRaw();
    const servers = storedServers();
    // The server it is given for, when said; a key stored again without it keeps the one it had.
    if (key && server && serverOf(server)) servers[id] = serverOf(server);
    if (!key) delete servers[id];
    if (key) {
      if (process.platform === "win32") {
        const sealed = (await dpapi("seal", [key]))?.[0];
        if (!sealed) throw new CustomModelError("The key could not be sealed with Windows' data protection, so it was not saved. Try again; if it keeps failing, check that PowerShell starts on this computer.");
        raw[id] = `${SEALED}${sealed}`;
      } else raw[id] = key;
    } else delete raw[id];
    writeKeys(raw, servers);
    if (known) {
      const keys = { ...known };
      if (key) keys[id] = key;
      else delete keys[id];
      cached = { stamp: stampOf(KEYS_PATH()), keys };
    } else cached = undefined;
  });
}

/** Whether a key is stored for an endpoint, opened or not. */
export function hasKey(id: string): boolean {
  return id in storedRaw();
}

/**
 * Whether two addresses lead to the same server: the same scheme, host and port. A key was given
 * for one server; an address changed to another is another server, which may not be the key owner's.
 */
export function sameServer(a: string, b: string): boolean {
  try {
    const one = new URL(a);
    const two = new URL(b);
    return one.protocol === two.protocol && one.host.toLowerCase() === two.host.toLowerCase();
  } catch {
    return false;
  }
}

/** Query values in an address are hidden whatever their names: ?key=, ?token=, ?api_key=, ?code=... */
const QUERY_VALUE = /([?&;][^=&#;\s]*=)[^&#;\s]*/g;

/**
 * An endpoint's address as a window may see it: what signs in (https://user:pass@host, or a token
 * alone, https://TOKEN@host) and every value in its query are masked, and the rest goes through
 * redact. Sent back unchanged from a form, it means the stored one.
 */
export function maskUrl(url: string): string {
  const hidden = HIDDEN;
  const masked = url
    // Everything up to the last "@" before the path signs in: a password may itself hold an "@".
    .replace(/^([a-z][a-z0-9+.-]*:\/\/)([^/?#\s]*)@/i, (_all, scheme: string, userinfo: string) => {
      const colon = userinfo.indexOf(":");
      return colon > 0 ? `${scheme}${userinfo.slice(0, colon)}:${hidden}@` : `${scheme}${hidden}@`;
    })
    .replace(QUERY_VALUE, (all, name: string) => (all.length > name.length ? `${name}${hidden}` : all));
  return redact(masked);
}

const HIDDEN = "[redacted]";
/** An address in parts: scheme, what signs in (without its "@"), host and port, and the rest. */
const ADDRESS = /^([a-z][a-z0-9+.-]*:\/\/)(?:([^/?#\s]*)@)?([^/?#\s]*)(.*)$/i;
const QUERY_PAIR = /([?&;])([^=&#;\s]*)=([^&#;\s]*)/g;

/**
 * The address a form sent: the stored one when the form sent back its masked form. One edited
 * from the masked form (a new path or port) gets the stored password and query values back where
 * it still shows them masked, but only on the same scheme and host: they are never carried to
 * another server. Whatever cannot be put back is refused rather than saved as "[redacted]".
 */
function unmasked(sent: string, stored: string | undefined): string {
  const plain = stored?.replace(/\/+$/, "");
  if (plain !== undefined && sent === maskUrl(plain).replace(/\/+$/, "")) return plain;
  if (!sent.includes(HIDDEN)) return sent;
  const typeAgain = "The address still shows a hidden part. Type the whole address again, with its password or key.";
  const now = ADDRESS.exec(sent);
  const was = plain !== undefined ? ADDRESS.exec(plain) : null;
  if (!now || !was) throw new CustomModelError(typeAgain);
  if (now[1]!.toLowerCase() !== was[1]!.toLowerCase() || now[3]!.toLowerCase() !== was[3]!.toLowerCase()) {
    throw new CustomModelError("The server's address changed, so its hidden password and keys are not sent to the new one. Type them again.");
  }
  let userinfo = now[2];
  if (userinfo?.includes(HIDDEN)) {
    const user = (was[2] ?? "").split(":")[0];
    if (!was[2] || (userinfo !== HIDDEN && userinfo !== `${user}:${HIDDEN}`)) throw new CustomModelError(typeAgain);
    userinfo = was[2];
  }
  const kept = new Map<string, string>();
  for (const [, , name, value] of was[4]!.matchAll(QUERY_PAIR)) if (!kept.has(name!)) kept.set(name!, value!);
  const rest = now[4]!.replace(QUERY_PAIR, (all, mark: string, name: string, value: string) => {
    if (value !== HIDDEN) return all;
    if (!kept.has(name)) throw new CustomModelError(typeAgain);
    return `${mark}${name}=${kept.get(name)}`;
  });
  const out = `${now[1]}${userinfo !== undefined ? `${userinfo}@` : ""}${now[3]}${rest}`;
  if (out.includes(HIDDEN)) throw new CustomModelError(typeAgain);
  return out;
}

/** What a window may see of a key: that there is one, and its last four characters when it is long enough to spare them. */
export function maskKey(key: string | undefined): string | null {
  if (!key) return null;
  return key.length >= 16 ? `••••${key.slice(-4)}` : "••••";
}

// ---------------- talking to a server ----------------

export interface Endpoint {
  api: CustomModelConfig["api"];
  base_url: string;
  key?: string;
}

/** The server's address without a trailing /v1: each API adds its own path to it. */
export const serverRoot = (base: string) => base.trim().replace(/\/+$/, "").replace(/\/v1$/i, "");

function headers(endpoint: Endpoint): Record<string, string> {
  const out: Record<string, string> = { "content-type": "application/json" };
  if (endpoint.api === "anthropic") out["anthropic-version"] = "2023-06-01";
  if (endpoint.key) {
    out.authorization = `Bearer ${endpoint.key}`;
    if (endpoint.api === "anthropic") out["x-api-key"] = endpoint.key;
  }
  return out;
}

/** Why a request failed, in words the user can act on. The key is never part of it. */
export function explain(err: unknown, url: string, timeoutMs: number): string {
  const text = `${(err as { code?: string })?.code ?? ""} ${(err as Error)?.message ?? err}`;
  let where = url;
  // Ollama answers only its own computer unless told otherwise: the likeliest reason another one gets no answer.
  let ollamaElsewhere = false;
  try {
    const parsed = new URL(url);
    where = parsed.host;
    ollamaElsewhere = parsed.port === "11434" && !/^(localhost|127\.|\[::1\])/.test(parsed.hostname);
  } catch {
    // as given
  }
  if (/timeout|timed out|aborted/i.test(text)) return `${where} did not answer within ${Math.round(timeoutMs / 1000)} seconds. The server may be busy loading the model, or the address may lead nowhere.`;
  if (/ENOTFOUND|getaddrinfo|DNS|could not resolve|FailedToResolve/i.test(text)) return `The name in ${where} could not be found. Check the address; for a computer on Tailscale, check that Tailscale is connected.`;
  if (/refused|ECONNREFUSED|ConnectionRefused|Unable to connect|FailedToOpenSocket/i.test(text)) return `Nothing answered at ${where}. Is the model server running and listening on that address?${ollamaElsewhere ? " Ollama answers only its own computer unless it was started with OLLAMA_HOST=0.0.0.0." : ""}`;
  if (/ECONNRESET|socket.*closed|ConnectionClosed/i.test(text)) return `${where} closed the connection. Check that the address is the model server's and whether it needs https.`;
  if (/certificate|SSL|TLS/i.test(text)) return `The secure connection to ${where} failed (${text.trim().slice(0, 120)}).`;
  return `The request to ${where} failed: ${text.trim().slice(0, 200)}`;
}

/** Where a redirect points, as " to <scheme>://<host>", without what signs in or the rest of the address. */
function redirectTarget(from: string, location: string | null): string {
  if (!location) return "";
  try {
    const target = new URL(location, from);
    return ` to ${target.protocol}//${target.host}`;
  } catch {
    return "";
  }
}

/** The server's own explanation from an error body, kept short. */
function bodyError(body: any, raw: string): string {
  const message = body?.error?.message ?? body?.error ?? body?.message ?? body?.detail;
  return String(typeof message === "string" ? message : raw).replace(/\s+/g, " ").trim().slice(0, 240);
}

async function request(endpoint: Endpoint, method: "GET" | "POST", path: string, body: unknown, timeoutMs: number): Promise<{ data: any; ms: number }> {
  const url = `${serverRoot(endpoint.base_url)}${path}`;
  const started = Date.now();
  let res: Response;
  try {
    // Not followed: a redirect would carry the key to wherever it points, and only "authorization"
    // is dropped on the way to another host, not "x-api-key". The user is told where it points instead.
    res = await fetch(url, { method, headers: headers(endpoint), body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw new CustomModelError(explain(err, url, timeoutMs));
  }
  if (res.status >= 300 && res.status < 400) {
    void res.body?.cancel().catch(() => {});
    throw new CustomModelError(`The server sent the request on to another address (HTTP ${res.status}${redirectTarget(url, res.headers.get("location"))}), and Switchyard does not follow it with the key. Put the address it points to in the settings.`);
  }
  const raw = await res.text().catch(() => "");
  let data: any;
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {
    data = undefined;
  }
  const ms = Date.now() - started;
  if (res.status === 401 || res.status === 403) throw new CustomModelError(`The server refused the request (HTTP ${res.status}): ${endpoint.key ? "check the API key" : "it needs an API key"}. ${bodyError(data, raw)}`.trim());
  if (res.status === 404 && method === "GET") throw new CustomModelError(`The server answered, but has nothing at ${path} (HTTP 404). Check the kind of API and the address: OpenAI-compatible servers usually serve /v1/models, Ollama /api/tags.`);
  if (!res.ok) throw new CustomModelError(`The server answered HTTP ${res.status}: ${bodyError(data, raw) || res.statusText}`);
  if (data === undefined) throw new CustomModelError(`The server's answer at ${path} is not JSON. Is this the address of the model server's API, and not of a web page?`);
  return { data, ms };
}

export interface ListedModel {
  id: string;
  /** Tokens it takes in, when the server says. */
  contextWindow?: number;
}

/** The models the server offers: GET /v1/models (OpenAI and Anthropic style), or /api/tags for Ollama. */
export async function listModels(endpoint: Endpoint, timeoutMs = 6000): Promise<{ models: ListedModel[]; ms: number }> {
  if (endpoint.api === "ollama") {
    const { data, ms } = await request(endpoint, "GET", "/api/tags", undefined, timeoutMs);
    const models = (Array.isArray(data?.models) ? data.models : []).map((m: any) => ({ id: String(m?.name ?? m?.model ?? "") })).filter((m: ListedModel) => m.id);
    return { models, ms };
  }
  const { data, ms } = await request(endpoint, "GET", "/v1/models", undefined, timeoutMs);
  const list = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
  const models = list
    .map((m: any) => {
      const window = Number(m?.max_model_len ?? m?.context_length ?? m?.max_context_length ?? m?.context_window);
      return { id: String(m?.id ?? m?.name ?? m?.model ?? ""), ...(Number.isFinite(window) && window > 0 ? { contextWindow: window } : {}) };
    })
    .filter((m: ListedModel) => m.id);
  return { models, ms };
}

/** Ollama says how much context a model takes in (/api/show); other servers do in their model list, or not at all. */
async function ollamaContext(endpoint: Endpoint, model: string, timeoutMs: number): Promise<number | undefined> {
  try {
    const { data } = await request(endpoint, "POST", "/api/show", { model }, timeoutMs);
    const info = data?.model_info ?? {};
    const key = Object.keys(info).find((k) => k.endsWith(".context_length"));
    const value = key ? Number(info[key]) : NaN;
    return Number.isFinite(value) && value > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

export interface Completion {
  text: string;
  ms: number;
}

export interface CompleteOptions {
  system?: string;
  maxTokens?: number;
  timeoutMs?: number;
  /** Ask for an answer in this JSON schema, where the server supports it. */
  schema?: object;
}

/** One question, one answer, no streaming. */
export async function complete(endpoint: Endpoint, model: string, prompt: string, options: CompleteOptions = {}): Promise<Completion> {
  const maxTokens = options.maxTokens ?? 1024;
  const timeoutMs = options.timeoutMs ?? 120_000;
  if (endpoint.api === "ollama") {
    const messages = [...(options.system ? [{ role: "system", content: options.system }] : []), { role: "user", content: prompt }];
    const { data, ms } = await request(endpoint, "POST", "/api/chat", { model, messages, stream: false, options: { num_predict: maxTokens }, ...(options.schema ? { format: options.schema } : {}) }, timeoutMs).catch((err) => {
      throw modelMissing(err, model);
    });
    return { text: String(data?.message?.content ?? "").trim(), ms };
  }
  if (endpoint.api === "anthropic") {
    const { data, ms } = await request(endpoint, "POST", "/v1/messages", { model, max_tokens: maxTokens, ...(options.system ? { system: options.system } : {}), messages: [{ role: "user", content: prompt }] }, timeoutMs).catch((err) => {
      throw modelMissing(err, model);
    });
    const text = (Array.isArray(data?.content) ? data.content : []).filter((part: any) => part?.type === "text").map((part: any) => part.text).join("");
    return { text: text.trim(), ms };
  }
  const messages = [...(options.system ? [{ role: "system", content: options.system }] : []), { role: "user", content: prompt }];
  const body: Record<string, unknown> = { model, messages, max_tokens: maxTokens, stream: false };
  const ask = (withSchema: boolean) => request(endpoint, "POST", "/v1/chat/completions", withSchema && options.schema ? { ...body, response_format: { type: "json_schema", json_schema: { name: "answer", schema: options.schema } } } : body, timeoutMs);
  let answer: { data: any; ms: number };
  try {
    answer = await ask(true);
  } catch (err) {
    // Not every server takes a schema; asked plainly, the instructions still say what to answer.
    if (!options.schema || !/HTTP (400|422)/.test((err as Error).message)) throw modelMissing(err, model);
    answer = await ask(false).catch((again) => {
      throw modelMissing(again, model);
    });
  }
  const message = answer.data?.choices?.[0]?.message ?? {};
  return { text: String(message.content ?? "").trim(), ms: answer.ms };
}

/** A server that does not know the model says so in many ways; they all mean the same to the user. */
function modelMissing(err: unknown, model: string): Error {
  const message = (err as Error)?.message ?? String(err);
  if (/HTTP 404|not found|does not exist|no such model|unknown model|model .* not/i.test(message) && !/Nothing answered|could not be found/.test(message)) {
    return new CustomModelError(`The server does not have the model "${model}". Pull or load it on the server first, or pick one from its list. (${message})`);
  }
  return err instanceof Error ? err : new Error(message);
}

export interface TestResult {
  ok: boolean;
  /** The server answered at all. */
  reachable: boolean;
  /** How long listing the models took. */
  latencyMs?: number;
  models: string[];
  model?: string;
  /** The model's reply to the tiny test question, and how long it took. */
  reply?: string;
  completionMs?: number;
  /** The model's context window, when the server tells it. */
  contextWindow?: number;
  /** Whether the server also has the API the agent running its tasks talks to, and what it answered there. */
  harness?: { name: "claude" | "codex"; path: string; ok: boolean; ms?: number; error?: string };
  /** What went wrong, in words, and at which step. */
  error?: string;
  step?: "models" | "completion" | "harness";
  checkedAt: number;
}

const HARNESS_PATH = { claude: "/v1/messages", codex: "/v1/responses" } as const;

/**
 * Asks the model a tiny question at the path the agent will use: Claude Code talks to /v1/messages,
 * Codex to /v1/responses. A server can have one of these and not the other, whatever else it offers.
 */
async function harnessCheck(endpoint: Endpoint, model: string, harness: "claude" | "codex"): Promise<NonNullable<TestResult["harness"]>> {
  const path = HARNESS_PATH[harness];
  try {
    const { ms } = harness === "claude"
      ? await request({ ...endpoint, api: "anthropic" }, "POST", path, { model, max_tokens: 16, messages: [{ role: "user", content: "Reply with the single word: ready" }] }, 180_000)
      : await request({ ...endpoint, api: "openai" }, "POST", path, { model, input: "Reply with the single word: ready", max_output_tokens: 16 }, 180_000);
    return { name: harness, path, ok: true, ms };
  } catch (err) {
    const message = (err as Error).message;
    const missing = /HTTP (404|405|501)/.test(message) && !/does not have the model|model .* not found/i.test(message);
    const error = !missing ? message
      : harness === "claude"
        ? `Tasks run through Claude Code, which talks to ${path}, and this server has nothing there (${message.match(/HTTP \d+/)?.[0]}). Ollama 0.14 or later, LM Studio 0.4.1 or later, and recent llama.cpp and vLLM have it. Or let Codex run its tasks, if the server has OpenAI's Responses API.`
        : `Tasks run through Codex, which talks to ${path}, and this server has nothing there (${message.match(/HTTP \d+/)?.[0]}). Ollama 0.13.3 or later and LM Studio 0.3.29 or later have it; Codex no longer works with chat completions alone. Or let Claude Code run its tasks, if the server has Anthropic's API.`;
    return { name: harness, path, ok: false, error };
  }
}

/**
 * Can the server be reached, which models does it have, and does the model answer a tiny question,
 * both the plain way and at the path the agent running its tasks uses?
 */
export async function testEndpoint(endpoint: Endpoint, model?: string, options: { listOnly?: boolean; timeoutMs?: number; harness?: "claude" | "codex" } = {}): Promise<TestResult> {
  const checkedAt = Date.now();
  let listed: { models: ListedModel[]; ms: number };
  try {
    listed = await listModels(endpoint, options.timeoutMs ?? 6000);
  } catch (err) {
    const reachable = !/Nothing answered|could not be found|did not answer within|closed the connection|secure connection/.test((err as Error).message);
    return { ok: false, reachable, models: [], error: (err as Error).message, step: "models", checkedAt };
  }
  const models = listed.models.map((m) => m.id);
  const chosen = model?.trim() || models[0];
  let contextWindow = listed.models.find((m) => m.id === chosen)?.contextWindow;
  if (options.listOnly) return { ok: true, reachable: true, latencyMs: listed.ms, models, model: chosen, contextWindow, checkedAt };
  if (!chosen) return { ok: false, reachable: true, latencyMs: listed.ms, models, error: "The server lists no models. Pull or load one on the server, or type the model's name.", step: "models", checkedAt };
  if (endpoint.api === "ollama") contextWindow ??= await ollamaContext(endpoint, chosen, 5000);
  try {
    // A model loads on its first question, which can take a while on a large one.
    const reply = await complete(endpoint, chosen, "Reply with the single word: ready", { maxTokens: 32, timeoutMs: 180_000 });
    const base = { reachable: true, latencyMs: listed.ms, models, model: chosen, reply: reply.text.slice(0, 200), completionMs: reply.ms, contextWindow, checkedAt };
    // An Anthropic-style server was just asked at /v1/messages, which is what Claude Code uses too.
    if (!options.harness || (options.harness === "claude" && endpoint.api === "anthropic")) {
      return { ok: true, ...base, ...(options.harness ? { harness: { name: options.harness, path: HARNESS_PATH.claude, ok: true, ms: reply.ms } } : {}) };
    }
    const harness = await harnessCheck(endpoint, chosen, options.harness);
    return { ok: harness.ok, ...base, harness, ...(harness.ok ? {} : { error: harness.error, step: "harness" as const }) };
  } catch (err) {
    return { ok: false, reachable: true, latencyMs: listed.ms, models, model: chosen, contextWindow, error: (err as Error).message, step: "completion", checkedAt };
  }
}

// ---------------- health ----------------

export interface Health {
  state: "ok" | "down" | "unknown";
  checkedAt?: number;
  latencyMs?: number;
  error?: string;
  /** The models the server listed at that check. */
  models?: string[];
}

const HEALTH_EVERY_MS = 60_000;
/** A check this recent is trusted when a task starts; older, the server is asked again first. */
const FRESH_MS = 15_000;

/** Whether each enabled custom model's server answers, looked at every minute while the daemon runs. */
export class CustomHealth {
  private status = new Map<string, Health>();
  private timer?: ReturnType<typeof setInterval>;
  private running = new Map<string, Promise<Health>>();

  constructor(private models: () => Record<string, CustomModelConfig>) {}

  start(): void {
    void this.checkAll();
    this.timer = setInterval(() => void this.checkAll(), HEALTH_EVERY_MS);
  }

  stop(): void {
    clearInterval(this.timer);
  }

  get(id: string): Health {
    return this.status.get(id) ?? { state: "unknown" };
  }

  /** Records what a test from the window found, so the page and the routing agree with it. */
  record(id: string, result: TestResult): void {
    // Down means nothing answers. A server that answers but lacks the model is not down: the task says what is missing.
    this.status.set(id, { state: result.reachable ? "ok" : "down", checkedAt: result.checkedAt, latencyMs: result.latencyMs, error: result.reachable ? undefined : result.error, models: result.models });
  }

  async check(id: string): Promise<Health> {
    const model = this.models()[id];
    if (!model) return { state: "unknown" };
    const already = this.running.get(id);
    if (already) return already;
    const run = (async () => {
      await keysReady().catch(() => {});
      const result = await testEndpoint({ api: model.api, base_url: model.base_url, key: keyFor(id, model.base_url) }, model.model, { listOnly: true, timeoutMs: 4000 });
      this.record(id, result);
      return this.get(id);
    })().finally(() => this.running.delete(id));
    this.running.set(id, run);
    return run;
  }

  /** The last check, or a new one when it is too old to start a task on. */
  async fresh(id: string): Promise<Health> {
    const known = this.get(id);
    return known.checkedAt && Date.now() - known.checkedAt < FRESH_MS ? known : this.check(id);
  }

  async checkAll(): Promise<void> {
    await keysReady().catch(() => {});
    const models = this.models();
    for (const id of this.status.keys()) if (!models[id]) this.status.delete(id);
    await Promise.all(Object.entries(models).filter(([, model]) => model.enabled).map(([id]) => this.check(id).catch(() => undefined)));
  }
}

/** Why the roster cannot use a custom model now, in words; undefined when it can. */
export function unavailableReason(model: CustomModelConfig, health: Health): string | undefined {
  if (!model.model) return "no model is chosen for it (Settings > Custom models)";
  if (health.state !== "down") return undefined;
  const when = health.checkedAt ? ` (checked ${new Date(health.checkedAt).toLocaleTimeString()})` : "";
  return `its server does not answer${when}: ${health.error ?? "no answer"}`;
}

// ---------------- running a task on a custom model ----------------

/** The folder the agent keeps its settings and conversations in for custom models: Switchyard's, never the user's. */
export const harnessHome = (harness: "claude" | "codex") => join(HOME, "custom", harness);

/**
 * The context window an agent is told about when the server does not say. Claude Code takes an
 * unknown model for one with a million tokens and would only compact far too late; Codex's own
 * instructions and tools alone take some twenty thousand.
 */
export const DEFAULT_WINDOW = 65_536;

/**
 * How to start the agent that runs a custom model's task: the same adapter Switchyard starts that
 * agent with (agents.<harness>.command overrides it here too), with the server, the model and the
 * key in its environment. Neither adapter is told anything through the user's own settings files.
 */
export function customLaunch(config: Config, id: string, chosenModel?: string): Launch | { error: string } {
  const model = config.custom_models?.[id];
  if (!model) return { error: `The custom model "${id}" is no longer in the settings.` };
  const name = chosenModel?.trim() || model.model;
  if (!name) return { error: "No model is chosen for it. Choose one in Settings > Custom models." };
  const harness = harnessOf(model);
  const fallback: AgentConfig = { enabled: true, label: harness, description: "", kinds: [], never: [], options: {}, permissions: "ask" };
  const base = resolveLaunch(harness, config.agents[harness]?.custom ? fallback : config.agents[harness] ?? fallback);
  if ("error" in base) return { error: `It runs through ${harness === "claude" ? "Claude Code" : "Codex"}, whose adapter is not available: ${base.error}` };
  // A key given for another server than the one the address now leads to is not sent there.
  if (keyMoved(id, model.base_url)) return { error: "Its address now leads to another server than the one its API key was given for, so the key was not sent. Type the key again in Settings > Custom models." };
  const key = keyFor(id, model.base_url);
  // A key that is stored but could not be opened (keysReady not done, or Windows' data protection
  // failing) is not replaced by none: the server would be asked without it, or with a stand-in.
  if (!key && storedRaw()[id]) return { error: "Its key could not be opened just now. Try again in a moment." };
  const root = serverRoot(model.base_url);
  const home = harnessHome(harness);
  if (!existsSync(home)) mkdirSync(home, { recursive: true });
  if (harness === "claude") {
    const env = claudeEnv(root, name, key, model.context_window, home);
    // The same settings again as the session's own, which rank above a project's .claude/settings.json.
    // The key stays in the environment only.
    const { ANTHROPIC_AUTH_TOKEN: _token, CLAUDE_CONFIG_DIR: _home, ...settings } = env;
    return { ...base, env: { ...base.env, ...env }, sessionMeta: { claudeCode: { options: { settings: { env: settings } } } } };
  }
  return { ...base, env: { ...base.env, ...codexEnv(root, name, key, model.context_window, home, model.label) } };
}

/** Claude Code pointed at a server with Anthropic's Messages API. */
export function claudeEnv(root: string, model: string, key: string | undefined, contextWindow: number, home: string): Record<string, string> {
  const window = contextWindow || DEFAULT_WINDOW;
  return {
    // Its own settings folder: the user's sign-in, settings, hooks and history stay out of it, and
    // its conversations are not counted as use of the user's Claude plan.
    CLAUDE_CONFIG_DIR: home,
    // Claude Code adds /v1/messages itself.
    ANTHROPIC_BASE_URL: root,
    // Sent as the bearer token; it comes before a claude.ai sign-in. Local servers take any token.
    ANTHROPIC_AUTH_TOKEN: key || "switchyard-local",
    // The commands, hooks and MCP servers it starts do not get the key (Claude Code's documented
    // scrub of credentials from its subprocesses' environment).
    CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
    // A key in the user's own environment would otherwise be sent to this server.
    ANTHROPIC_API_KEY: "",
    ANTHROPIC_MODEL: model,
    // Claude Code picks models by role (a fast one for small jobs, others for sub-agents); every role is this one.
    ANTHROPIC_DEFAULT_OPUS_MODEL: model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
    CLAUDE_CODE_SUBAGENT_MODEL: model,
    ANTHROPIC_CUSTOM_MODEL_OPTION: model,
    // It compacts the conversation before it outgrows the model, which is usually far smaller than Claude's.
    CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(window),
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(Math.min(32_000, Math.max(4096, Math.floor(window / 4)))),
    // Nothing goes to Anthropic, and nothing a local server may refuse is sent: no telemetry, error
    // reports or update checks, no experimental request headers, no attribution line that defeats caching.
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1",
    CLAUDE_CODE_ATTRIBUTION_HEADER: "0",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    DISABLE_AUTOUPDATER: "1",
  };
}

/**
 * Codex pointed at a server with OpenAI's API. codex-acp takes no settings on its command line; it
 * reads a provider from MODEL_PROVIDER and the settings as JSON from CODEX_CONFIG, and hands them to
 * Codex. Codex speaks only the Responses API (/v1/responses) to a provider now.
 */
export function codexEnv(root: string, model: string, key: string | undefined, contextWindow: number, home: string, label: string): Record<string, string> {
  const settings = {
    model,
    model_context_window: contextWindow || DEFAULT_WINDOW,
    model_providers: {
      switchyard: {
        name: label || "Custom model",
        base_url: `${root}/v1`,
        wire_api: "responses",
        env_key: "SWITCHYARD_MODEL_KEY",
        // Never the user's ChatGPT sign-in, whatever address the server has.
        requires_openai_auth: false,
      },
    },
    // Codex reads the key from its own environment; the commands it runs do not get it, whatever
    // else they inherit (its default leaves out names with KEY in them too; this holds even if that changes).
    shell_environment_policy: { exclude: ["SWITCHYARD_MODEL_KEY"] },
  };
  return {
    // Its own settings folder: the user's sign-in, config.toml and history stay out of it.
    CODEX_HOME: home,
    MODEL_PROVIDER: "switchyard",
    CODEX_CONFIG: JSON.stringify(settings),
    // codex-acp counts an empty key as not signed in; a local server takes any.
    SWITCHYARD_MODEL_KEY: key || "switchyard-local",
  };
}

/**
 * How to start an agent: a custom model's through its harness, any other as config.ts finds it.
 * `chosenModel` is the model a task asked for, for a custom model with more than one.
 */
export function agentLaunch(config: Config, id: string, agent: AgentConfig, chosenModel?: string): Launch | { error: string } {
  const launch = agent.custom ? customLaunch(config, agent.custom, chosenModel) : resolveLaunch(id, agent);
  if ("error" in launch || !runsClaudeCode(config, id, agent, launch) || !managesClaudeUpdates(config.updates)) return launch;
  // Where Switchyard keeps Claude Code current, the Claude Code it starts does not update itself:
  // its updater would install a release out for an hour, past the wait (src/toolchain.ts). This
  // holds for every start, a task's, a helper job's or a custom model's, so it is said here once.
  return { ...launch, env: { ...launch.env, ...claudeUpdateEnv(config.updates) } };
}

/** Whether a launch runs Claude Code: the Claude agent, a custom model run through it, or another entry started with Claude's adapter. */
function runsClaudeCode(config: Config, id: string, agent: AgentConfig, launch: Launch): boolean {
  if (agent.custom) {
    const model = config.custom_models?.[agent.custom];
    return Boolean(model) && harnessOf(model!) === "claude";
  }
  return id === "claude" || /claude-(?:agent|code)-acp/i.test([launch.cmd, ...launch.args].join(" "));
}

// ---------------- picking a custom model by name ----------------

export interface Target {
  id: string;
  model: string;
  config: CustomModelConfig;
}

/**
 * Finds the custom model a name means: "<id>", "<id>/<model>", its label, or the name of a model
 * one of them offers. Without a name, the first enabled one whose server answers.
 */
export function findTarget(config: Config, name: string | undefined, health?: (id: string) => Health): Target {
  const all = Object.entries(config.custom_models ?? {});
  const enabled = all.filter(([, model]) => model.enabled);
  if (!all.length) throw new CustomModelError("No custom model is set up. Add one in Settings > Custom models.");
  const wanted = name?.trim();
  if (!wanted) {
    const up = enabled.find(([id, model]) => model.model && health?.(id).state !== "down") ?? enabled.find(([, model]) => model.model);
    if (!up) throw new CustomModelError("No custom model is turned on. Turn one on in Settings > Custom models.");
    return { id: up[0], model: up[1].model, config: up[1] };
  }
  const lower = wanted.toLowerCase();
  const slash = wanted.indexOf("/");
  if (slash > 0) {
    const id = wanted.slice(0, slash).toLowerCase();
    const model = config.custom_models?.[id];
    if (model) return { id, model: wanted.slice(slash + 1), config: model };
  }
  const byId = all.find(([id, model]) => id === lower || model.label.toLowerCase() === lower);
  if (byId) return { id: byId[0], model: byId[1].model, config: byId[1] };
  const byModel = enabled.find(([, model]) => model.models.some((m) => m.toLowerCase() === lower)) ?? all.find(([, model]) => model.models.some((m) => m.toLowerCase() === lower));
  if (byModel) return { id: byModel[0], model: byModel[1].models.find((m) => m.toLowerCase() === lower)!, config: byModel[1] };
  throw new CustomModelError(`No custom model is called "${wanted}". Set up: ${all.map(([id, model]) => `${id} (${model.models.join(", ") || "no model chosen"})`).join("; ")}.`);
}

/**
 * How much a question to one of the user's own models may be, by who asks. The app keeps the
 * generous limits. Anyone else (a worker's token, or a program that holds the daemon's) gets a
 * shorter question and a shorter answer: each one occupies the user's model server, and a
 * question that a long answer is asked for can keep it busy for minutes.
 */
export const ASK_LIMITS = {
  app: { prompt: 100_000, system: 20_000, maxTokens: 32_000 },
  other: { prompt: 40_000, system: 8_000, maxTokens: 4_096 },
} as const;

/**
 * A question to a custom model (/custom-models/ask) as it is sent: the model it names, the prompt,
 * the instructions and how long an answer may be. The app's are cut to its limits as before; a
 * question from anyone else that is too long is refused, so it is not answered from half of it.
 */
export function askRequest(body: { model?: unknown; prompt?: unknown; system?: unknown; maxTokens?: unknown }, fromApp: boolean): { model: string | undefined; prompt: string; system: string | undefined; maxTokens: number } {
  const limits = fromApp ? ASK_LIMITS.app : ASK_LIMITS.other;
  const prompt = String(body.prompt ?? "");
  const system = typeof body.system === "string" && body.system.trim() ? body.system : undefined;
  if (!fromApp && prompt.length > limits.prompt) throw new CustomModelError(`A question from an agent or a program may be at most ${limits.prompt.toLocaleString("en-US")} characters long. Make it shorter.`);
  if (!fromApp && system && system.length > limits.system) throw new CustomModelError(`The instructions with a question from an agent or a program may be at most ${limits.system.toLocaleString("en-US")} characters long.`);
  return {
    model: typeof body.model === "string" ? body.model : undefined,
    prompt: prompt.slice(0, limits.prompt),
    system: system?.slice(0, limits.system),
    maxTokens: Math.min(Math.max(Math.round(Number(body.maxTokens) || 2048), 16), limits.maxTokens),
  };
}

/**
 * The model of the user's list that a name means: the one the server is set to use, or one of the
 * others the user chose, in the list's own spelling. Undefined for any other name.
 */
export function listedModel(config: CustomModelConfig, name: string): string | undefined {
  const lower = name.trim().toLowerCase();
  return [config.model, ...config.models].find((listed) => listed && listed.toLowerCase() === lower);
}

/**
 * Refuses a model the user did not list for this server. "<id>/<model>" names any model the server
 * serves, and a paid one (OpenRouter, a cloud API with a key) bills the user's key for whichever is
 * asked: an agent or a program that holds the token may use only the models the user chose in
 * Settings > Custom models. The app may name any, as the user does there.
 */
export function mustBeListed(config: CustomModelConfig, name: string): string {
  const listed = listedModel(config, name);
  if (listed) return listed;
  const offered = [...new Set([config.model, ...config.models].filter(Boolean))];
  throw new CustomModelError(`"${name}" is not one of the models chosen for ${config.label}. Use ${offered.length ? offered.join(", ") : "the one set in Settings > Custom models"}.`);
}

/**
 * Sends one prompt to a custom model and returns its answer. `listedOnly`: the question is not
 * from the app, so it may name only a model on the user's list (mustBeListed).
 */
export async function askModel(config: Config, name: string | undefined, prompt: string, options: CompleteOptions & { health?: (id: string) => Health; listedOnly?: boolean } = {}): Promise<Completion & { id: string; model: string; label: string }> {
  const text = prompt.trim();
  if (!text) throw new CustomModelError("Write a question.");
  const found = findTarget(config, name, options.health);
  const target = options.listedOnly ? { ...found, model: mustBeListed(found.config, found.model) } : found;
  if (!target.config.enabled) throw new CustomModelError(`${target.config.label} is turned off. Turn it on in Settings > Custom models.`);
  await keysReady().catch(() => {});
  const answer = await complete({ api: target.config.api, base_url: target.config.base_url, key: keyFor(target.id, target.config.base_url) }, target.model, text.slice(0, 100_000), options);
  return { ...answer, id: target.id, model: target.model, label: target.config.label };
}

// ---------------- managing the endpoints ----------------

/** What a window is shown about one custom model: everything but the key, which is masked. */
export function describe(config: Config, health: CustomHealth) {
  return Object.entries(config.custom_models ?? {}).map(([id, model]) => {
    const status = health.get(id);
    return {
      id, ...model,
      base_url: maskUrl(model.base_url),
      harnessUsed: harnessOf(model),
      key: maskKey(keyFor(id)),
      health: status,
      unavailableReason: model.enabled ? unavailableReason(model, status) ?? null : null,
    };
  });
}

/** A name for a new endpoint, made from its label: lowercase letters, digits and dashes, not taken. */
export function newId(label: string, taken: (id: string) => boolean): string {
  const base = label.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30) || "model";
  let id = /^[a-z]/.test(base) ? base : `m-${base}`;
  for (let n = 2; taken(id); n++) id = `${base}-${n}`;
  return id;
}

/** Checks what the form sent and returns the endpoint as it will be stored. Throws with a sentence about the first problem. */
export function readForm(body: any, existing?: CustomModelConfig): CustomModelConfig {
  const label = String(body?.label ?? existing?.label ?? "").trim().slice(0, 60);
  if (!label) throw new CustomModelError("Give it a name.");
  const api = String(body?.api ?? existing?.api ?? "");
  if (!["openai", "anthropic", "ollama"].includes(api)) throw new CustomModelError("Choose the kind of API the server speaks.");
  const base = unmasked(String(body?.base_url ?? existing?.base_url ?? "").trim().replace(/\/+$/, ""), existing?.base_url);
  if (!/^https?:\/\/[^\s/]+[^\s]*$/.test(base)) throw new CustomModelError("The address must start with http:// or https://, for example http://localhost:11434.");
  const model = String(body?.model ?? existing?.model ?? "").trim();
  if (!model) throw new CustomModelError("Choose the model to use, or type its name.");
  if (/[\s"']/.test(model)) throw new CustomModelError("A model's name has no spaces or quotes.");
  const models = [...new Set([model, ...(Array.isArray(body?.models) ? body.models : existing?.models ?? []).map((m: unknown) => String(m).trim()).filter((m: string) => m && !/[\s"']/.test(m))])].slice(0, 50);
  const window = Number(body?.context_window ?? existing?.context_window ?? 0);
  if (!Number.isFinite(window) || window < 0) throw new CustomModelError("The context window is a number of tokens, or 0 when unknown.");
  const harness = String(body?.harness ?? existing?.harness ?? "auto");
  if (!["auto", "claude", "codex"].includes(harness)) throw new CustomModelError("Choose which agent runs its tasks.");
  if (harness === "claude" && api === "openai") throw new CustomModelError("Claude Code needs a server with Anthropic's API. Choose Codex for an OpenAI-compatible server, or Automatic.");
  if (harness === "codex" && api === "anthropic") throw new CustomModelError("Codex needs a server with OpenAI's API. Choose Claude Code for an Anthropic-compatible server, or Automatic.");
  const kinds = (value: unknown, fallback: string[]) => (Array.isArray(value) ? [...new Set(value.map((k) => String(k).trim().toLowerCase()).filter(Boolean))] : fallback);
  return {
    enabled: typeof body?.enabled === "boolean" ? body.enabled : existing?.enabled ?? true,
    label,
    description: String(body?.description ?? existing?.description ?? "").trim().slice(0, 400),
    api: api as CustomModelConfig["api"],
    base_url: base,
    model,
    models,
    context_window: Math.round(window),
    harness: harness as CustomModelConfig["harness"],
    kinds: kinds(body?.kinds, existing?.kinds ?? []),
    never: kinds(body?.never, existing?.never ?? []),
    permissions: body?.permissions === "allow" || body?.permissions === "ask" ? body.permissions : existing?.permissions ?? "ask",
    options: existing?.options ?? {},
  };
}

/** The endpoint a test from the form talks to: the form's address and key, or the stored key when the form left it alone. */
export function formEndpoint(body: any, stored?: CustomModelConfig, storedId?: string): Endpoint {
  const api = String(body?.api ?? stored?.api ?? "openai");
  const base = unmasked(String(body?.base_url ?? stored?.base_url ?? "").trim().replace(/\/+$/, ""), stored?.base_url);
  if (!/^https?:\/\/\S+$/.test(base)) throw new CustomModelError("The address must start with http:// or https://, for example http://localhost:11434.");
  if (!["openai", "anthropic", "ollama"].includes(api)) throw new CustomModelError("Choose the kind of API the server speaks.");
  const typed = typeof body?.apiKey === "string" ? body.apiKey.trim() : "";
  // The stored key goes only to the stored server: a test against an address typed in its place
  // (the key's owner may not run it) is sent the key typed with it, or none.
  const sameServer = Boolean(stored) && base === stored!.base_url.trim().replace(/\/+$/, "");
  const key = body?.clearKey ? undefined : typed || (storedId && sameServer ? keyFor(storedId, base) : undefined);
  return { api: api as Endpoint["api"], base_url: base, key };
}
