// Custom models (src/custom.ts): model servers of the user's own (Ollama, LM Studio, llama.cpp,
// vLLM, on this computer or another) that take tasks like any agent. Here: the Settings section
// that lists them with whether each answers, and the dialog that adds, changes and tests one.
// Every change here is saved at once, so it does not wait for the page's Save changes.

const CUSTOM_APIS = [
  ["openai", "OpenAI-compatible (LM Studio, llama.cpp, vLLM, Ollama)"],
  ["anthropic", "Anthropic-compatible (/v1/messages)"],
  ["ollama", "Ollama's own API"],
];
const CUSTOM_HARNESS = { claude: "Claude Code", codex: "Codex" };
// Where each server listens unless told otherwise, so adding one is mostly picking it.
const CUSTOM_PRESETS = [
  ["Ollama", "ollama", "http://localhost:11434"],
  ["LM Studio", "openai", "http://localhost:1234"],
  ["llama.cpp", "openai", "http://localhost:8080"],
  ["vLLM", "openai", "http://localhost:8000"],
];

const harnessFor = (api, harness) => (harness === "claude" || harness === "codex" ? harness : api === "openai" ? "codex" : "claude");

/** Whether the server answered at its last check, in words, and the matching mark. */
function customHealthText(model) {
  const health = model.health ?? { state: "unknown" };
  if (!model.enabled) return [null, "Turned off: not offered for tasks."];
  if (health.state === "ok") return [true, `Answers${health.latencyMs != null ? ` in ${health.latencyMs} ms` : ""}, checked ${formatAgo(health.checkedAt) || "now"}.`];
  if (health.state === "down") return [false, `Does not answer: ${health.error ?? "no reply"}`];
  return [null, "Not checked yet."];
}

/** Settings, Custom models. Draws at once and fills in when the service has answered. */
function customModelsSection(section) {
  const box = h("div", { class: "table-box" }, h("div", { class: "set-row" }, h("div", { class: "text" }, h("p", null, "Checking…"))));
  let models = [];
  const draw = () => {
    if (!models.length) {
      return fill(box, h("div", { class: "set-row" }, h("div", { class: "text" },
        h("h2", null, "None yet"),
        h("p", null, "Add a model server you run yourself, on this computer or another one on your network. Its tasks are run by Claude Code or Codex talking to your server instead of Anthropic or OpenAI, so they do not use your plan."))));
    }
    fill(box, models.map((model) => {
      const [ok, text] = customHealthText(model);
      const harness = CUSTOM_HARNESS[model.harnessUsed] ?? model.harnessUsed;
      return h("div", { class: "health-row" },
        h("span", { class: `status ${ok === true ? "ok" : ok === false ? "bad" : "idle"}` }, icon(ok === true ? "checkCircle" : ok === false ? "xCircle" : "slashCircle")),
        h("div", { class: "text" },
          h("h2", null, model.label, h("span", { class: "muted mono custom-model-name" }, model.model)),
          h("p", { class: "selectable" }, `${model.base_url}, run through ${harness}.${model.key ? ` Key ${model.key}.` : ""}`),
          h("p", { class: "selectable" }, text)),
        h("div", { class: "row" },
          h("button", { class: "small", onclick: () => testStored(model) }, "Test"),
          h("button", { class: "small", onclick: () => editCustomModel(model, reload) }, "Edit"),
          h("button", { class: "small danger", onclick: () => confirmAction(`Remove ${model.label}?`, "Its settings and saved key are deleted. Tasks it already ran stay in the list.", "Remove", async () => {
            const result = await attempt(() => bridge.post("/custom-models/remove", { id: model.id }), `${model.label} removed`);
            if (result) { models = result.models ?? []; draw(); }
          }) }, "Remove"),
          toggle(model.enabled, async (value) => {
            const result = await attempt(() => bridge.post("/custom-models/enable", { id: model.id, enabled: value }));
            if (result) { models = result.models ?? []; draw(); }
          }, `Use ${model.label}`)));
    }));
  };
  const testStored = async (model) => {
    toast(`Testing ${model.label}…`);
    const result = await attempt(() => bridge.post("/custom-models/test", { id: model.id }));
    if (!result) return;
    toast(result.ok ? `${model.label} answered in ${result.completionMs ?? result.latencyMs} ms` : result.error ?? "It did not answer.", result.ok ? undefined : "error");
    await reload();
  };
  const reload = async () => {
    const result = await bridge.get("/custom-models").catch(() => null);
    if (!result || !Array.isArray(result.models)) {
      return fill(box, h("div", { class: "set-row" }, h("div", { class: "text" }, h("p", null, "Could not find out. The background service may be older than this window; restart it to add your own models."))));
    }
    models = result.models;
    draw();
  };
  void reload();
  return section("custom-models", "Custom models",
    "Your own model servers as agents. Choose one for a task like any agent, or let routing send it work. Changes here take effect at once.",
    box,
    [h("button", { onclick: () => editCustomModel(null, reload) }, icon("plus"), "Add a model")]);
}

/** Adds a model server (existing is null) or changes one. Test asks the server before anything is saved. */
function editCustomModel(existing, done) {
  const form = {
    label: existing?.label ?? "",
    api: existing?.api ?? "openai",
    base_url: existing?.base_url ?? "",
    apiKey: "",
    clearKey: false,
    model: existing?.model ?? "",
    models: [...(existing?.models ?? [])],
    context_window: existing?.context_window ?? 0,
    harness: existing?.harness ?? "auto",
  };
  let listed = [...new Set([...(existing?.health?.models ?? []), ...form.models])];
  const result = h("div", { class: "stack custom-result" });
  const modelList = h("div", { class: "custom-model-list" });
  const options = h("datalist", { id: "custom-model-options" });
  const busy = { test: false };

  const input = (key, props = {}) => h("input", { value: form[key] ?? "", spellcheck: false, ...props, oninput: (event) => { form[key] = event.target.value; } });
  const label = input("label", { placeholder: "Ollama on the homelab", "aria-label": "Name" });
  const address = input("base_url", { placeholder: "http://localhost:11434", "aria-label": "Address", class: "mono" });
  const api = h("select", { "aria-label": "Kind of API", onchange: (event) => { form.api = event.target.value; drawHarness(); } },
    CUSTOM_APIS.map(([value, text]) => h("option", { value, selected: form.api === value }, text)));
  const key = h("input", { type: "password", autocomplete: "off", spellcheck: false, "aria-label": "API key",
    placeholder: existing?.key ? `Saved (${existing.key}). Type a new one to replace it.` : "Only if the server asks for one",
    oninput: (event) => { form.apiKey = event.target.value; } });
  const model = h("input", { value: form.model, list: "custom-model-options", spellcheck: false, class: "mono", "aria-label": "Model", placeholder: "qwen3-coder:30b",
    oninput: (event) => { form.model = event.target.value.trim(); drawModels(); } });
  const contextInput = h("input", { type: "number", min: 0, step: 1024, value: form.context_window || "", placeholder: "65536", "aria-label": "Context window",
    oninput: (event) => { form.context_window = Math.max(0, Math.round(Number(event.target.value) || 0)); } });
  const harness = h("select", { "aria-label": "Runs its tasks", onchange: (event) => { form.harness = event.target.value; drawHarness(); } });
  const harnessHelp = h("span", { class: "help" });

  const drawHarness = () => {
    fill(harness,
      h("option", { value: "auto", selected: form.harness === "auto" }, `Automatic (${CUSTOM_HARNESS[harnessFor(form.api, "auto")]})`),
      h("option", { value: "claude", selected: form.harness === "claude" }, "Claude Code"),
      h("option", { value: "codex", selected: form.harness === "codex" }, "Codex"));
    const used = harnessFor(form.api, form.harness);
    harnessHelp.textContent = used === "claude"
      ? "Claude Code talks to the server's /v1/messages (Anthropic's API). Ollama 0.14, LM Studio 0.4.1, llama.cpp and vLLM have it."
      : "Codex talks to the server's /v1/responses (OpenAI's Responses API). Ollama 0.13.3, LM Studio 0.3.29 and vLLM have it.";
  };
  // The models the server listed, to tick the ones offered when starting a task. The chosen one always is.
  const drawModels = () => {
    fill(options, listed.map((name) => h("option", { value: name })));
    if (!listed.length) return fill(modelList, h("span", { class: "help" }, "Fetch the list to offer more than one model of this server for new tasks."));
    fill(modelList, listed.map((name) => {
      const chosen = name === form.model;
      return h("label", { class: "row custom-model-pick" },
        h("input", { type: "checkbox", checked: chosen || form.models.includes(name), disabled: chosen, onchange: (event) => {
          form.models = event.target.checked ? [...new Set([...form.models, name])] : form.models.filter((m) => m !== name);
        } }),
        h("span", { class: "mono" }, name));
    }));
  };
  const body = () => ({ id: existing?.id, ...form, models: [...new Set([form.model, ...form.models.filter((m) => listed.includes(m) || existing?.models?.includes(m))])].filter(Boolean) });

  const showResult = (test) => {
    const lines = [];
    if (test.reachable) lines.push(`The server answered in ${test.latencyMs} ms and lists ${test.models.length === 1 ? "1 model" : `${test.models.length} models`}.`);
    if (test.reply != null) lines.push(`${test.model} replied in ${test.completionMs} ms: "${test.reply.slice(0, 120)}"`);
    if (test.contextWindow) lines.push(`The server says its context window is ${test.contextWindow.toLocaleString()} tokens.`);
    if (test.harness?.ok) lines.push(`${CUSTOM_HARNESS[test.harness.name]} can reach it at ${test.harness.path}.`);
    fill(result,
      h("p", { class: test.ok ? "" : "error-text" }, test.ok ? "It works." : test.error ?? "It did not answer."),
      lines.map((line) => h("p", { class: "help selectable" }, line)));
  };
  const fetchModels = async (button, full) => {
    if (busy.test) return;
    busy.test = true;
    const before = button.textContent;
    button.disabled = true;
    fill(button, h("span", { class: "spinner" }), full ? "Testing…" : "Fetching…");
    const test = await attempt(() => bridge.post(full ? "/custom-models/test" : "/custom-models/list", body()));
    busy.test = false;
    button.disabled = false;
    button.textContent = before;
    if (!test) return;
    if (test.models?.length) {
      listed = [...new Set([...test.models, ...form.models])];
      if (!form.model) { form.model = test.models[0]; model.value = form.model; }
    }
    if (test.contextWindow && !form.context_window) { form.context_window = test.contextWindow; contextInput.value = String(test.contextWindow); }
    drawModels();
    showResult(test);
  };

  const field = (title, control, help) => h("label", { class: "field" }, h("span", { class: "label" }, title), control, help ? (typeof help === "string" ? h("span", { class: "help" }, help) : help) : null);
  const fetchButton = h("button", { class: "small", onclick: (event) => { event.preventDefault(); void fetchModels(fetchButton, false); } }, "Fetch models");
  const testButton = h("button", { onclick: () => void fetchModels(testButton, true) }, "Test");

  openDialog((close) => [
    h("div", { class: "dialog-head" }, h("h1", { id: "dialog-title", class: "grow" }, existing ? `Edit ${existing.label}` : "Add a model")),
    h("div", { class: "dialog-body" },
      existing ? null : h("div", { class: "row wrap" }, h("span", { class: "help" }, "Fill in for"),
        CUSTOM_PRESETS.map(([name, kind, url]) => h("button", { class: "small", onclick: () => {
          form.api = kind; api.value = kind;
          form.base_url = url; address.value = url;
          if (!form.label) { form.label = name; label.value = name; }
          drawHarness();
        } }, name))),
      h("div", { class: "dialog-grid" },
        field("Name", label),
        field("Kind of API", api)),
      field("Address", address, "For a server on another computer use its name or address, such as http://homelab:11434 or a Tailscale name. Ollama answers only on its own computer unless it was started with OLLAMA_HOST=0.0.0.0."),
      field("API key", key, existing?.key
        ? h("label", { class: "row help" }, h("input", { type: "checkbox", onchange: (event) => { form.clearKey = event.target.checked; key.disabled = event.target.checked; } }), "Remove the saved key")
        : "Kept in its own file in Switchyard's folder, not in the settings, and never shown again in full."),
      h("div", { class: "field" }, h("span", { class: "label" }, "Model"),
        h("div", { class: "row" }, model, fetchButton), options,
        h("span", { class: "label" }, "Offered for new tasks"), modelList),
      h("div", { class: "dialog-grid" },
        field("Context window (tokens)", contextInput, "Leave empty for 65,536. Agents need room for their instructions and tools: give the model at least 64k (in Ollama, OLLAMA_CONTEXT_LENGTH=65536 on the server)."),
        field("Runs its tasks", harness, harnessHelp)),
      result),
    h("div", { class: "dialog-foot" },
      testButton, h("span", { class: "grow" }),
      h("button", { onclick: close }, "Cancel"),
      h("button", { class: "primary", onclick: async () => {
        const saved = await attempt(() => bridge.post("/custom-models/save", body()), existing ? "Saved" : `${form.label || "The model"} added`);
        if (!saved) return;
        close();
        await done?.();
      } }, existing ? "Save" : "Add")),
  ], "wide");
  drawHarness();
  drawModels();
  label.focus();
}
