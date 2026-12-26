// Settings, Custom models (src/custom.ts): model servers of the user's own (Ollama, LM Studio,
// llama.cpp, vLLM, on this computer or another) that take tasks like any agent. The list with
// whether each answers, and the dialog that adds, changes and tests one. Every change here is
// saved at once, so it does not wait for the page's Save changes.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Toggle } from "../../components/basics";
import { Icon } from "../../components/icons";
import { attempt, confirmAction, openDialog, toast } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { formatAgo } from "../../lib/format";
import type { describe, TestResult } from "../../../../src/custom";
import { Section } from "./fields";

/** One server as GET /custom-models lists it. Its key arrives masked: that there is one, and at most its last four characters. */
type CustomModel = ReturnType<typeof describe>[number];
type Api = CustomModel["api"];
type Harness = CustomModel["harness"];
interface Listing { models?: CustomModel[] }

const APIS: [Api, string][] = [
  ["openai", "OpenAI-compatible (LM Studio, llama.cpp, vLLM, Ollama)"],
  ["anthropic", "Anthropic-compatible (/v1/messages)"],
  ["ollama", "Ollama's own API"],
];
const HARNESS = { claude: "Claude Code", codex: "Codex" };
// Where each server listens unless told otherwise, so adding one is mostly picking it.
const PRESETS: [string, Api, string][] = [
  ["Ollama", "ollama", "http://localhost:11434"],
  ["LM Studio", "openai", "http://localhost:1234"],
  ["llama.cpp", "openai", "http://localhost:8080"],
  ["vLLM", "openai", "http://localhost:8000"],
];

/** The agent that runs its tasks (harnessOf in src/config.ts). */
const harnessFor = (api: Api, harness: Harness): "claude" | "codex" => (harness !== "auto" ? harness : api === "openai" ? "codex" : "claude");
const unique = (names: string[]) => [...new Set(names.filter(Boolean))];

/** Whether the server answered at its last check, in words, with what the mark beside it says: good, bad, or neither. */
export function healthOf(enabled: boolean, health: { state: string; checkedAt?: number | null; latencyMs?: number | null; error?: string | null }): [boolean | null, string] {
  if (!enabled) return [null, "Turned off: not offered for tasks."];
  if (health.state === "ok") return [true, `Answers${health.latencyMs != null ? ` in ${health.latencyMs} ms` : ""}, checked ${formatAgo(health.checkedAt) || "now"}.`];
  if (health.state === "down") return [false, `Does not answer: ${health.error ?? "no reply"}`];
  return [null, "Not checked yet."];
}

function ModelRow({ model, took, reload }: { model: CustomModel; took: (listing: Listing | undefined) => void; reload: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [ok, text] = healthOf(model.enabled, model.health);
  const test = async () => {
    setBusy(true);
    const result = await attempt(() => bridge.post<TestResult>("/custom-models/test", { id: model.id }));
    setBusy(false);
    if (!result) return;
    toast(result.ok ? `${model.label} answered in ${result.completionMs ?? result.latencyMs} ms` : result.error ?? "It did not answer.", result.ok ? "" : "error");
    await reload();
  };
  const remove = () => confirmAction(`Remove ${model.label}?`, "Its settings and saved key are deleted. Tasks it already ran stay in the list.", "Remove",
    async () => took(await attempt(() => bridge.post<Listing>("/custom-models/remove", { id: model.id }), `${model.label} removed`)));
  return (
    <div className="set-row model-row">
      <span className={`status ${ok === true ? "ok" : ok === false ? "bad" : "idle"}`}><Icon name={ok === true ? "checkCircle" : ok === false ? "xCircle" : "slashCircle"} /></span>
      <div className="text">
        <h2>{model.label}<span className="muted mono custom-model-name">{model.model}</span></h2>
        <p className="selectable">{`${model.base_url}, run through ${HARNESS[model.harnessUsed]}.${model.key ? ` Key ${model.key}.` : ""}`}</p>
        <p className="selectable">{text}</p>
      </div>
      <div className="row">
        <button className="small" disabled={busy} onClick={() => void test()}>{busy ? <span className="spinner" /> : null}{busy ? "Testing…" : "Test"}</button>
        <button className="small" onClick={() => editModel(model, reload)}>Edit</button>
        <button className="small danger" onClick={remove}>Remove</button>
        <Toggle checked={model.enabled} label={`Use ${model.label}`} onChange={async (enabled) => took(await attempt(() => bridge.post<Listing>("/custom-models/enable", { id: model.id, enabled })))} />
      </div>
    </div>
  );
}

const Note = ({ title, text }: { title?: string; text: string }) => <div className="set-row"><div className="text">{title ? <h2>{title}</h2> : null}<p>{text}</p></div></div>;

/** Settings, Custom models. Draws at once and fills in when the service has answered. */
export function CustomModelsSection() {
  const [models, setModels] = useState<CustomModel[] | "reading" | "failed">("reading");
  const here = useRef(true);
  const take = (listing: Listing | null | undefined) => { if (here.current) setModels(Array.isArray(listing?.models) ? listing.models : "failed"); };
  const reload = async () => take(await bridge.get<Listing>("/custom-models").catch(() => null));
  useEffect(() => {
    here.current = true;
    void reload();
    return () => { here.current = false; };
  }, []);
  return (
    <Section id="custom-models" title="Custom models"
      text="Your own model servers as agents: choose one for a task like any agent, or let routing send it work."
      actions={<button onClick={() => editModel(null, reload)}><Icon name="plus" />Add a model</button>}>
      <div className="table-box">
        {models === "reading" ? <Note text="Checking…" />
          : models === "failed" ? <Note text="Could not find out. The background service may be older than this window; restart it to add your own models." />
          : !models.length ? <Note title="None yet" text="Add a model server you run yourself, on this computer or another one on your network. Its tasks are run by Claude Code or Codex talking to your server instead of Anthropic or OpenAI, so they do not use your plan." />
          // A change that failed has said so in a toast, and the list stays as it was.
          : models.map((model) => <ModelRow key={model.id} model={model} reload={reload} took={(listing) => { if (listing) take(listing); }} />)}
      </div>
    </Section>
  );
}

// ---------------- adding and changing one ----------------

interface Form { label: string; api: Api; base_url: string; apiKey: string; clearKey: boolean; model: string; models: string[]; context_window: number; harness: Harness }

const Field = ({ title, help, children }: { title: string; help?: ReactNode; children: ReactNode }) => <label className="field"><span className="label">{title}</span>{children}{help ? <span className="help">{help}</span> : null}</label>;

/** What the server answered to Test or Fetch models, a line per step that worked. */
function TestLines({ test }: { test: TestResult }) {
  const lines = [
    test.reachable ? `The server answered in ${test.latencyMs} ms and lists ${test.models.length === 1 ? "1 model" : `${test.models.length} models`}.` : "",
    test.reply != null ? `${test.model} replied in ${test.completionMs} ms: "${test.reply.slice(0, 120)}"` : "",
    test.contextWindow ? `The server says its context window is ${test.contextWindow.toLocaleString()} tokens.` : "",
    test.harness?.ok ? `${HARNESS[test.harness.name]} can reach it at ${test.harness.path}.` : "",
  ].filter(Boolean);
  return (
    <div className="stack custom-result" role="status">
      <p className={test.ok ? "" : "error-text"}>{test.ok ? "It works." : test.error ?? "It did not answer."}</p>
      {lines.map((line) => <p key={line} className="help selectable">{line}</p>)}
    </div>
  );
}

/** Adds a model server (`existing` is null) or changes one. Test asks the server before anything is saved. */
function ModelDialog({ existing, close, done }: { existing: CustomModel | null; close: () => void; done: () => Promise<void> }) {
  const [form, setForm] = useState<Form>(() => ({
    label: existing?.label ?? "", api: existing?.api ?? "openai", base_url: existing?.base_url ?? "", apiKey: "", clearKey: false,
    model: existing?.model ?? "", models: existing?.models ?? [], context_window: existing?.context_window ?? 0, harness: existing?.harness ?? "auto",
  }));
  /** The models the server listed, to tick the ones offered when starting a task. The chosen one always is. */
  const [listed, setListed] = useState<string[]>(() => unique([...(existing?.health.models ?? []), ...(existing?.models ?? [])]));
  const [busy, setBusy] = useState<"" | "list" | "test" | "save">("");
  const [result, setResult] = useState<TestResult | null>(null);
  const set = (change: Partial<Form>) => setForm((before) => ({ ...before, ...change }));
  const body = () => ({ id: existing?.id, ...form, models: unique([form.model, ...form.models.filter((name) => listed.includes(name) || existing?.models.includes(name))]) });

  const ask = async (step: "list" | "test") => {
    setBusy(step);
    const test = await attempt(() => bridge.post<TestResult>(`/custom-models/${step}`, body()));
    setBusy("");
    if (!test) return;
    const found = test.models ?? [];
    if (found.length) setListed(unique([...found, ...form.models]));
    // Only what was left empty is filled in; the form may have been typed in while the server was asked.
    setForm((before) => ({ ...before, model: before.model || found[0] || "", context_window: before.context_window || test.contextWindow || 0 }));
    setResult(test);
  };
  const save = async () => {
    setBusy("save");
    const saved = await attempt(() => bridge.post<{ notice?: string }>("/custom-models/save", body()), existing ? "Saved" : `${form.label || "The model"} added`);
    setBusy("");
    if (!saved) return;
    // Its address now leads to another server, and the key kept for the old one was removed: shown
    // as long as a failure is, since the model may not work until a key is typed.
    if (saved.notice) toast(saved.notice, "error");
    close();
    await done();
  };
  const waiting = (step: typeof busy, idle: string, doing: string) => (busy === step ? <><span className="spinner" />{doing}</> : idle);
  const used = harnessFor(form.api, form.harness);

  return (
    <>
      <div className="dialog-head"><h1 id="dialog-title" className="grow">{existing ? `Edit ${existing.label}` : "Add a model"}</h1></div>
      <div className="dialog-body">
        {existing ? null : (
          <div className="row wrap"><span className="help">Fill in for</span>
            {PRESETS.map(([name, api, base_url]) => <button key={name} className="small" onClick={() => set({ api, base_url, label: form.label || name })}>{name}</button>)}</div>
        )}
        <div className="dialog-grid">
          <Field title="Name"><input autoFocus spellCheck={false} placeholder="Ollama on the homelab" value={form.label} onChange={(event) => set({ label: event.target.value })} /></Field>
          <Field title="Kind of API"><select value={form.api} onChange={(event) => set({ api: event.target.value as Api })}>{APIS.map(([value, text]) => <option key={value} value={value}>{text}</option>)}</select></Field>
        </div>
        <Field title="Address" help="For a server on another computer use its name or address, such as http://homelab:11434 or a Tailscale name. Ollama answers only on its own computer unless it was started with OLLAMA_HOST=0.0.0.0.">
          <input className="mono" spellCheck={false} placeholder="http://localhost:11434" value={form.base_url} onChange={(event) => set({ base_url: event.target.value })} /></Field>
        <div className="field">
          <Field title="API key" help={existing?.key ? undefined : "Kept in its own file in Switchyard's folder, not in the settings, and never shown again in full."}>
            <input type="password" autoComplete="off" spellCheck={false} disabled={form.clearKey} placeholder={existing?.key ? `Saved (${existing.key}). Type a new one to replace it.` : "Only if the server asks for one"} value={form.apiKey} onChange={(event) => set({ apiKey: event.target.value })} /></Field>
          {existing?.key ? <div className="row"><label className="row help custom-model-pick"><input type="checkbox" checked={form.clearKey} onChange={(event) => set({ clearKey: event.target.checked, apiKey: "" })} />Remove the saved key</label></div> : null}
        </div>
        <div className="field">
          <span className="label">Model</span>
          <div className="row">
            <input className="mono" aria-label="Model" list="custom-model-options" spellCheck={false} placeholder="qwen3-coder:30b" value={form.model} onChange={(event) => set({ model: event.target.value.trim() })} />
            <button className="small" disabled={busy !== ""} onClick={() => void ask("list")}>{waiting("list", "Fetch models", "Fetching…")}</button>
          </div>
          <datalist id="custom-model-options">{listed.map((name) => <option key={name} value={name} />)}</datalist>
          <span className="label">Offered for new tasks</span>
          <div className="custom-model-list">
            {listed.length ? listed.map((name) => (
              <label key={name} className="row custom-model-pick">
                <input type="checkbox" checked={name === form.model || form.models.includes(name)} disabled={name === form.model}
                  onChange={(event) => set({ models: event.target.checked ? unique([...form.models, name]) : form.models.filter((other) => other !== name) })} />
                <span className="mono">{name}</span>
              </label>
            )) : <span className="help">Fetch the list to offer more than one model of this server for new tasks.</span>}
          </div>
        </div>
        <div className="dialog-grid">
          <Field title="Context window (tokens)" help="Leave empty for 65,536. Agents need room for their instructions and tools: give the model at least 64k (in Ollama, OLLAMA_CONTEXT_LENGTH=65536 on the server).">
            <input type="number" min={0} step={1024} placeholder="65536" value={form.context_window || ""} onChange={(event) => set({ context_window: Math.max(0, Math.round(Number(event.target.value) || 0)) })} /></Field>
          <Field title="Runs its tasks" help={used === "claude"
            ? "Claude Code talks to the server's /v1/messages (Anthropic's API). Ollama 0.14, LM Studio 0.4.1, llama.cpp and vLLM have it."
            : "Codex talks to the server's /v1/responses (OpenAI's Responses API). Ollama 0.13.3, LM Studio 0.3.29 and vLLM have it."}>
            <select value={form.harness} onChange={(event) => set({ harness: event.target.value as Harness })}>
              <option value="auto">{`Automatic (${HARNESS[harnessFor(form.api, "auto")]})`}</option><option value="claude">Claude Code</option><option value="codex">Codex</option>
            </select></Field>
        </div>
        {result ? <TestLines test={result} /> : null}
      </div>
      <div className="dialog-foot">
        <button disabled={busy !== ""} onClick={() => void ask("test")}>{waiting("test", "Test", "Testing…")}</button>
        <span className="grow" />
        <button onClick={close}>Cancel</button>
        <button className="primary" disabled={busy !== ""} onClick={() => void save()}>{waiting("save", existing ? "Save" : "Add", "Saving…")}</button>
      </div>
    </>
  );
}

function editModel(existing: CustomModel | null, done: () => Promise<void>): void {
  openDialog((close) => <ModelDialog existing={existing} close={close} done={done} />, "wide");
}
