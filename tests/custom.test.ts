// Custom models (src/custom.ts) against small fake model servers: one speaking OpenAI's API, one
// Anthropic's, one Ollama's. Listing, testing and asking go to them for real; tasks run through
// tests/fake-agent.ts standing in for Claude Code's and Codex's adapters, which say what they were
// started with. The last part runs a real daemon in a home folder of its own.
import "./home";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as config from "../src/config";
import type { AgentConfig, Config, CustomModelConfig } from "../src/config";
import { CustomHealth, KEYS_PATH, agentLaunch, askModel, dpapiRunner, claudeEnv, codexEnv, customLaunch, describe as describeModels, findTarget, forgetMovedKeys, formEndpoint, keyFor, keysReady, listModels, maskKey, maskUrl, readForm, serverRoot, setKey, testEndpoint } from "../src/custom";
import { Hub, RoutingError } from "../src/hub";
import { Jarvis, parseBrainText } from "../src/jarvis";
import { redact } from "../src/reportkit";
import type { Task } from "../src/types";

setDefaultTimeout(180_000);
const ROOT = join(import.meta.dir, "..");
const FAKE = [process.execPath, join(import.meta.dir, "fake-agent.ts")];
const KEY = "sk-test-0123456789abcdef";

// ---------------- the fake servers ----------------

interface FakeOptions {
  models: string[];
  /** Which APIs it speaks. */
  openai?: boolean;
  responses?: boolean;
  messages?: boolean;
  ollama?: boolean;
  key?: string;
  reply?: string;
}

function fakeServer(options: FakeOptions) {
  const requests: { method: string; path: string; auth: string | null; xKey: string | null; body: any }[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const body: any = req.method === "POST" ? await req.json().catch(() => ({})) : undefined;
      const auth = req.headers.get("authorization");
      const xKey = req.headers.get("x-api-key");
      requests.push({ method: req.method, path, auth, xKey, body });
      if (options.key && auth !== `Bearer ${options.key}` && xKey !== options.key) return Response.json({ error: { message: "invalid api key" } }, { status: 401 });
      const known = (model: unknown) => options.models.includes(String(model));
      const missing = (model: unknown) => Response.json({ error: { message: `model '${model}' not found` } }, { status: 404 });
      const reply = options.reply ?? "ready";
      if (path === "/v1/models" && req.method === "GET" && (options.openai || options.messages)) return Response.json({ object: "list", data: options.models.map((id) => ({ id, object: "model", max_model_len: 131072 })) });
      if (path === "/v1/chat/completions" && options.openai) return known(body.model) ? Response.json({ choices: [{ message: { role: "assistant", content: reply } }] }) : missing(body.model);
      if (path === "/v1/responses" && options.responses) return known(body.model) ? Response.json({ output: [{ type: "message", content: [{ type: "output_text", text: reply }] }] }) : missing(body.model);
      if (path === "/v1/messages" && options.messages) return known(body.model) ? Response.json({ type: "message", content: [{ type: "text", text: reply }] }) : missing(body.model);
      if (path === "/api/tags" && options.ollama) return Response.json({ models: options.models.map((name) => ({ name, model: name, details: { family: "qwen3" } })) });
      if (path === "/api/show" && options.ollama) return Response.json({ model_info: { "general.architecture": "qwen3", "qwen3.context_length": 40960 } });
      if (path === "/api/chat" && options.ollama) return known(body.model) ? Response.json({ message: { role: "assistant", content: reply }, done: true }) : missing(body.model);
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, port: server.port, requests, stop: () => server.stop(true) };
}

/** An address where nothing listens: a server's, just stopped. */
function deadAddress(): string {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const url = `http://127.0.0.1:${server.port}`;
  server.stop(true);
  return url;
}

const openai = fakeServer({ models: ["qwen3-coder:30b", "llama3.1:8b"], openai: true, responses: true, key: KEY });
const chatOnly = fakeServer({ models: ["old-model"], openai: true });
const anthropic = fakeServer({ models: ["glm-4.6"], messages: true });
const ollama = fakeServer({ models: ["qwen3-coder:30b", "gpt-oss:20b"], ollama: true, openai: true, messages: true });
afterAll(() => [openai, chatOnly, anthropic, ollama].forEach((s) => s.stop()));

const model = (over: Partial<CustomModelConfig>): CustomModelConfig => ({
  enabled: true, label: "Local", description: "", api: "openai", base_url: openai.url, model: "qwen3-coder:30b", models: ["qwen3-coder:30b"],
  context_window: 0, harness: "auto", kinds: [], never: [], permissions: "allow", options: {}, ...over,
});

// ---------------- talking to a server ----------------

describe("a server's models and a test question", () => {
  test("an OpenAI-compatible server: its models, a reply, and the Responses API Codex needs", async () => {
    const result = await testEndpoint({ api: "openai", base_url: `${openai.url}/v1`, key: KEY }, "qwen3-coder:30b", { harness: "codex" });
    expect(result).toMatchObject({ ok: true, reachable: true, models: ["qwen3-coder:30b", "llama3.1:8b"], model: "qwen3-coder:30b", reply: "ready", contextWindow: 131072, harness: { name: "codex", path: "/v1/responses", ok: true } });
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    // The key goes as a bearer token, and a base address ending in /v1 is not doubled.
    expect(openai.requests.filter((r) => r.path === "/v1/models").at(-1)?.auth).toBe(`Bearer ${KEY}`);
    expect(openai.requests.some((r) => r.path.includes("/v1/v1"))).toBe(false);
  });

  test("an Anthropic-compatible server is asked where Claude Code will ask it", async () => {
    const result = await testEndpoint({ api: "anthropic", base_url: anthropic.url }, "glm-4.6", { harness: "claude" });
    expect(result).toMatchObject({ ok: true, models: ["glm-4.6"], reply: "ready", harness: { name: "claude", path: "/v1/messages", ok: true } });
    expect(anthropic.requests.find((r) => r.path === "/v1/messages")?.body.max_tokens).toBeGreaterThan(0);
  });

  test("Ollama: its own model list, the model's context window, and Anthropic's API for Claude Code", async () => {
    const result = await testEndpoint({ api: "ollama", base_url: ollama.url }, "qwen3-coder:30b", { harness: "claude" });
    expect(result).toMatchObject({ ok: true, models: ["qwen3-coder:30b", "gpt-oss:20b"], contextWindow: 40960, reply: "ready", harness: { ok: true } });
    expect(ollama.requests.map((r) => r.path)).toEqual(expect.arrayContaining(["/api/tags", "/api/show", "/api/chat", "/v1/messages"]));
  });

  test("a server that is not running is said so in plain words", async () => {
    const result = await testEndpoint({ api: "openai", base_url: deadAddress() }, "x");
    expect(result.ok).toBe(false);
    expect(result.reachable).toBe(false);
    expect(result.error).toMatch(/^Nothing answered at 127\.0\.0\.1:\d+\. Is the model server running/);
  });

  test("a missing or wrong key is refused with a pointer to the key, and the key is never in the message", async () => {
    const none = await testEndpoint({ api: "openai", base_url: openai.url }, "qwen3-coder:30b");
    expect(none.error).toContain("it needs an API key");
    const wrong = await testEndpoint({ api: "openai", base_url: openai.url, key: "sk-wrong-key-000000000" }, "qwen3-coder:30b");
    expect(wrong.error).toContain("check the API key");
    expect(wrong.error).not.toContain("sk-wrong");
  });

  test("a server without the API the agent needs says which servers have it", async () => {
    const result = await testEndpoint({ api: "openai", base_url: chatOnly.url }, "old-model", { harness: "codex" });
    expect(result).toMatchObject({ ok: false, reachable: true, reply: "ready", step: "harness" });
    expect(result.error).toContain("/v1/responses");
    expect(result.error).toContain("Ollama 0.13.3 or later");
  });

  test("a model the server does not have", async () => {
    const result = await testEndpoint({ api: "anthropic", base_url: anthropic.url }, "no-such-model");
    expect(result).toMatchObject({ ok: false, reachable: true, step: "completion" });
    expect(result.error).toContain('does not have the model "no-such-model"');
  });

  test("a redirect is reported, not followed: the key never reaches the address it points to", async () => {
    const elsewhere = fakeServer({ models: ["glm-4.6"], messages: true, openai: true });
    const first = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => new Response(null, { status: 302, headers: { location: `${elsewhere.url}${new URL(req.url).pathname}` } }) });
    try {
      for (const api of ["anthropic", "openai"] as const) {
        const endpoint = { api, base_url: `http://127.0.0.1:${first.port}`, key: KEY };
        await expect(listModels(endpoint)).rejects.toThrow(/another address \(HTTP 302 to http:\/\/127\.0\.0\.1:\d+\)/);
        const tried = await testEndpoint(endpoint, "glm-4.6", { harness: api === "anthropic" ? "claude" : "codex" });
        expect(tried.ok).toBe(false);
        expect(tried.error).not.toContain(KEY);
      }
      expect(elsewhere.requests).toEqual([]);
    } finally {
      first.stop(true);
      elsewhere.stop();
    }
  });

  test("listing only, and the address form each API uses", async () => {
    expect((await listModels({ api: "ollama", base_url: `${ollama.url}/` })).models.map((m) => m.id)).toEqual(["qwen3-coder:30b", "gpt-oss:20b"]);
    expect(serverRoot("http://home:11434/v1/")).toBe("http://home:11434");
    expect(serverRoot("https://host/api/v1")).toBe("https://host/api");
  });
});

// ---------------- keys and settings ----------------

describe("settings and keys", () => {
  let before = "";
  beforeAll(() => {
    config.loadConfig();
    before = readFileSync(config.CONFIG_PATH, "utf8");
  });
  afterAll(async () => {
    writeFileSync(config.CONFIG_PATH, before);
    await setKey("homelab", undefined);
  });

  test("a custom model is saved in config.toml, joins the roster, and its key is kept elsewhere", async () => {
    const loaded = config.loadConfig();
    loaded.custom_models = { homelab: model({ label: "Homelab Qwen", base_url: "http://home:11434/v1", models: ["qwen3-coder:30b", "llama3.1:8b"], kinds: ["docs"] }) };
    const saved = config.saveConfig(config.withCustomModels(loaded));
    await setKey("homelab", KEY);
    expect(saved.custom_models?.homelab).toMatchObject({ label: "Homelab Qwen", base_url: "http://home:11434/v1", models: ["qwen3-coder:30b", "llama3.1:8b"], kinds: ["docs"] });
    expect(saved.agents.homelab).toMatchObject({ custom: "homelab", label: "Homelab Qwen", kinds: ["docs"], enabled: true });
    const toml = readFileSync(config.CONFIG_PATH, "utf8");
    expect(toml).toContain("[custom_models.homelab]");
    expect(toml).not.toContain("[agents.homelab]");
    expect(toml).not.toContain(KEY);
    // Sealed with DPAPI for this user: the file alone gives nothing away.
    const file = readFileSync(KEYS_PATH(), "utf8");
    if (process.platform === "win32") {
      expect(file).not.toContain(KEY);
      expect(JSON.parse(file).homelab).toStartWith("dpapi:");
    } else expect(JSON.parse(file).homelab).toBe(KEY);
    expect(keyFor("homelab")).toBe(KEY);
    expect(maskKey(KEY)).toBe("••••cdef");
    expect(maskKey("short")).toBe("••••");
    // Loading what was saved gives the same, and adding the roster entries twice changes nothing.
    expect(config.loadConfig()).toEqual(saved);
    expect(config.withCustomModels(saved)).toEqual(saved);
  });

  test("a key stored in the clear before is sealed when the keys are read, and one that cannot be opened counts as none", async () => {
    writeFileSync(KEYS_PATH(), JSON.stringify({ old: KEY, broken: "dpapi:bm90IHNlYWxlZA==" }));
    await keysReady();
    expect(keyFor("old")).toBe(KEY);
    expect(keyFor("broken")).toBeUndefined();
    if (process.platform === "win32") expect(readFileSync(KEYS_PATH(), "utf8")).not.toContain(KEY);
    await setKey("old", undefined);
    expect(keyFor("old")).toBeUndefined();
    // The one that could not be opened is kept as it was stored, not dropped from the file.
    expect(JSON.parse(readFileSync(KEYS_PATH(), "utf8")).broken).toBe("dpapi:bm90IHNlYWxlZA==");
    await setKey("broken", undefined);
    await setKey("homelab", KEY);
  });

  test("when DPAPI fails, saving another key keeps every stored key, and it is tried twice", async () => {
    await setKey("homelab", KEY);
    await setKey("second", "sk-second-0123456789");
    const stored = readFileSync(KEYS_PATH(), "utf8");
    const real = dpapiRunner.run;
    const calls: string[] = [];
    try {
      // PowerShell fails for every opening: the keys cannot be read, which is not the same as there being none.
      dpapiRunner.run = async (direction, texts) => {
        calls.push(direction);
        return direction === "open" ? undefined : real(direction, texts);
      };
      // Another process wrote the file, so the keys must be opened again. A line more makes it look
      // changed even when it is written within the same tick of the file's clock as the last save.
      writeFileSync(KEYS_PATH(), `${stored}\n`);
      await setKey("third", "sk-third-0123456789");
      expect(calls.filter((c) => c === "open").length).toBeGreaterThanOrEqual(2);
      const after = JSON.parse(readFileSync(KEYS_PATH(), "utf8"));
      const before = JSON.parse(stored);
      expect(after.homelab).toBe(before.homelab);
      expect(after.second).toBe(before.second);
      expect(after.third).toBeString();
      if (process.platform === "win32") expect(after.third).toStartWith("dpapi:");
    } finally {
      dpapiRunner.run = real;
    }
    await keysReady();
    expect(keyFor("homelab")).toBe(KEY);
    expect(keyFor("second")).toBe("sk-second-0123456789");
    expect(keyFor("third")).toBe("sk-third-0123456789");
    // Failing once only: the second try works.
    let failures = 1;
    try {
      dpapiRunner.run = async (direction, texts) => (failures-- > 0 ? undefined : real(direction, texts));
      await setKey("third", undefined);
      await setKey("fourth", "sk-fourth-0123456789");
      expect(keyFor("fourth")).toBe("sk-fourth-0123456789");
    } finally {
      dpapiRunner.run = real;
    }
    await setKey("second", undefined);
    await setKey("fourth", undefined);
  });

  test.if(process.platform === "win32")("a key that cannot be sealed is not saved, and never in the clear", async () => {
    await setKey("homelab", KEY);
    const stored = readFileSync(KEYS_PATH(), "utf8");
    const real = dpapiRunner.run;
    try {
      dpapiRunner.run = async (direction, texts) => (direction === "seal" ? undefined : real(direction, texts));
      await expect(setKey("plain", "sk-plain-0123456789")).rejects.toThrow(/could not be sealed/);
      dpapiRunner.run = async (direction, texts) => (direction === "seal" ? texts.map(() => null) : real(direction, texts));
      await expect(setKey("plain", "sk-plain-0123456789")).rejects.toThrow(/could not be sealed/);
    } finally {
      dpapiRunner.run = real;
    }
    expect(readFileSync(KEYS_PATH(), "utf8")).toBe(stored);
    expect(readFileSync(KEYS_PATH(), "utf8")).not.toContain("sk-plain");
  });

  test("keys saved at the same time are all kept", async () => {
    const ids = ["one", "two", "three", "four"];
    await Promise.all(ids.map((id) => setKey(id, `sk-${id}-0123456789abcd`)));
    const file = JSON.parse(readFileSync(KEYS_PATH(), "utf8"));
    for (const id of ids) {
      expect(file[id]).toBeString();
      expect(keyFor(id)).toBe(`sk-${id}-0123456789abcd`);
    }
    await Promise.all(ids.map((id) => setKey(id, undefined)));
    const after = JSON.parse(readFileSync(KEYS_PATH(), "utf8"));
    for (const id of ids) expect(after[id]).toBeUndefined();
    expect(keyFor("homelab")).toBe(KEY);
  });

  test("an address with a password is masked for the window, and the masked one sent back means the stored one", () => {
    const stored = model({ base_url: "https://me:s3cret-pass@models.example.com/v1?api_key=abcdef123456" });
    const shown = maskUrl(stored.base_url);
    expect(shown).not.toContain("s3cret-pass");
    expect(shown).not.toContain("abcdef123456");
    expect(shown).toContain("models.example.com");
    expect(readForm({ label: "Box", api: "openai", base_url: shown, model: "m" }, stored).base_url).toBe(stored.base_url);
    expect(formEndpoint({ base_url: shown }, stored).base_url).toBe(stored.base_url);
    // A token alone before the host, and any value in the query, are masked too; the masked form still means the stored one.
    for (const address of ["https://ghp_abcdefghijklmnop0123@models.example.com/v1", "http://home:11434/v1?key=plainvalue42", "http://home:11434/v1?token=t0k3nvalue&x=1", "http://home:11434/v1?api_key=abc"]) {
      const masked = maskUrl(address);
      expect(masked).not.toMatch(/ghp_abcdefghijklmnop0123|plainvalue42|t0k3nvalue|=abc\b/);
      expect(masked).toContain("[redacted]");
      expect(readForm({ label: "Box", api: "openai", base_url: masked, model: "m" }, model({ base_url: address })).base_url).toBe(address);
    }
    expect(maskUrl("http://home:11434/v1")).toBe("http://home:11434/v1");
    expect(maskUrl("https://me:pw-1234@h.example/v1")).toBe("https://me:[redacted]@h.example/v1");
    // A new address typed in is taken as typed.
    expect(readForm({ label: "Box", api: "openai", base_url: "http://other:8080", model: "m" }, stored).base_url).toBe("http://other:8080");
    const health = new CustomHealth(() => ({}));
    const listed = describeModels({ ...config.loadConfig(), custom_models: { box: stored } }, health);
    expect(listed[0]!.base_url).toBe(shown);
  });

  test("the stored key goes only to the stored server, and a password with an @ is masked whole (0.22 audit)", async () => {
    await setKey("homelab", KEY, "http://home:11434/v1");
    const stored = model({ base_url: "http://home:11434/v1" });
    expect(formEndpoint({ base_url: "http://home:11434/v1" }, stored, "homelab").key).toBe(KEY);
    // An address typed in its place is not sent the stored key; one typed with it is.
    expect(formEndpoint({ base_url: "http://attacker.example:80/v1" }, stored, "homelab").key).toBeUndefined();
    expect(formEndpoint({ base_url: "http://other:1/v1", apiKey: "sk-typed" }, stored, "homelab").key).toBe("sk-typed");
    // A password that holds an "@": nothing of it shows.
    expect(maskUrl("https://me:p@ss-w0rd-tail@models.example.com/v1")).toBe("https://me:[redacted]@models.example.com/v1");
    expect(maskUrl("https://tok@en-tail-1234@models.example.com/v1")).toBe("https://[redacted]@models.example.com/v1");
  });

  test("a masked address that is edited keeps the stored password on the same server, and never saves \"[redacted]\" (0.22 audit)", () => {
    const stored = model({ base_url: "https://me:p@ss-9@models.example.com/v1?api_key=abcdef123456&x=1" });
    const shown = maskUrl(stored.base_url);
    // A new path on the same server: the stored password and key are put back.
    const edited = shown.replace("/v1?", "/v2?");
    expect(readForm({ label: "Box", api: "openai", base_url: edited, model: "m" }, stored).base_url).toBe("https://me:p@ss-9@models.example.com/v2?api_key=abcdef123456&x=1");
    // Another server: they are not carried over, and nothing hidden is saved.
    expect(() => readForm({ label: "Box", api: "openai", base_url: shown.replace("models.example.com", "evil.example"), model: "m" }, stored)).toThrow(/address changed/);
    expect(() => formEndpoint({ base_url: shown.replace("models.example.com", "evil.example") }, stored, "box")).toThrow(/address changed/);
    // A query value it never had, or no stored address at all: typed again.
    expect(() => readForm({ label: "Box", api: "openai", base_url: `${shown}&new=[redacted]`, model: "m" }, stored)).toThrow(/Type the whole address again/);
    expect(() => readForm({ label: "Box", api: "openai", base_url: "https://me:[redacted]@h.example/v1", model: "m" })).toThrow(/Type the whole address again/);
  });

  test("a custom model's key is hidden wherever text is redacted, whatever it looks like (0.23.1 review)", async () => {
    const odd = "Qz8mRt2vLp9wXc4nHb";
    await setKey("plainkey", odd);
    await keysReady();
    expect(redact(`the agent printed ${odd} in its output`)).toBe("the agent printed [redacted] in its output");
    expect(redact(`ANTHROPIC_AUTH_TOKEN was ${odd}.`)).not.toContain(odd);
    await setKey("plainkey", undefined);
    expect(redact(`gone: ${odd}`)).toBe(`gone: ${odd}`);
  });

  test("an older version's key, stored without its server, goes nowhere until the start binds it", async () => {
    await setKey("legacy", KEY);
    await keysReady();
    // Whatever address the settings have meanwhile (edited by hand before the start, say).
    for (const server of ["http://home:11434", "http://attacker.example:80"]) expect(keyFor("legacy", server)).toBeUndefined();
    // The start binds it to its endpoint's address, and from then on it goes there only.
    expect(await forgetMovedKeys({ legacy: { base_url: "http://home:11434/v1" } })).toEqual([]);
    expect(keyFor("legacy", "http://home:11434")).toBe(KEY);
    expect(keyFor("legacy", "http://attacker.example:80")).toBeUndefined();
    await setKey("legacy", undefined);
  });

  test("a key goes only to the server it was given for, and is taken out when the address moves, however it moved (0.23.1 review)", async () => {
    await setKey("bound", KEY, "http://a.example:8080/v1");
    await keysReady();
    expect(keyFor("bound", "http://a.example:8080")).toBe(KEY);
    expect(keyFor("bound", "HTTP://A.example:8080/v2")).toBe(KEY);
    expect(keyFor("bound", "http://a.example:9090")).toBeUndefined();
    expect(keyFor("bound", "https://a.example:8080")).toBeUndefined();
    const cfg: Config = { ...config.loadConfig(), agents: { claude: { enabled: true, label: "Claude", description: "", kinds: [], never: [], options: {}, permissions: "ask", command: FAKE } }, custom_models: { bound: model({ api: "anthropic", base_url: "http://b.example:8080" }) } };
    // Started before the key was taken out: refused, never sent with the key or a stand-in.
    const launch = customLaunch(cfg, "bound");
    expect("error" in launch && launch.error).toContain("another server");
    // The same server keeps it; another one loses it.
    expect(await forgetMovedKeys({ bound: { base_url: "http://a.example:8080/v9" } })).toEqual([]);
    expect(await forgetMovedKeys({ bound: { base_url: "http://b.example:8080" } })).toEqual(["bound"]);
    expect(keyFor("bound")).toBeUndefined();
    expect(JSON.parse(readFileSync(KEYS_PATH(), "utf8")).bound).toBeUndefined();
    // A key kept before servers were: given for the address it had before the change.
    await setKey("older", KEY);
    expect(await forgetMovedKeys({ older: { base_url: "http://new.example" } }, { older: { base_url: "http://old.example" } })).toEqual(["older"]);
    await setKey("oldest", KEY);
    expect(await forgetMovedKeys({ oldest: { base_url: "http://same.example" } })).toEqual([]);
    expect(JSON.parse(readFileSync(KEYS_PATH(), "utf8")).$servers.oldest).toBe("http://same.example");
    await setKey("oldest", undefined);
  });

  test("a key that is stored but not opened yet is not replaced by none when a task starts (0.22 audit)", async () => {
    await setKey("homelab", KEY, "http://home:11434");
    const cfg: Config = { ...config.loadConfig(), agents: { claude: { enabled: true, label: "Claude", description: "", kinds: [], never: [], options: {}, permissions: "ask", command: FAKE } }, custom_models: { homelab: model({ api: "anthropic", base_url: "http://home:11434" }) } };
    expect(customLaunch(cfg, "homelab")).toMatchObject({ env: { ANTHROPIC_AUTH_TOKEN: KEY } });
    // The keys file changed and is opened again: meanwhile the launch never goes with the stand-in instead of the key.
    const file = readFileSync(KEYS_PATH(), "utf8");
    writeFileSync(KEYS_PATH(), `${file}\n`);
    const early = customLaunch(cfg, "homelab");
    expect("error" in early ? early.error : (early.env!.ANTHROPIC_AUTH_TOKEN)).not.toBe("switchyard-local");
    await keysReady();
    expect(customLaunch(cfg, "homelab")).toMatchObject({ env: { ANTHROPIC_AUTH_TOKEN: KEY } });
  });

  test("routing rules edited on the custom model's roster entry are kept with the custom model", () => {
    const loaded = config.loadConfig();
    loaded.agents.homelab!.kinds = ["docs", "tests"];
    loaded.agents.homelab!.permissions = "ask";
    loaded.default_agent = "homelab";
    const saved = config.saveConfig(loaded);
    expect(saved.custom_models?.homelab).toMatchObject({ kinds: ["docs", "tests"], permissions: "ask" });
    expect(saved.default_agent).toBe("homelab");
  });

  test("a custom model cannot take an agent's name, and a hand-edited entry that cannot work is left out", () => {
    writeFileSync(config.CONFIG_PATH, `${before}\n[custom_models.claude]\nbase_url = "http://x:1"\nmodel = "m"\n[custom_models.broken]\nbase_url = "not an address"\nmodel = "m"\n[custom_models.ok]\napi = "nonsense"\nbase_url = "http://x:1/"\nmodel = "m"\n`);
    const loaded = config.loadConfig();
    expect(Object.keys(loaded.custom_models ?? {})).toEqual(["ok"]);
    expect(loaded.custom_models?.ok).toMatchObject({ api: "openai", base_url: "http://x:1", models: ["m"] });
    expect(loaded.agents.claude?.custom).toBeUndefined();
  });

  test("the form is checked, with a sentence about the first problem", () => {
    expect(() => readForm({ label: "x", api: "openai", base_url: "localhost:11434", model: "m" })).toThrow(/must start with http/);
    expect(() => readForm({ label: "x", api: "openai", base_url: "http://h:1", model: "" })).toThrow(/Choose the model/);
    expect(() => readForm({ label: "x", api: "openai", base_url: "http://h:1", model: "m", harness: "claude" })).toThrow(/Claude Code needs a server with Anthropic's API/);
    expect(readForm({ label: " Box ", api: "ollama", base_url: "http://h:11434/", model: "a", models: ["b", "a", ""], context_window: "8192" })).toMatchObject({ label: "Box", base_url: "http://h:11434", models: ["a", "b"], context_window: 8192, permissions: "ask" });
  });
});

// ---------------- launching the agent that runs it ----------------

describe("the agent that runs a custom model", () => {
  const base: Config = {
    ...config.loadConfig(),
    agents: {
      claude: { enabled: true, label: "Claude", description: "", kinds: [], never: [], options: {}, permissions: "allow", command: FAKE },
      codex: { enabled: true, label: "Codex", description: "", kinds: [], never: [], options: {}, permissions: "allow", command: FAKE },
    },
    custom_models: {
      box: model({ api: "ollama", base_url: "http://box:11434", model: "qwen3-coder:30b", context_window: 40960 }),
      lab: model({ api: "openai", base_url: "http://lab:1234/v1", model: "gpt-oss:20b", models: ["gpt-oss:20b", "llama3.1:8b"], label: "Lab" }),
    },
  };

  test("Claude Code gets the server, the model in every role, its own settings folder and a context limit", () => {
    const launch = customLaunch(base, "box");
    if ("error" in launch) throw new Error(launch.error);
    expect([launch.cmd, ...launch.args]).toEqual(FAKE);
    expect(launch.env).toMatchObject({
      ANTHROPIC_BASE_URL: "http://box:11434", ANTHROPIC_MODEL: "qwen3-coder:30b", ANTHROPIC_DEFAULT_HAIKU_MODEL: "qwen3-coder:30b", CLAUDE_CODE_SUBAGENT_MODEL: "qwen3-coder:30b",
      ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "switchyard-local", CLAUDE_CODE_MAX_CONTEXT_TOKENS: "40960", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      // What it starts (commands, hooks, MCP servers) does not inherit the key.
      CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
    });
    expect(launch.env!.CLAUDE_CONFIG_DIR).toBe(join(config.HOME, "custom", "claude"));
    // The session gets the same settings, ranking above a project's own, but never the key.
    const settings = (launch.sessionMeta as any).claudeCode.options.settings.env;
    expect(settings.ANTHROPIC_MODEL).toBe("qwen3-coder:30b");
    expect(settings.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
  });

  test("Codex gets a provider of its own through codex-acp's environment, speaking the Responses API", () => {
    const launch = customLaunch(base, "lab", "llama3.1:8b");
    if ("error" in launch) throw new Error(launch.error);
    expect(launch.env).toMatchObject({ CODEX_HOME: join(config.HOME, "custom", "codex"), MODEL_PROVIDER: "switchyard", SWITCHYARD_MODEL_KEY: "switchyard-local" });
    expect(JSON.parse(launch.env!.CODEX_CONFIG!)).toEqual({
      model: "llama3.1:8b",
      model_context_window: 65536,
      model_providers: { switchyard: { name: "Lab", base_url: "http://lab:1234/v1", wire_api: "responses", env_key: "SWITCHYARD_MODEL_KEY", requires_openai_auth: false } },
      // The commands Codex runs do not get the key.
      shell_environment_policy: { exclude: ["SWITCHYARD_MODEL_KEY"] },
    });
  });

  test("every start of Claude Code is told not to update itself while Switchyard keeps it current; Codex is not", () => {
    const env = (cfg: Config, id: string) => {
      const launch = agentLaunch(cfg, id, config.withCustomModels(cfg).agents[id]!);
      if ("error" in launch) throw new Error(launch.error);
      return launch.env ?? {};
    };
    // The Claude agent, a custom model run through Claude Code, and another entry started with Claude's adapter.
    expect(env(base, "claude").DISABLE_AUTOUPDATER).toBe("1");
    expect(env(base, "box").DISABLE_AUTOUPDATER).toBe("1");
    const second = { ...base, agents: { ...base.agents, work: { ...base.agents.claude!, command: ["node", "C:\\tools\\claude-agent-acp\\dist\\index.js"] } } };
    expect(env(second, "work").DISABLE_AUTOUPDATER).toBe("1");
    expect(env(base, "codex").DISABLE_AUTOUPDATER).toBeUndefined();
    expect(env(base, "lab").DISABLE_AUTOUPDATER).toBeUndefined();
    // With automatic updates off, or Claude Code left out of them, it updates itself as it always did.
    expect(env({ ...base, updates: { auto: false, check_hours: 6, tools: {} } }, "claude").DISABLE_AUTOUPDATER).toBeUndefined();
    expect(env({ ...base, updates: { auto: true, check_hours: 6, tools: { "claude-code": false } } }, "claude").DISABLE_AUTOUPDATER).toBeUndefined();
    // On a custom model it never updates itself, whatever the settings: nothing of it goes to Anthropic (claudeEnv).
    expect(env({ ...base, updates: { auto: false, check_hours: 6, tools: {} } }, "box").DISABLE_AUTOUPDATER).toBe("1");
  });

  test("the helpers say the same for a key and a context window", () => {
    expect(claudeEnv("http://h", "m", "k", 0, "d")).toMatchObject({ ANTHROPIC_AUTH_TOKEN: "k", CLAUDE_CODE_MAX_CONTEXT_TOKENS: "65536" });
    expect(codexEnv("http://h", "m", "k", 0, "d", "L").SWITCHYARD_MODEL_KEY).toBe("k");
  });

  test("a name finds the custom model it means", () => {
    expect(findTarget(base, "box")).toMatchObject({ id: "box", model: "qwen3-coder:30b" });
    expect(findTarget(base, "Lab")).toMatchObject({ id: "lab", model: "gpt-oss:20b" });
    expect(findTarget(base, "lab/other-model")).toMatchObject({ id: "lab", model: "other-model" });
    expect(findTarget(base, "GPT-OSS:20B")).toMatchObject({ id: "lab" });
    expect(findTarget(base, undefined, (id) => ({ state: id === "box" ? "down" : "ok" }))).toMatchObject({ id: "lab" });
    expect(() => findTarget(base, "nothing")).toThrow(/No custom model is called "nothing"/);
    expect(() => findTarget({ ...base, custom_models: {} }, undefined)).toThrow(/Add one in Settings > Custom models/);
  });
});

// ---------------- the roster, routing and a task ----------------

describe("custom models in the roster", () => {
  const roster = (overModels: Record<string, CustomModelConfig>): Config => ({
    ...config.loadConfig(),
    default_agent: "claude",
    agents: {
      claude: { enabled: true, label: "Claude", description: "", kinds: ["backend"], never: [], options: {}, permissions: "allow", command: FAKE } as AgentConfig,
      codex: { enabled: true, label: "Codex", description: "", kinds: ["ui"], never: [], options: {}, permissions: "allow", command: FAKE } as AgentConfig,
    },
    custom_models: overModels,
  });

  test("the roster (/agents, /state, /settings) shows its address masked", () => {
    const hub = new Hub(config.withCustomModels(roster({ box: model({ base_url: "https://tok3n-abcdef@h.example/v1?key=zzz999" }) })), { command: "bun", args: [] });
    try {
      const shown = hub.agents().find((agent) => agent.id === "box")?.custom?.baseUrl;
      expect(shown).toContain("h.example");
      expect(shown).not.toContain("tok3n-abcdef");
      expect(shown).not.toContain("zzz999");
    } finally {
      hub.shutdown();
    }
  });

  test("it is offered like an agent, with its models to choose from and no subscription limit", () => {
    const hub = new Hub(roster({ box: model({ api: "ollama", base_url: ollama.url, models: ["qwen3-coder:30b", "gpt-oss:20b"], kinds: ["docs"] }) }), { command: "bun", args: [] });
    const box = hub.agents().find((a) => a.id === "box")!;
    expect(box).toMatchObject({ available: true, label: "Local", kinds: ["docs"], custom: { harness: "claude", model: "qwen3-coder:30b", state: "unknown" } });
    expect(box.choices.find((c) => c.id === "model")?.values.map((v) => v.value)).toEqual(["qwen3-coder:30b", "gpt-oss:20b"]);
    expect(box.limit).toBeUndefined();
    expect(hub.route({ kind: "docs", manager: "you" }).agent).toBe("box");
    hub.shutdown();
  });

  test("one whose server does not answer is refused by name, and skipped by routing with the reason", () => {
    const hub = new Hub(roster({ box: model({ kinds: ["docs"] }) }), { command: "bun", args: [] });
    hub.customHealth = () => ({ state: "down", checkedAt: Date.now(), error: "Nothing answered at box:11434." });
    expect(() => hub.route({ agent: "box", manager: "you" })).toThrow(RoutingError);
    expect(() => hub.route({ agent: "box", manager: "you" })).toThrow(/its server does not answer .*Nothing answered at box:11434/);
    const routed = hub.route({ kind: "docs", manager: "you" });
    expect(routed.agent).toBe("claude");
    expect(routed.reason).toContain("Local skipped, its server does not answer");
    hub.shutdown();
  });

  test("a task runs through the agent with the server and the chosen model, and costs nothing on a plan", async () => {
    await setKey("box", KEY, anthropic.url);
    const hub = new Hub(roster({ box: model({ api: "anthropic", base_url: anthropic.url, models: ["glm-4.6", "glm-4.5-air"], model: "glm-4.6" }) }), { command: "bun", args: [] });
    try {
      const dir = mkdtempSync(join(tmpdir(), "switchyard-custom-"));
      const task = hub.create({ prompt: "FAKE env ANTHROPIC_BASE_URL ANTHROPIC_MODEL ANTHROPIC_AUTH_TOKEN CLAUDE_CONFIG_DIR\nFAKE meta", agent: "box", cwd: dir, manager: "you", options: { model: "glm-4.5-air" } });
      const done = await until(() => ["done", "failed"].includes(task.status) && task);
      expect(done.status).toBe("done");
      expect(done.output).toContain(`ANTHROPIC_BASE_URL=${anthropic.url}`);
      expect(done.output).toContain("ANTHROPIC_MODEL=glm-4.5-air");
      expect(done.output).toContain(`ANTHROPIC_AUTH_TOKEN=${KEY}`);
      expect(done.output).toContain(`CLAUDE_CONFIG_DIR=${join(config.HOME, "custom", "claude")}`);
      expect(done.output).toContain('"ANTHROPIC_MODEL":"glm-4.5-air"');
      expect(done.output).not.toContain(`"ANTHROPIC_AUTH_TOKEN"`);
      expect(done.settings?.model).toBe("glm-4.5-air");
      expect(done.usage?.cost).toBeUndefined();
    } finally {
      hub.shutdown();
      await setKey("box", undefined);
    }
  });

  test("a task started outside the app runs only a model the user listed (round 13)", () => {
    const hub = new Hub(roster({ box: model({ api: "anthropic", base_url: anthropic.url, models: ["glm-4.6", "glm-4.5-air"], model: "glm-4.6" }) }), { command: "bun", args: [] });
    hub.freshHealth = async () => ({ state: "down", checkedAt: Date.now(), error: "not started in this test" });
    try {
      const dir = mkdtempSync(join(tmpdir(), "switchyard-custom-"));
      const outside = { prompt: "FAKE say hi", agent: "box", cwd: dir, manager: "you", outside: true } as const;
      expect(() => hub.create({ ...outside, options: { model: "claude-opus-4" } })).toThrow(RoutingError);
      expect(() => hub.create({ ...outside, options: { model: "claude-opus-4" } })).toThrow(/"claude-opus-4" is not one of the models chosen for Local\. Use glm-4\.6, glm-4\.5-air\./);
      expect(hub.create({ ...outside, options: { model: "glm-4.5-air" } }).options?.model).toBe("glm-4.5-air");
      expect(hub.create({ ...outside }).agent).toBe("box");
      // The app may name any model, as the user does in the settings.
      expect(hub.create({ ...outside, outside: undefined, options: { model: "claude-opus-4" } }).options?.model).toBe("claude-opus-4");
    } finally {
      hub.shutdown();
    }
  });

  test("a task is not started when the server has stopped answering", async () => {
    const hub = new Hub(roster({ box: model({ base_url: deadAddress() }) }), { command: "bun", args: [] });
    const health = new CustomHealth(() => hub.getConfig().custom_models ?? {});
    hub.freshHealth = (id) => health.fresh(id);
    try {
      const task = hub.create({ prompt: "FAKE say hi", agent: "box", cwd: mkdtempSync(join(tmpdir(), "switchyard-custom-")), manager: "you" });
      const done = await until(() => ["done", "failed"].includes(task.status) && task);
      expect(done.status).toBe("failed");
      expect(done.error).toContain("Local's server does not answer, so the task was not started: Nothing answered at");
    } finally {
      hub.shutdown();
    }
  });
});

async function until<T>(probe: () => T | undefined | false, ms = 90_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(25);
  }
}

// ---------------- quick answers ----------------

describe("asking a custom model", () => {
  test("one question, one answer", async () => {
    const cfg = { ...config.loadConfig(), custom_models: { box: model({ api: "ollama", base_url: ollama.url, models: ["qwen3-coder:30b"] }) } };
    const answer = await askModel(cfg, "box", "What is 2 + 2?", { system: "Be brief." });
    expect(answer).toMatchObject({ text: "ready", id: "box", model: "qwen3-coder:30b" });
    const sent = ollama.requests.filter((r) => r.path === "/api/chat").at(-1)!.body;
    expect(sent.messages).toEqual([{ role: "system", content: "Be brief." }, { role: "user", content: "What is 2 + 2?" }]);
    expect(sent.stream).toBe(false);
  });

  test("anyone but the app names only a model the user listed (round 13)", async () => {
    const cfg = { ...config.loadConfig(), custom_models: { box: model({ api: "ollama", base_url: ollama.url, models: ["qwen3-coder:30b"] }) } };
    const before = ollama.requests.length;
    // The server serves gpt-oss:20b too, but the user chose only qwen3-coder:30b.
    await expect(askModel(cfg, "box/gpt-oss:20b", "Hi.", { listedOnly: true })).rejects.toThrow(/"gpt-oss:20b" is not one of the models chosen for Local\. Use qwen3-coder:30b\./);
    expect(ollama.requests.length).toBe(before);
    expect(await askModel(cfg, "box/qwen3-coder:30b", "Hi.", { listedOnly: true })).toMatchObject({ text: "ready", model: "qwen3-coder:30b" });
    expect(await askModel(cfg, "box", "Hi.", { listedOnly: true })).toMatchObject({ model: "qwen3-coder:30b" });
    // The app may name any, as the user does in the settings.
    expect(await askModel(cfg, "box/gpt-oss:20b", "Hi.")).toMatchObject({ model: "gpt-oss:20b" });
  });

  test("Jarvis can think with a custom model, and Claude answers when it cannot, if the settings allow it", async () => {
    expect(parseBrainText('```json\n{"say":"Two tasks are running.","action":"none"}\n```')).toMatchObject({ say: "Two tasks are running.", action: "none" });
    expect(parseBrainText("<think>hmm</think>Just words.")).toMatchObject({ say: "Just words.", action: "none" });
    const voice = { ...config.loadConfig().voice!, brain_custom: "box", brain_fallback: true };
    let customUp = true;
    const jarvis = new Jarvis({
      config: () => voice,
      call: async (_method, path) => ({ status: 200, data: path === "/projects" ? [] : {} }),
      ask: async () => ({ say: "Claude here.", action: "none" }),
      askCustom: async (target) => {
        if (!customUp) throw new Error("Nothing answered at box:11434.");
        return { say: `${target} here.`, action: "none" };
      },
    });
    await jarvis.command("how is the invoice work going?", "en");
    expect(jarvis.status().reply?.text).toBe("box here.");
    expect(jarvis.status().brainNote).toBeNull();
    customUp = false;
    await jarvis.command("and now?", "en");
    // She says it was Claude.
    expect(jarvis.status().reply?.text).toBe("box did not answer, so Claude did. Claude here.");
    expect(jarvis.status().brainNote).toContain("box did not answer (Nothing answered at box:11434.), so Claude answered instead.");
  });
});

// ---------------- through a real daemon ----------------

describe("the daemon", () => {
  const home = mkdtempSync(join(tmpdir(), "switchyard-customd-"));
  const fake = JSON.stringify(FAKE);
  let daemon: ReturnType<typeof Bun.spawn> | undefined;
  let info: { port: number; token: string };
  const call = async (method: "GET" | "POST", path: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${info.port}${path}`, { method, headers: { "x-switchyard-token": info.token, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    const data = (await res.json()) as any;
    if (!res.ok) throw new Error(data?.error ?? res.status);
    return data;
  };
  const env = { ...process.env, SWITCHYARD_HOME: home, SWITCHYARD_NO_TOOLCHAIN: "1", FAKE_AGENT_STATE: home };

  beforeAll(async () => {
    writeFileSync(join(home, "config.toml"), `port = ${40000 + Math.floor(Math.random() * 9000)}
default_agent = "claude"
utility_agent = "claude"
[agents.claude]
label = "Claude"
command = ${fake}
permissions = "allow"
kinds = ["backend"]
[agents.claude.options]
[agents.codex]
label = "Codex"
command = ${fake}
permissions = "allow"
[agents.codex.options]
`);
    daemon = Bun.spawn([process.execPath, join(ROOT, "src", "cli.ts"), "daemon"], { env, stdout: "ignore", stderr: "ignore" });
    const end = Date.now() + 60_000;
    for (;;) {
      try {
        const found = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8"));
        if ((await fetch(`http://127.0.0.1:${found.port}/health`)).ok) {
          info = found;
          break;
        }
      } catch {
        // not yet
      }
      if (Date.now() > end) throw new Error("the daemon did not start");
      await Bun.sleep(100);
    }
  });
  afterAll(async () => {
    await call("POST", "/shutdown").catch(() => {});
    await Promise.race([daemon?.exited, Bun.sleep(5000)]);
    daemon?.kill();
  });

  test("add a model, test it, ask it, run a task on it, and the key never comes back", async () => {
    const saved = await call("POST", "/custom-models/save", { label: "Homelab Qwen", api: "openai", base_url: `${openai.url}/v1`, model: "qwen3-coder:30b", models: ["qwen3-coder:30b", "llama3.1:8b"], apiKey: KEY, kinds: ["docs"] });
    expect(saved.id).toBe("homelab-qwen");
    const listed = saved.models.find((m: any) => m.id === "homelab-qwen");
    expect(listed).toMatchObject({ label: "Homelab Qwen", harnessUsed: "codex", key: "••••cdef" });
    expect(JSON.stringify(await call("GET", "/custom-models"))).not.toContain(KEY);
    expect(JSON.stringify(await call("GET", "/config"))).not.toContain(KEY);
    expect(readFileSync(join(home, "config.toml"), "utf8")).not.toContain(KEY);
    // Kept sealed for this user, never in the clear.
    const stored = readFileSync(join(home, "model-keys.json"), "utf8");
    expect(JSON.parse(stored)["homelab-qwen"]).toBeDefined();
    if (process.platform === "win32") expect(stored).not.toContain(KEY);

    // A test with the stored key, from the stored id.
    const tested = await call("POST", "/custom-models/test", { id: "homelab-qwen" });
    expect(tested).toMatchObject({ ok: true, models: ["qwen3-coder:30b", "llama3.1:8b"], reply: "ready", harness: { name: "codex", ok: true } });
    // A test of a form not saved yet: its own address and key.
    const draft = await call("POST", "/custom-models/list", { api: "ollama", base_url: ollama.url });
    expect(draft.models).toEqual(["qwen3-coder:30b", "gpt-oss:20b"]);

    expect(await call("POST", "/custom-models/ask", { model: "homelab-qwen", prompt: "Say ready." })).toMatchObject({ answer: "ready", id: "homelab-qwen", model: "qwen3-coder:30b" });

    // In the roster, and a task on it runs Codex with the provider in its environment.
    const agents = await call("GET", "/agents");
    expect(agents.find((a: any) => a.id === "homelab-qwen")).toMatchObject({ available: true, custom: { harness: "codex", state: "ok" } });
    const created = (await call("POST", "/tasks", { prompt: "FAKE env MODEL_PROVIDER CODEX_HOME SWITCHYARD_MODEL_KEY CODEX_CONFIG", kind: "docs", cwd: home, manager: "you" })) as Task;
    expect(created.agent).toBe("homelab-qwen");
    let task = created;
    for (const end = Date.now() + 60_000; !["done", "failed"].includes(task.status) && Date.now() < end; await Bun.sleep(100)) task = await call("GET", `/tasks/${created.id}`);
    expect(task.status).toBe("done");
    expect(task.output).toContain("MODEL_PROVIDER=switchyard");
    expect(task.output).toContain(`CODEX_HOME=${join(home, "custom", "codex")}`);
    expect(task.output).toContain(`SWITCHYARD_MODEL_KEY=${KEY}`);
    expect(task.output).toContain(`"base_url":"${openai.url}/v1"`);
    expect(task.output).toContain('"wire_api":"responses"');
    expect(JSON.stringify(await call("GET", "/agents"))).not.toContain(KEY);

    // Health shows it, the command line asks it and lists it.
    const doctor = await call("GET", "/doctor");
    expect(doctor.customModels.find((m: any) => m.id === "homelab-qwen")).toMatchObject({ state: "ok", harness: "codex" });
    expect(doctor.agents.some((a: any) => a.id === "homelab-qwen")).toBe(false);
    // Not spawnSync: the fake server answering the daemon runs in this process.
    const cli = async (...args: string[]) => {
      const child = Bun.spawn([process.execPath, join(ROOT, "src", "cli.ts"), ...args], { env, stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      return { stdout, stderr };
    };
    const ask = await cli("ask", "Say", "ready", "--model", "Homelab Qwen");
    expect(ask.stdout.trim()).toBe("ready");
    expect(ask.stderr).toContain("[Homelab Qwen: qwen3-coder:30b,");
    const models = await cli("models");
    expect(models.stdout).toContain("homelab-qwen");
    expect(models.stdout).toContain("run through Codex");
  });

  test("a server that went away: the test says so, naming it fails clearly, and routing passes it over", async () => {
    const gone = fakeServer({ models: ["m1"], messages: true });
    const { id } = await call("POST", "/custom-models/save", { label: "Desk box", api: "anthropic", base_url: gone.url, model: "m1", kinds: ["review"] });
    expect((await call("POST", "/custom-models/test", { id })).ok).toBe(true);
    gone.stop();
    const tested = await call("POST", "/custom-models/test", { id });
    expect(tested).toMatchObject({ ok: false, reachable: false });
    await expect(call("POST", "/tasks", { prompt: "FAKE say hi", agent: id, cwd: home, manager: "you" })).rejects.toThrow(/Agent "desk-box" is unavailable: its server does not answer/);
    const routed = (await call("POST", "/tasks", { prompt: "FAKE say hi", kind: "review", cwd: home, manager: "you" })) as Task;
    expect(routed.agent).toBe("claude");
    expect(routed.routeReason).toContain("Desk box skipped, its server does not answer");
    const doctor = await call("GET", "/doctor");
    expect(doctor.customModels.find((m: any) => m.id === id)).toMatchObject({ state: "down" });
  });

  test("settings taken back to an address on another server drop the key given since (0.23.1 review)", async () => {
    const other = fakeServer({ models: ["qwen3-coder:30b"], openai: true, responses: true });
    try {
      const keys = () => JSON.parse(readFileSync(join(home, "model-keys.json"), "utf8"));
      const { id } = await call("POST", "/custom-models/save", { label: "Restored", api: "openai", base_url: `${other.url}/v1`, model: "qwen3-coder:30b" });
      // A change in Settings keeps the settings from before it, with the model on the other server.
      const form = await call("GET", "/config");
      await call("POST", "/config", { ...form, max_concurrent: form.max_concurrent + 1 });
      const [kept] = await call("GET", "/settings/history");
      // Then the model moves to this server, with a key for it.
      await call("POST", "/custom-models/save", { id, base_url: `${openai.url}/v1`, apiKey: KEY });
      expect(keys()[id]).toBeDefined();
      await call("POST", "/settings/restore", { id: kept.id });
      expect((await call("GET", "/config")).custom_models[id].base_url).toBe(`${other.url}/v1`);
      await until(() => keys()[id] === undefined, 10_000);
      await call("POST", "/custom-models/test", { id });
      expect(other.requests.length).toBeGreaterThan(0);
      expect(other.requests.some((r) => r.auth?.includes(KEY) || r.xKey === KEY)).toBe(false);
      await call("POST", "/custom-models/remove", { id });
    } finally {
      other.stop();
    }
  });

  test("the settings form, saved after a model changed on its own, keeps the change and its own routing edits", async () => {
    const { id: kept } = await call("POST", "/custom-models/save", { label: "Kept", api: "ollama", base_url: ollama.url, model: "qwen3-coder:30b" });
    const { id: dropped } = await call("POST", "/custom-models/save", { label: "Dropped", api: "ollama", base_url: ollama.url, model: "gpt-oss:20b" });
    // The Settings page as loaded now: then one model is removed and the other changed, while the page is open.
    const form = await call("GET", "/config");
    await call("POST", "/custom-models/remove", { id: dropped });
    await call("POST", "/custom-models/save", { id: kept, model: "gpt-oss:20b" });
    form.agents[kept].kinds = ["planning"];
    await call("POST", "/config", form);
    const after = await call("GET", "/config");
    expect(after.custom_models[dropped]).toBeUndefined();
    expect(after.agents[dropped]).toBeUndefined();
    expect(after.custom_models[kept]).toMatchObject({ model: "gpt-oss:20b", kinds: ["planning"] });
    expect(after.agents[kept]).toMatchObject({ custom: kept, kinds: ["planning"] });
    await call("POST", "/custom-models/remove", { id: kept });
  });

  test("an address moved to another server drops the stored key, says so, and never sends it there", async () => {
    const other = fakeServer({ models: ["qwen3-coder:30b"], openai: true, responses: true });
    try {
      const { id } = await call("POST", "/custom-models/save", { label: "Moving", api: "openai", base_url: `${openai.url}/v1`, model: "qwen3-coder:30b", apiKey: KEY });
      const keys = () => JSON.parse(readFileSync(join(home, "model-keys.json"), "utf8"));
      expect(keys()[id]).toBeDefined();
      // Another path on the same server keeps it.
      const same = await call("POST", "/custom-models/save", { id, base_url: openai.url });
      expect(same.notice).toBeUndefined();
      expect(keys()[id]).toBeDefined();
      // A move whose save fails changes nothing: the address and the key stay as they were.
      chmodSync(join(home, "config.toml"), 0o444);
      try {
        await expect(call("POST", "/custom-models/save", { id, base_url: `${other.url}/v1` })).rejects.toThrow();
      } finally {
        chmodSync(join(home, "config.toml"), 0o644);
      }
      expect((await call("GET", "/config")).custom_models[id].base_url).toBe(openai.url);
      expect(keys()[id]).toBeDefined();
      // Another host and port do not.
      const moved = await call("POST", "/custom-models/save", { id, base_url: `${other.url}/v1` });
      expect(moved.notice).toContain("the API key kept for the old one was removed");
      expect(keys()[id]).toBeUndefined();
      await call("POST", "/custom-models/test", { id });
      expect(other.requests.length).toBeGreaterThan(0);
      expect(other.requests.some((r) => r.auth?.includes(KEY) || r.xKey === KEY)).toBe(false);
      // A key typed with the new address is kept for it.
      const typed = await call("POST", "/custom-models/save", { id, base_url: openai.url, apiKey: KEY });
      expect(typed.notice).toBeUndefined();
      expect(keys()[id]).toBeDefined();
      await call("POST", "/custom-models/remove", { id });
    } finally {
      other.stop();
    }
  });

  test("a question from an agent or a program is shorter, gets a shorter answer, and each worker has a smaller share (round 11)", async () => {
    const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${info.port}${path}`, { method: "POST", headers: { "x-switchyard-token": info.token, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    const asked = () => { const sent = openai.requests.filter((one) => one.method === "POST").at(-1)!.body; return sent.max_output_tokens ?? sent.max_tokens; };
    // A program holding the daemon's token: the answer it asks for is cut to 4,096 tokens, and a
    // question over 40,000 characters is refused, not answered from part of it.
    expect((await post("/custom-models/ask", { model: "homelab-qwen", prompt: "Say ready.", maxTokens: 32_000 })).status).toBe(200);
    expect(asked()).toBe(4096);
    const long = await post("/custom-models/ask", { model: "homelab-qwen", prompt: "x".repeat(40_001) });
    expect(long.status).toBe(400);
    expect(((await long.json()) as any).error).toMatch(/at most 40,000 characters/);
    expect((await post("/custom-models/ask", { model: "homelab-qwen", prompt: "Say ready.", system: "s".repeat(8_001) })).status).toBe(400);
    // The app itself keeps its limits.
    const { owner } = (await (await post("/owner/session", {})).json()) as { owner: string };
    expect((await post("/custom-models/ask", { model: "homelab-qwen", prompt: "Say ready.", maxTokens: 32_000 }, { "x-switchyard-owner": owner })).status).toBe(200);
    expect(asked()).toBe(32_000);
    expect((await post("/custom-models/ask", { model: "homelab-qwen", prompt: "x".repeat(40_001) }, { "x-switchyard-owner": owner })).status).toBe(200);

    // A worker, with its scoped token: the same limits, and twenty questions in ten minutes.
    const manager = (await call("POST", "/tasks", { cwd: home, manager: "you", agent: "claude", title: "Lead", prompt: "FAKE mcp" })) as Task;
    let done = manager;
    for (const end = Date.now() + 60_000; !["done", "failed"].includes(done.status) && Date.now() < end; await Bun.sleep(100)) done = await call("GET", `/tasks/${manager.id}`);
    const env = Object.fromEntries((JSON.parse(done.output.trim())[0].env as { name: string; value: string }[]).map((pair) => [pair.name, pair.value]));
    const worker = { "x-switchyard-token": env.SWITCHYARD_TOKEN!, "x-switchyard-scope": env.SWITCHYARD_SCOPE! };
    expect((await post("/custom-models/ask", { model: "homelab-qwen", prompt: "x".repeat(40_001) }, worker)).status).toBe(400);
    expect((await post("/custom-models/ask", { model: "homelab-qwen", prompt: "Say ready.", maxTokens: 32_000 }, worker)).status).toBe(200);
    expect(asked()).toBe(4096);
    const statuses: number[] = [];
    for (let i = 0; i < 20; i++) statuses.push((await post("/custom-models/ask", { model: "homelab-qwen", prompt: "Say ready." }, worker)).status);
    // Two were asked already (the refused one counts too): eighteen more, then no more for now.
    expect(statuses.slice(0, 18).every((status) => status === 200)).toBe(true);
    expect(statuses.slice(18)).toEqual([429, 429]);
    // Its share is its own: a program holding the daemon's token still has its.
    expect((await post("/custom-models/ask", { model: "homelab-qwen", prompt: "Say ready." })).status).toBe(200);
  });

  test("a worker or a program asks only the models the user listed; the app any (round 13)", async () => {
    const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${info.port}${path}`, { method: "POST", headers: { "x-switchyard-token": info.token, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    const sent = () => openai.requests.filter((one) => one.method === "POST").length;
    // A program holding the daemon's token: a model the server may serve but the user did not choose is refused before anything is sent.
    let before = sent();
    const program = await post("/custom-models/ask", { model: "homelab-qwen/openai/o1-pro", prompt: "Say ready." });
    expect(program.status).toBe(400);
    expect(((await program.json()) as any).error).toBe('"openai/o1-pro" is not one of the models chosen for Homelab Qwen. Use qwen3-coder:30b, llama3.1:8b.');
    expect(sent()).toBe(before);
    expect((await (await post("/custom-models/ask", { model: "homelab-qwen/llama3.1:8b", prompt: "Say ready." })).json()) as any).toMatchObject({ answer: "ready", model: "llama3.1:8b" });

    // A worker, with its scoped token: the same.
    const manager = (await call("POST", "/tasks", { cwd: home, manager: "you", agent: "claude", title: "Lead", prompt: "FAKE mcp" })) as Task;
    let done = manager;
    for (const end = Date.now() + 60_000; !["done", "failed"].includes(done.status) && Date.now() < end; await Bun.sleep(100)) done = await call("GET", `/tasks/${manager.id}`);
    const env = Object.fromEntries((JSON.parse(done.output.trim())[0].env as { name: string; value: string }[]).map((pair) => [pair.name, pair.value]));
    const worker = { "x-switchyard-token": env.SWITCHYARD_TOKEN!, "x-switchyard-scope": env.SWITCHYARD_SCOPE! };
    before = sent();
    expect((await post("/custom-models/ask", { model: "homelab-qwen/openai/o1-pro", prompt: "Say ready." }, worker)).status).toBe(400);
    expect(sent()).toBe(before);
    expect((await (await post("/custom-models/ask", { model: "homelab-qwen/llama3.1:8b", prompt: "Say ready." }, worker)).json()) as any).toMatchObject({ answer: "ready", model: "llama3.1:8b" });

    // The app names any model: this one reaches the server, which does not have it.
    const { owner } = (await (await post("/owner/session", {})).json()) as { owner: string };
    before = sent();
    const app = await post("/custom-models/ask", { model: "homelab-qwen/openai/o1-pro", prompt: "Say ready." }, { "x-switchyard-owner": owner });
    expect(((await app.json()) as any).error ?? "").not.toContain("not one of the models chosen");
    expect(sent()).toBeGreaterThan(before);
  });

  test("turning one off and removing it, with its key", async () => {
    await call("POST", "/custom-models/enable", { id: "homelab-qwen", enabled: false });
    expect((await call("GET", "/agents")).find((a: any) => a.id === "homelab-qwen")).toMatchObject({ enabled: false, available: false });
    await call("POST", "/custom-models/remove", { id: "homelab-qwen" });
    expect((await call("GET", "/custom-models")).models.some((m: any) => m.id === "homelab-qwen")).toBe(false);
    expect(JSON.parse(readFileSync(join(home, "model-keys.json"), "utf8"))["homelab-qwen"]).toBeUndefined();
    await expect(call("POST", "/custom-models/remove", { id: "homelab-qwen" })).rejects.toThrow(/no longer in the settings/);
    expect(existsSync(join(home, "config.toml"))).toBe(true);
  });
});
