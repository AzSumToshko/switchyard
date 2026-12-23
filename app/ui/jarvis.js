// Jarvis, the voice assistant: its block in the sidebar (what it is doing, what it heard and
// said, mute, hold to talk, yes/no for a question) and its section in Settings.
// The daemon does the work (src/jarvis.ts); this only shows its state and sends the buttons.

ICONS.mic = ["M8 10.25a2.25 2.25 0 0 0 2.25-2.25V4.25a2.25 2.25 0 1 0-4.5 0V8A2.25 2.25 0 0 0 8 10.25z", "M4.25 7.75a3.75 3.75 0 0 0 7.5 0", "M8 11.5v2"];
ICONS.micOff = ["M10.25 7.25v-3a2.25 2.25 0 0 0-4.4-.65", "M5.75 6.5V8a2.25 2.25 0 0 0 3.6 1.8", "M4.25 7.75a3.75 3.75 0 0 0 6.2 2.85", "M8 11.5v2", "M2.75 2.75l10.5 10.5"];

const VOICE_STATES = {
  off: "Off",
  not_installed: "Not installed",
  installing: "Installing",
  starting: "Starting",
  listening: "Listening",
  heard: "Heard you",
  thinking: "Thinking",
  speaking: "Speaking",
  muted: "Muted",
  failed: "Stopped",
};

const voice = { status: null, signature: "", timer: null };

/** Reads Jarvis's state often while it is on, rarely while it is off. */
async function pollVoice() {
  clearTimeout(voice.timer);
  try {
    voice.status = await bridge.get("/voice");
  } catch {
    voice.status = null;
  }
  renderVoice();
  const busy = voice.status?.enabled || voice.status?.install?.state === "running";
  voice.timer = setTimeout(pollVoice, document.hidden ? 5000 : busy ? 700 : 5000);
}

function voicePost(path, body) {
  return attempt(async () => {
    voice.status = { ...voice.status, ...(await bridge.post(path, body)) };
    renderVoice();
  });
}

/** Recent enough to still be worth showing. */
const fresh = (item) => item && Date.now() - item.at < 120_000;

function voiceBlock(s) {
  const state = s.state;
  const label = VOICE_STATES[state] ?? state;
  const live = ["listening", "heard", "thinking", "speaking", "muted"].includes(state);
  const talk = h("button", { class: "small", disabled: !live, title: "Hold while you speak. No need to say the name." }, icon("mic", 14), "Hold to talk");
  // Push-to-talk lasts as long as the button is held, wherever the pointer goes meanwhile.
  talk.addEventListener("pointerdown", (event) => {
    talk.setPointerCapture(event.pointerId);
    talk.classList.add("on");
    void bridge.post("/voice/ptt", { on: true }).catch(() => {});
  });
  const release = () => {
    if (!talk.classList.contains("on")) return;
    talk.classList.remove("on");
    void bridge.post("/voice/ptt", { on: false }).catch(() => {});
  };
  talk.addEventListener("pointerup", release);
  talk.addEventListener("pointercancel", release);
  const muteButton = iconButton(s.muted ? "micOff" : "mic", s.muted ? "Listen again" : "Stop listening", () => voicePost(s.muted ? "/voice/unmute" : "/voice/mute"));
  muteButton.disabled = !live;
  // The wrap keeps at least 16 between the block and what is above it, and pushes it to the bottom.
  return h("div", { class: "side-voice-wrap" }, h("div", { class: `side-voice is-${state}`, role: "status", "aria-live": "polite" },
    h("div", { class: "side-voice-head" },
      h("span", { class: `voice-dot is-${state}` }),
      h("span", { class: "voice-name" }, "Jarvis"),
      h("span", { class: "voice-state grow truncate", title: s.error ?? "" }, state === "thinking" ? h("span", { class: "spinner" }) : null, label),
      muteButton),
    s.partial && state === "heard" ? h("p", { class: "voice-heard" }, `“${s.partial}…”`) : fresh(s.heard) ? h("p", { class: "voice-heard", title: s.heard.text }, `“${s.heard.text}”`) : null,
    s.pending ? h("div", { class: "voice-ask" },
      h("p", null, s.pending.question),
      h("div", { class: "row" },
        h("button", { class: "small primary", onclick: () => voicePost("/voice/confirm", { yes: true }) }, "Yes"),
        h("button", { class: "small", onclick: () => voicePost("/voice/confirm", { yes: false }) }, "No"))) : null,
    fresh(s.reply) && !s.pending ? h("p", { class: "voice-reply", title: s.reply.text }, s.reply.text) : null,
    (state === "failed" || state === "not_installed") ? h("p", { class: "voice-error" }, s.error ?? s.problem ?? "", " ", h("a", { href: "#", onclick: (event) => { event.preventDefault(); setView("settings"); setTimeout(() => $("set-voice")?.scrollIntoView({ block: "start" }), 50); } }, "Settings")) : null,
    state === "installing" ? h("p", { class: "voice-heard" }, s.install?.message ?? "") : null,
    live ? talk : null));
}

/** The block sits above the sidebar's foot. The sidebar is redrawn often, so it is put back each time. */
function renderVoice() {
  const sidebar = $("sidebar");
  if (!sidebar) return;
  const s = voice.status;
  const show = s && (s.enabled || s.install?.state === "running");
  const signature = show ? JSON.stringify([s.state, s.muted, s.error, s.partial, s.heard, s.reply, s.pending, s.install?.message, s.problem, fresh(s.heard), fresh(s.reply)]) : "";
  let block = sidebar.querySelector(".side-voice-wrap");
  if (!show) {
    block?.remove();
    voice.signature = "";
    return;
  }
  if (block && signature === voice.signature) return;
  // Pressing "Hold to talk" must not be cut short by a redraw.
  if (block?.querySelector("button.on")) return;
  voice.signature = signature;
  const next = voiceBlock(s);
  if (block) block.replaceWith(next);
  else {
    const foot = sidebar.querySelector(".side-foot");
    if (foot) foot.before(next);
    else sidebar.append(next);
  }
}

new MutationObserver(() => {
  if (voice.status?.enabled && !$("sidebar").querySelector(".side-voice-wrap")) {
    voice.signature = "";
    renderVoice();
  }
}).observe(document.getElementById("sidebar"), { childList: true });

// ---------------- settings ----------------

const VOICE_MODELS = [
  ["large-v3-turbo", "Whisper large-v3-turbo (recommended: fast on a graphics card, 1.6 GB)"],
  ["large-v3", "Whisper large-v3 (a little more accurate, slower, 3 GB)"],
  ["medium", "Whisper medium (for a computer without a graphics card)"],
  ["small", "Whisper small (fastest, least accurate)"],
];

/** Claude's models, then the user's own (custom.js): choosing one of those keeps Claude as the fallback. */
function brainSelect(config, dirty) {
  const v = config.voice;
  const own = Object.entries(config.custom_models ?? {}).filter(([, model]) => model.enabled !== false);
  const current = v.brain_custom ? `custom:${v.brain_custom}` : v.brain_model;
  const options = [["haiku", "Claude Haiku"], ["sonnet", "Claude Sonnet"], ...own.map(([id, model]) => [`custom:${id}`, `${model.label} (${model.model})`])];
  if (v.brain_custom && !options.some(([value]) => value === current)) options.push([current, `${v.brain_custom} (turned off or removed)`]);
  return h("select", { "aria-label": "Answers come from", onchange: (event) => {
    const value = event.target.value;
    if (value.startsWith("custom:")) v.brain_custom = value.slice(7);
    else { v.brain_custom = ""; v.brain_model = value; }
    dirty();
  } }, options.map(([value, text]) => h("option", { value, selected: value === current }, text)));
}

function voiceSection(config, dirty) {
  config.voice ??= {};
  const v = config.voice;
  const s = voice.status ?? {};
  const install = s.install ?? {};
  const installing = install.state === "running";
  const mics = h("select", { "aria-label": "Microphone", onchange: (event) => { v.mic = event.target.value; dirty(); } }, h("option", { value: "default", selected: v.mic === "default" }, "Windows default"));
  // The list comes from the speech service, so it is there only once voice is installed.
  bridge.get("/voice/mics").then((found) => {
    for (const mic of found ?? []) mics.append(h("option", { value: mic.name, selected: v.mic === mic.name }, mic.name + (mic.default ? " (default)" : "")));
    if (v.mic !== "default" && ![...mics.options].some((o) => o.value === v.mic)) mics.append(h("option", { value: v.mic, selected: true }, `${v.mic} (not found)`));
  }).catch(() => {});
  const select = (key, options, label) => h("select", { "aria-label": label, onchange: (event) => { v[key] = event.target.value; dirty(); } }, options.map(([value, text]) => h("option", { value, selected: v[key] === value }, text)));
  const row = (title, text, control) => h("div", { class: "set-row" }, h("div", { class: "text" }, h("h2", null, title), h("p", null, text)), control);
  const languages = (v.languages ?? ["bg", "en"]).join(",");
  const installText = installing
    ? install.message
    : install.state === "failed" ? install.message
    : s.installed ? `Installed in ${s.dir}.${s.device ? ` Running on the ${s.device === "cuda" ? "graphics card" : "processor"} (${s.compute}).` : ""}${s.gpuNote ? ` ${s.gpuNote}.` : ""}`
    : "The speech service runs on this computer. Installing sets up Python and downloads the speech model and two offline voices, about 2 GB in all. It needs uv.";
  return h("section", null,
    h("div", { class: "section-head" }, h("div", { class: "grow" }, h("h2", null, "Voice"), h("p", null, "Say “Jarvis” (or “Джарвис”) and then what you want, in Bulgarian or English: what is running, start a task, stop one, put the computer to sleep. Listening and speech recognition happen on this computer and nothing is recorded. What you say after the name is sent to Claude, or to your own model if you chose one, to understand it. Stopping work or sleeping always asks first."))),
    h("div", { class: "table-box" },
      h("div", { class: "set-row" }, h("div", { class: "text" }, h("h2", null, "Speech service"),
          h("p", null, installText),
          installing && install.progress != null ? meter(install.progress, null, "margin-top-8px") : null),
        h("button", { disabled: installing, onclick: () => voicePost("/voice/install").then(() => setTimeout(() => void renderSettings(), 300)) }, installing ? "Installing" : s.installed ? "Install again" : "Install voice")),
      row("Listen for Jarvis", "Keeps the microphone open and listens for the name. Saved with Save changes.",
        toggle(v.enabled === true, (value) => { v.enabled = value; dirty(); }, "Listen for Jarvis")),
      row("Wake word", "The name it answers to. Jarvis also hears “Джарвис”. Separate several names with commas.",
        h("input", { value: v.wake_word ?? "jarvis", spellcheck: false, "aria-label": "Wake word", class: "max-width-220px", oninput: (event) => { v.wake_word = event.target.value.trim() || "jarvis"; dirty(); } })),
      row("Languages", "What you will speak. With both, each command's language is found by itself and the reply is in the same one.",
        h("select", { "aria-label": "Languages", onchange: (event) => { v.languages = event.target.value.split(","); dirty(); } },
          [["bg,en", "Bulgarian and English"], ["bg", "Bulgarian"], ["en", "English"]].map(([value, text]) => h("option", { value, selected: languages === value }, text)))),
      row("Microphone", "The one it listens on. Muting closes it.", mics),
      row("Speech model", "Turns what you say into text. Changing it downloads the new one with Install again.", select("model", VOICE_MODELS, "Speech model")),
      row("Run the model on", "The graphics card answers in about a third of a second; the processor takes a few seconds.", select("device", [["auto", "Graphics card when it works"], ["cuda", "Graphics card only"], ["cpu", "Processor only"]], "Run the model on")),
      row("Spoken replies", "Offline voices run on this computer. The online voices sound more natural but send the reply's text to Microsoft.",
        select("tts", [["piper", "Offline voice (Piper)"], ["edge", "Online voice (Microsoft Edge)"], ["windows", "Windows voice"], ["off", "Do not speak, only show"]], "Spoken replies")),
      row("Answers come from", `The model that understands commands. Haiku is the quickest. One of your own models (Settings, Custom models) keeps commands off Claude; when it does not answer, Claude ${v.brain_model === "sonnet" ? "Sonnet" : "Haiku"} does.${s.brainNote ? ` Last time: ${s.brainNote}` : ""}`,
        brainSelect(config, dirty)),
      row("Follow-up without the name (seconds)", "After a reply, the next words need no wake word for this long. 0 turns this off.",
        h("input", { type: "number", min: 0, max: 60, value: v.followup_seconds ?? 6, oninput: (event) => { v.followup_seconds = Math.max(0, Number(event.target.value) || 0); dirty(); } })),
      s.state && ["listening", "muted", "speaking"].includes(s.state) ? row("Try it", "Says a sentence in each language with the chosen voice.",
        h("button", { onclick: () => attempt(async () => { await bridge.post("/voice/say", { text: "Здравей, аз съм Джарвис.", lang: "bg" }); await bridge.post("/voice/say", { text: "Hello, I am Jarvis.", lang: "en" }); }) }, "Speak")) : null));
}

void pollVoice();
