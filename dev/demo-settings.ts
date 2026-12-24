// Made-up settings for DEMO=1: a config, what was found on the computer, and three model servers
// of the user's own that can be added, changed, tested and removed. Nothing is saved or asked;
// what is changed lasts until the server is stopped.
import type { Config, CustomModelConfig } from "../src/config";
import type { describe, TestResult } from "../src/custom";

type CustomModel = ReturnType<typeof describe>[number];

const agent = (label: string, kinds: string[], more: object = {}) => ({ enabled: true, label, description: "", kinds, never: [], options: {}, permissions: "ask" as const, ...more });
const harnessUsed = (model: Pick<CustomModelConfig, "api" | "harness">) => (model.harness !== "auto" ? model.harness : model.api === "openai" ? "codex" : "claude");

const server = (id: string, more: Pick<CustomModel, "label" | "api" | "base_url" | "model" | "models" | "health"> & Partial<CustomModel>): CustomModel => ({
  id, enabled: true, description: "", context_window: 65_536, harness: "auto", kinds: [], never: [], permissions: "ask", options: {}, key: null, unavailableReason: null,
  harnessUsed: harnessUsed({ api: more.api, harness: more.harness ?? "auto" }), ...more,
});
const OLLAMA = ["qwen3-coder:30b", "gpt-oss:20b", "llama3.3:70b"];
let models: CustomModel[] = [
  server("homelab", { label: "Ollama on the homelab", api: "ollama", base_url: "http://homelab:11434", model: OLLAMA[0]!, models: OLLAMA.slice(0, 2), health: { state: "ok", checkedAt: Date.now() - 20_000, latencyMs: 38, models: OLLAMA } }),
  server("vllm", { label: "vLLM, the big one", api: "openai", base_url: "http://gpu-box:8000", model: "Qwen/Qwen3-235B", models: ["Qwen/Qwen3-235B"], key: "••••4f2a", context_window: 131_072, health: { state: "down", checkedAt: Date.now() - 50_000, error: "nothing answers at gpu-box:8000. Is the server running?" } }),
  server("lm-studio", { label: "LM Studio", enabled: false, api: "openai", base_url: "http://localhost:1234", model: "mistral-small-3.2", models: ["mistral-small-3.2"], health: { state: "unknown" } }),
];

function demoConfig(): Config {
  return {
    port: 47615, default_agent: "claude", max_depth: 2, max_concurrent: 4, idle_minutes: 10, usage_refresh_seconds: 60, read_usage: true, turn_timeout_minutes: 0, stuck_minutes: 15,
    wait_for_reset: true, notify_outside: true, coordination_mode: "warn", auto_update: true, auto_resume: true, utility_agent: "codex",
    budget: { enabled: false, protect: "claude", keep_kinds: ["review"], effort: "low" },
    remote: { enabled: false, port: 47617, screen: false, roots: [], device_days: 30 },
    notify_url: "", notify_token: "",
    agents: { claude: agent("Claude", ["frontend", "review"]), codex: agent("Codex", ["backend", "tests"]), ...Object.fromEntries(models.filter((m) => m.enabled).map((m) => [m.id, agent(m.label, m.kinds, { custom: m.id })])) },
    voice: { enabled: true, name: "Catalina", call_me: "", style: "warm", greet: false, wake_word: "catalina", model: "large-v3-turbo", device: "auto", mic: "default", languages: ["bg", "en"], tts: "piper", tts_bg: "edge", tts_en: "", voice_bg: "bg-BG-KalinaNeural", voice_en: "en-US-AvaNeural", piper_bg: "bg_BG-dimitar-medium", piper_en: "en_US-amy-medium", rate: 0, pitch: 0, volume: 100, brain_model: "haiku", brain_custom: "", followup_seconds: 6, interrupt: true, chimes: true, memory: true, reminders: true, announce: true, owner_check: false, approve: false, quiet_from: "22:00", quiet_to: "08:00", confirm_tasks: true },
    memory: { enabled: true, brief_chars: 6000, wrap_up: true, outside: true, journal: true },
    updates: { auto: true, check_hours: 6, tools: {} },
    custom_models: Object.fromEntries(models.map(({ id, harnessUsed: _used, key: _key, health: _health, unavailableReason: _reason, ...model }) => [id, model])),
  };
}

function demoDoctor(): unknown {
  return {
    version: "0.0.0", port: 47615, home: "C:\\Users\\you\\.switchyard", configError: null, git: true, processGuard: "Agents end with the daemon (Windows job object).", readUsage: true,
    zed: { installed: true, configured: true, snippet: "" }, remote: { tailscale: false, paired: 0 },
    agents: [{ id: "claude", label: "Claude", enabled: true, ok: true, detail: "claude-agent-acp" }, { id: "codex", label: "Codex", enabled: true, ok: true, detail: "codex-acp" }],
    customModels: models.map((m) => ({ id: m.id, label: m.label, enabled: m.enabled, base_url: m.base_url, model: m.model, harness: m.harnessUsed, state: m.health.state, checkedAt: m.health.checkedAt ?? null, latencyMs: m.health.latencyMs ?? null, error: m.health.error ?? null })),
    usage: [{ provider: "claude", status: "ok" }, { provider: "codex", status: "ok" }],
  };
}

/** Answers as the server with this address would: the one called gpu-box is off, any other works. */
function demoTest(base: string, model: string, api: string, listOnly: boolean): TestResult {
  if (base.includes("gpu-box")) return { ok: false, reachable: false, models: [], error: "Nothing answers at gpu-box:8000. Is the server running?", step: "models", checkedAt: Date.now() };
  const answered = { ok: true, reachable: true, latencyMs: 41, models: OLLAMA, contextWindow: 65_536, checkedAt: Date.now() };
  return listOnly ? answered : { ...answered, model: model || OLLAMA[0]!, reply: "Ready.", completionMs: 820, harness: api === "openai" ? { name: "codex", path: "/v1/responses", ok: true } : { name: "claude", path: "/v1/messages", ok: true } };
}

/** The settings' own routes, for DEMO=1. Undefined when the path is not one of these. */
export function demoSettings(path: string, post: boolean, body: Record<string, any>): unknown {
  if (path === "/api/config") return demoConfig();
  if (path === "/api/doctor") return demoDoctor();
  if (path === "/api/custom-models") return { models };
  const verb = post ? path.match(/^\/api\/custom-models\/(\w+)$/)?.[1] : undefined;
  if (!verb) return undefined;
  const stored = models.find((m) => m.id === body.id);
  if (verb === "test" || verb === "list") return demoTest(body.base_url ?? stored?.base_url ?? "", body.model ?? stored?.model ?? "", body.api ?? stored?.api ?? "openai", verb === "list");
  if (verb === "remove") models = models.filter((m) => m.id !== body.id);
  if (verb === "enable" && stored) models = models.map((m) => (m === stored ? { ...m, enabled: body.enabled === true } : m));
  if (verb === "save") {
    const id = stored?.id ?? `demo-${Date.now().toString(36)}`;
    // As the daemon does: of a key that was typed, only the mask ever comes back.
    const key = body.clearKey ? null : body.apiKey ? "••••" : stored?.key ?? null;
    const made = server(id, { ...stored, label: body.label, api: body.api, base_url: body.base_url, model: body.model, models: body.models, context_window: body.context_window, harness: body.harness, harnessUsed: harnessUsed({ api: body.api, harness: body.harness }), key, health: { state: "ok", checkedAt: Date.now(), latencyMs: 41, models: OLLAMA } });
    models = stored ? models.map((m) => (m === stored ? made : m)) : [...models, made];
  }
  return { models };
}
