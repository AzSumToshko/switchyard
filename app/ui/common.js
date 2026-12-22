// Shared by the main window and the tray popup: the bridge to the daemon, DOM helpers,
// icons, formatters and small components.
// Inside the app, calls go through Tauri commands. In a plain browser (the dev server) they go
// through /api, so the UI can be worked on without rebuilding the app.
const TAURI = window.__TAURI__;

const bridge = {
  async api(method, path, body) {
    if (TAURI) return TAURI.core.invoke("api", { method, path, body: body ?? null });
    const res = await fetch(`/api${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
    return data;
  },
  get: (path) => bridge.api("GET", path),
  post: (path, body) => bridge.api("POST", path, body),

  /** Calls onState with {agents, tasks, usage} whenever the daemon state is refreshed. */
  subscribe(onState, onOffline) {
    if (TAURI) {
      TAURI.event.listen("state", (event) => onState(event.payload));
      TAURI.event.listen("offline", (event) => onOffline?.(event.payload));
      bridge.get("/state").then(onState).catch((err) => onOffline?.(String(err)));
      return;
    }
    const poll = () => bridge.get("/state").then(onState).catch((err) => onOffline?.(String(err.message ?? err)));
    poll();
    setInterval(poll, 1000);
  },
  invoke: (command, args) => (TAURI ? TAURI.core.invoke(command, args) : Promise.resolve(null)),
  listen: (event, handler) => TAURI?.event.listen(event, (e) => handler(e.payload)),
  async pickFolder(start) {
    if (!TAURI?.dialog) return null;
    return TAURI.dialog.open({ directory: true, multiple: false, defaultPath: start || undefined });
  },
};

// ---------------- DOM ----------------

const SVG_NS = "http://www.w3.org/2000/svg";

/**
 * Builds a DOM element. Text always goes in as text nodes, never as HTML:
 * task titles, prompts and agent output are untrusted.
 */
function h(tag, props, ...children) {
  const svg = props?.svg;
  const el = svg ? document.createElementNS(SVG_NS, tag) : document.createElement(tag);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value == null || value === false || key === "svg") continue;
    if (key === "class") el.setAttribute("class", value);
    else if (key === "style" && typeof value === "object") {
      // Custom properties (--art) can only be set through setProperty.
      for (const [name, v] of Object.entries(value)) name.startsWith("--") ? el.style.setProperty(name, v) : (el.style[name] = v);
    } else if (key === "list") el.setAttribute("list", value); // read-only as a property
    else if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else if (key === "dataset") Object.assign(el.dataset, value);
    else if (!svg && key in el) el[key] = value;
    else el.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  // A row that acts as a button can be reached with Tab and answers Enter and Space like one, unless it handles keys itself.
  if (props?.role === "button" && props.onclick && !props.onkeydown) {
    if (!el.hasAttribute("tabindex")) el.tabIndex = 0;
    el.addEventListener("keydown", (event) => {
      if (event.target !== el || (event.key !== "Enter" && event.key !== " ")) return;
      event.preventDefault();
      el.click();
    });
  }
  return el;
}

/**
 * What a list shows when it has no rows to show: it is loading, it is empty, or loading it
 * failed. One look for each on every page, so a failure never passes for an empty list.
 * `action` is { label, run, icon? }.
 */
/** Up and Down move through the rows of a list, Home and End jump to its ends. */
function arrowList(container, selector) {
  container.addEventListener("keydown", (event) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) || event.altKey || event.ctrlKey || event.metaKey) return;
    const rows = [...container.querySelectorAll(selector)];
    const at = rows.indexOf(document.activeElement);
    if (at < 0 || !rows.length) return;
    const next = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1 : Math.min(rows.length - 1, Math.max(0, at + (event.key === "ArrowDown" ? 1 : -1)));
    event.preventDefault();
    rows[next].focus();
    rows[next].scrollIntoView({ block: "nearest" });
  });
}

/** The arrow keys move to the nearest item in that direction, for things laid out on a surface and not in a list. */
function arrowSurface(container, selector) {
  container.addEventListener("keydown", (event) => {
    const step = { ArrowRight: [1, 0], ArrowLeft: [-1, 0], ArrowDown: [0, 1], ArrowUp: [0, -1] }[event.key];
    if (!step || event.altKey || event.ctrlKey || event.metaKey) return;
    const from = document.activeElement;
    if (!from?.matches?.(selector) || !container.contains(from)) return;
    const centre = (el) => { const box = el.getBoundingClientRect(); return [box.left + box.width / 2, box.top + box.height / 2]; };
    const [x, y] = centre(from);
    let best = null;
    for (const el of container.querySelectorAll(selector)) {
      if (el === from) continue;
      const [ex, ey] = centre(el);
      const along = (ex - x) * step[0] + (ey - y) * step[1];
      const across = Math.abs((ex - x) * step[1]) + Math.abs((ey - y) * step[0]);
      // Only what lies ahead counts, and something straight ahead beats something nearer but off to the side.
      if (along <= 4 || across > along * 2.5) continue;
      const cost = along + across * 2;
      if (!best || cost < best.cost) best = { el, cost };
    }
    event.preventDefault();
    if (best) { best.el.focus(); best.el.scrollIntoView({ block: "nearest", inline: "nearest" }); }
  });
}

/** Shown above data that is still on screen although the newest could not be read: what is seen is old, since when, and how to try again. */
function staleNote(readAt, retry) {
  return h("div", { class: "stale-note", role: "status" }, icon("alert", 14),
    h("span", { class: "grow" }, readAt ? `This is what was read at ${formatClock(readAt)}. The newest could not be loaded.` : "The newest could not be loaded; this is the last reading."),
    retry ? h("button", { class: "small", onclick: retry }, icon("refresh", 14), "Try again") : null);
}

function listState(kind, title, text, action) {
  return h("div", { class: `empty state-${kind}`, role: kind === "error" ? "alert" : "status" },
    kind === "loading" ? h("span", { class: "spinner" }) : kind === "error" ? h("span", { class: "status bad" }, icon("alert", 20)) : null,
    title ? h("h2", null, title) : null,
    text ? h("p", null, text) : null,
    action ? h("div", { class: "row" }, h("button", { class: kind === "empty" ? "primary" : "", onclick: action.run }, action.icon ? icon(action.icon, 14) : null, action.label)) : null);
}

/** replaceChildren that skips empty slots; the native one would print "null". */
function fill(el, ...children) {
  el.replaceChildren(...children.flat(Infinity).filter((child) => child != null && child !== false));
}

// ---------------- icons ----------------

// 16x16, 1.5px strokes. Each entry is one or more path strings.
const ICONS = {
  minus: ["M3.5 8h9"],
  bell: ["M4.5 11.5V7.5a3.5 3.5 0 0 1 7 0v4", "M3 11.5h10", "M6.75 13.5h2.5"],
  tasks: ["M2.5 3.5h4", "M7 8h6.5", "M7 12.5h6.5", "M3.5 5.5v7H5", "M3.5 8H5"],
  gauge: ["M2.5 11.5a5.5 5.5 0 1 1 11 0", "M8 11.5l2.6-3.9"],
  sliders: ["M2.5 4.5h5.5", "M11.5 4.5h2", "M2.5 11.5h2", "M8 11.5h5.5", "M9.75 3v3", "M6.25 10v3"],
  plus: ["M8 3.5v9", "M3.5 8h9"],
  x: ["M4.25 4.25l7.5 7.5", "M11.75 4.25l-7.5 7.5"],
  search: ["M7.25 12a4.75 4.75 0 1 0 0-9.5 4.75 4.75 0 0 0 0 9.5z", "M10.75 10.75L13.5 13.5"],
  check: ["M3.5 8.5l3 3 6-6.5"],
  checkCircle: ["M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12z", "M5.6 8.2l1.7 1.7 3.2-3.5"],
  xCircle: ["M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12z", "M6.1 6.1l3.8 3.8", "M9.9 6.1l-3.8 3.8"],
  slashCircle: ["M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12z", "M3.9 12.1l8.2-8.2"],
  clock: ["M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12z", "M8 5v3.2l2 1.3"],
  alert: ["M8 2.6l5.9 10.2H2.1z", "M8 6.6v2.9", "M8 11.3v.1"],
  stop: ["M4.75 4.75h6.5v6.5h-6.5z"],
  arrowUp: ["M8 12.5v-9", "M4.25 7.25L8 3.5l3.75 3.75"],
  arrowRight: ["M3 8h10", "M9.25 4.25L13 8l-3.75 3.75"],
  folder: ["M2 4.75c0-.7.55-1.25 1.25-1.25H6l1.5 1.5h5.25c.7 0 1.25.55 1.25 1.25v5.5c0 .7-.55 1.25-1.25 1.25h-9.5C2.55 13 2 12.45 2 11.75z"],
  refresh: ["M13.25 8a5.25 5.25 0 1 1-1.6-3.75", "M13.25 2.5v2.75H10.5"],
  copy: ["M5.75 5.75h7v7h-7z", "M3.25 10.25v-7h7"],
  chevronRight: ["M6 3.75L10.25 8 6 12.25"],
  chevronDown: ["M3.75 6L8 10.25 12.25 6"],
  open: ["M9.5 3h3.5v3.5", "M13 3L7.75 8.25", "M11 9.5V13H3V5h3.5"],
  terminal: ["M3.25 5.25L6 8l-2.75 2.75", "M8 11h4.75"],
  user: ["M8 8a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z", "M3.25 13.25c.55-2.2 2.45-3.25 4.75-3.25s4.2 1.05 4.75 3.25"],
  spark: ["M8 2.5v3", "M8 10.5v3", "M2.5 8h3", "M10.5 8h3"],
  more: ["M3.5 8.4a.4.4 0 1 0 0-.8.4.4 0 0 0 0 .8z", "M8 8.4a.4.4 0 1 0 0-.8.4.4 0 0 0 0 .8z", "M12.5 8.4a.4.4 0 1 0 0-.8.4.4 0 0 0 0 .8z"],
  branch: ["M4.5 4.75v6.5", "M4.5 4.75a1.25 1.25 0 1 0 0-2.5 1.25 1.25 0 0 0 0 2.5z", "M4.5 13.75a1.25 1.25 0 1 0 0-2.5 1.25 1.25 0 0 0 0 2.5z", "M11.5 6.25a1.25 1.25 0 1 0 0-2.5 1.25 1.25 0 0 0 0 2.5z", "M11.5 6.25c0 2.5-3 2.25-7 3.25"],
  loop: ["M3 7.5V6.75A2.25 2.25 0 0 1 5.25 4.5h7.25", "M10.5 2.5l2 2-2 2", "M13 8.5v.75a2.25 2.25 0 0 1-2.25 2.25H3.5", "M5.5 13.5l-2-2 2-2"],
  columns: ["M2.75 3.25h10.5v9.5H2.75z", "M8 3.25v9.5"],
  commit: ["M8 10.25a2.25 2.25 0 1 0 0-4.5 2.25 2.25 0 0 0 0 4.5z", "M2 8h3.75", "M10.25 8H14"],
  image: ["M2.75 3.25h10.5v9.5H2.75z", "M2.75 10.5l3-3 2.5 2.5 2-2 3 3", "M10.25 6.1v.01"],
  phone: ["M5 2.25h6v11.5H5z", "M7.5 11.75h1"],
  play: ["M5.25 3.75v8.5L12 8z"],
  pause: ["M5.75 3.75v8.5", "M10.25 3.75v8.5"],
  camera: ["M2.75 5.25h2.5l1-1.5h3.5l1 1.5h2.5v7H2.75z", "M8 10.75a2 2 0 1 0 0-4 2 2 0 0 0 0 4z"],
  bolt: ["M8.75 2.25L4 9h3.5l-.75 4.75L11.5 7H8z"],
  calendar: ["M2.75 4h10.5v9.25H2.75z", "M2.75 6.75h10.5", "M5.5 2.5v2.5", "M10.5 2.5v2.5"],
  trash: ["M3.25 4.5h9.5", "M6.25 4.5V3h3.5v1.5", "M4.5 4.5l.6 8.5h5.8l.6-8.5", "M6.75 7v3.75", "M9.25 7v3.75"],
  graph: ["M8 6.25a1.75 1.75 0 1 0 0-3.5 1.75 1.75 0 0 0 0 3.5z", "M3.5 13.25a1.75 1.75 0 1 0 0-3.5 1.75 1.75 0 0 0 0 3.5z", "M12.5 13.25a1.75 1.75 0 1 0 0-3.5 1.75 1.75 0 0 0 0 3.5z", "M7.1 6l-2.7 3.9", "M8.9 6l2.7 3.9"],
  review: ["M2.5 8s2-4 5.5-4 5.5 4 5.5 4-2 4-5.5 4-5.5-4-5.5-4z", "M8 9.75a1.75 1.75 0 1 0 0-3.5 1.75 1.75 0 0 0 0 3.5z"],
};

function icon(name, size = 16) {
  return h("svg", { svg: true, class: "icon", width: size, height: size, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", "stroke-width": 1.5, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" },
    (ICONS[name] ?? []).map((d) => h("path", { svg: true, d })));
}

// ---------------- agents and status ----------------

const cap = (text) => (text ? text[0].toUpperCase() + text.slice(1) : "");
const agentName = (id) => (id === "you" ? "You" : cap(id));

/** The product's own mark for a known agent; a person for you; a letter otherwise. */
function agentMark(id, size = 16) {
  const paths = typeof AGENT_MARKS !== "undefined" ? AGENT_MARKS[id] : null;
  if (paths) {
    return h("span", { class: `mark ${id}`, title: agentName(id) },
      h("svg", { svg: true, width: size, height: size, viewBox: "0 0 24 24", fill: "currentColor", "fill-rule": "evenodd", "aria-hidden": "true" }, paths.map((d) => h("path", { svg: true, d }))));
  }
  if (id === "you") return h("span", { class: "mark", title: "You" }, icon("user", size));
  return h("span", { class: "mark letter", style: { width: `${size}px`, height: `${size}px` }, title: agentName(id) }, (id[0] ?? "?").toUpperCase());
}

const agentLabel = (id, size = 16) => h("span", { class: "agent" }, agentMark(id, size), h("span", { class: "truncate" }, agentName(id)));

/** A command that resumes an agent's session in its folder, safe to paste into PowerShell: the folder is quoted literally, the id kept to the characters ids have. */
const resumeCommand = (provider, id, cwd) => {
  const safe = String(id).replace(/[^\w-]/g, "");
  const run = provider === "claude" ? `claude --resume ${safe}` : `codex resume ${safe}`;
  return cwd ? `Set-Location -LiteralPath '${String(cwd).replace(/'/g, "''")}'; ${run}` : run;
};
const ACTIVE = new Set(["scheduled", "queued", "running", "needs_approval", "paused"]);
const isActive = (task) => ACTIVE.has(task.status);
const STATUS = {
  scheduled: { label: "Scheduled", icon: "clock", tone: "idle" },
  queued: { label: "Queued", icon: "clock", tone: "idle" },
  running: { label: "Running", tone: "" },
  needs_approval: { label: "Needs approval", icon: "alert", tone: "warn" },
  paused: { label: "Paused", icon: "pause", tone: "warn" },
  done: { label: "Done", icon: "checkCircle", tone: "ok" },
  failed: { label: "Failed", icon: "xCircle", tone: "bad" },
  cancelled: { label: "Cancelled", icon: "slashCircle", tone: "idle" },
  interrupted: { label: "Interrupted", icon: "slashCircle", tone: "idle" },
};

function statusIcon(status) {
  const meta = STATUS[status] ?? { label: status, icon: "clock", tone: "idle" };
  return h("span", { class: `status ${meta.tone}`, title: meta.label }, status === "running" ? h("span", { class: "spinner" }) : icon(meta.icon));
}

/** The model a task runs on, read from its session options. */
/** What an active task is doing right now, in a few words. */
function activityLabel(task) {
  if (task.status === "scheduled") return task.scheduledReason ?? "Scheduled";
  if (task.status === "queued") return "Waiting for a free slot";
  if (task.status === "needs_approval") return "Paused until you answer";
  if (task.phase === "checking") return "Running the project's check";
  if (task.phase === "capturing") return "Taking a screenshot";
  return `${agentName(task.agent)} is working`;
}

const taskModel = (task) => task.settings?.model ?? null;
const taskEffort = (task) => task.settings?.effort ?? task.settings?.reasoning_effort ?? null;

// ---------------- formatting ----------------

function formatDuration(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(seconds / 3600)}h ${String(Math.floor((seconds % 3600) / 60)).padStart(2, "0")}m`;
}

/** A coarser duration for countdowns: "3h 08m", "2d 17h". */
function formatSpan(ms) {
  const minutes = Math.max(0, Math.round(ms / 60000));
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
  return `${Math.floor(minutes / 1440)}d ${Math.floor((minutes % 1440) / 60)}h`;
}

const taskElapsed = (task, now = Date.now()) => formatDuration((task.endedAt ?? now) - (task.startedAt ?? task.createdAt));

function formatAgo(time, now = Date.now()) {
  if (!time) return "";
  const minutes = Math.round((now - time) / 60000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / 1440)}d ago`;
}

function formatClock(time) {
  const date = new Date(time);
  const sameDay = date.toDateString() === new Date().toDateString();
  const clock = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return sameDay ? clock : `${date.toLocaleDateString([], { weekday: "short" })} ${clock}`;
}

function formatTokens(count) {
  if (count == null) return "";
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1000) return `${Math.round(count / 1000)}k`;
  return String(count);
}

const percent = (used) => Math.round(used * 100);
/** A usage reading that is current: read just now, or carried forward from one with what this computer used since. */
const usageLive = (snapshot) => snapshot.status === "ok" || snapshot.status === "estimated";
/** Says, in a tooltip, that a limit's value is an estimate. */
const ESTIMATE_NOTE = "Estimated: the last reading plus what this computer used since. Use on other devices shows at the next reading.";
const level = (used) => (used >= 0.9 ? "bad" : used >= 0.75 ? "warn" : "");

/**
 * Compares how much of a limit is used with how much of its window has passed.
 * Returns the elapsed fraction and, when usage is running ahead, when the limit would be hit.
 */
function pace(window, now = Date.now()) {
  if (!window.windowMs || !window.resetsAt) return null;
  const left = window.resetsAt - now;
  const elapsed = Math.min(1, Math.max(0, 1 - left / window.windowMs));
  if (window.used >= 1) return { elapsed, tone: "bad", text: `Limit reached. Resets in ${formatSpan(left)}.` };
  // Too early in the window to say anything about the rate.
  if (elapsed < 0.08 || window.used < 0.02) return { elapsed, tone: "", text: "" };
  const projected = window.used / elapsed;
  if (projected <= 1) return { elapsed, tone: "", text: `On pace to use about ${Math.min(100, Math.round(projected * 100))}% by the reset.` };
  const msToLimit = ((1 - window.used) / window.used) * (elapsed * window.windowMs);
  const early = left - msToLimit;
  return { elapsed, tone: early > window.windowMs * 0.1 ? "bad" : "warn", text: `At this rate the limit is reached in ${formatSpan(msToLimit)}, ${formatSpan(early)} before the reset.` };
}

/** A usage bar. `tick` marks how much of the window has elapsed. */
function meter(used, tick, extraClass = "") {
  return h("div", { class: `meter ${level(used)} ${extraClass}` },
    h("i", { style: { width: `${Math.min(100, Math.max(0, used * 100))}%` } }),
    tick != null ? h("b", { style: { left: `${Math.min(100, Math.max(0, tick * 100))}%` }, title: "Share of the window that has passed" }) : null);
}

// ---------------- markdown (agent replies) ----------------

function inlineMarkdown(text) {
  const out = [];
  const pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\([^)\n]+\))/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > last) out.push(text.slice(last, match.index));
    const token = match[0];
    if (token.startsWith("`")) out.push(h("code", null, token.slice(1, -1)));
    else if (token.startsWith("**")) out.push(h("b", null, token.slice(2, -2)));
    else {
      const [, label, target] = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      out.push(h("span", { class: "ref", title: target }, label));
    }
    last = match.index + token.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** Renders the common subset of markdown agents write, as DOM nodes (never as HTML). */
function markdown(source) {
  const root = h("div", { class: "md" });
  const parts = source.split(/```[^\n]*\n?/);
  parts.forEach((part, index) => {
    if (index % 2 === 1) return root.append(h("pre", null, part.replace(/\n$/, "")));
    let list = null;
    let paragraph = [];
    const flush = () => {
      if (paragraph.length) root.append(h("p", null, inlineMarkdown(paragraph.join(" "))));
      paragraph = [];
    };
    for (const raw of part.split("\n")) {
      const line = raw.trimEnd();
      const bullet = line.match(/^\s*(?:[-*]|(\d+)[.)])\s+(.*)$/);
      const heading = line.match(/^#{1,6}\s+(.*)$/);
      if (bullet) {
        flush();
        const tag = bullet[1] ? "ol" : "ul";
        if (!list || list.tagName.toLowerCase() !== tag) root.append((list = h(tag)));
        list.append(h("li", null, inlineMarkdown(bullet[2])));
        continue;
      }
      list = null;
      if (heading) {
        flush();
        root.append(h("div", { class: "h" }, inlineMarkdown(heading[1])));
      } else if (!line.trim()) flush();
      else paragraph.push(line.trim());
    }
    flush();
  });
  return root;
}

// ---------------- controls ----------------

/** An icon-only button. The label is its tooltip and its name for assistive technology. */
function iconButton(glyph, label, onclick, extraClass = "quiet") {
  return h("button", { class: `${extraClass} icon-button`, title: label, "aria-label": label, onclick }, icon(glyph));
}

/** A small menu anchored under an element. Closes on choice, outside click or Escape. */
function openMenu(anchor, items) {
  document.querySelector(".menu")?.remove();
  const menu = h("div", { class: "menu", role: "menu" }, items.map((item) =>
    item === "-" ? h("div", { class: "sep" })
    : h("button", { role: "menuitem", class: item.danger ? "danger" : "", disabled: item.disabled, title: item.hint ?? "", onclick: () => { close(); item.run(); } }, item.icon ? icon(item.icon) : null, item.label)));
  const close = () => {
    menu.remove();
    document.removeEventListener("mousedown", outside, true);
    document.removeEventListener("keydown", onKey, true);
    anchor.focus?.();
  };
  const outside = (event) => { if (!menu.contains(event.target)) close(); };
  const onKey = (event) => {
    const buttons = [...menu.querySelectorAll("button:not(:disabled)")];
    const index = buttons.indexOf(document.activeElement);
    if (event.key === "Escape") { event.stopPropagation(); close(); }
    else if (event.key === "ArrowDown") { event.preventDefault(); buttons[(index + 1) % buttons.length]?.focus(); }
    else if (event.key === "ArrowUp") { event.preventDefault(); buttons[(index - 1 + buttons.length) % buttons.length]?.focus(); }
  };
  document.body.append(menu);
  const box = anchor.getBoundingClientRect();
  menu.style.top = `${Math.min(box.bottom + 4, window.innerHeight - menu.offsetHeight - 8)}px`;
  menu.style.left = `${Math.max(8, Math.min(box.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 8))}px`;
  document.addEventListener("mousedown", outside, true);
  document.addEventListener("keydown", onKey, true);
  menu.querySelector("button:not(:disabled)")?.focus();
}

/** Keeps Tab inside a dialog and returns focus to where it was when the dialog closes. */
function trapFocus(container) {
  const previous = document.activeElement;
  const onKey = (event) => {
    if (event.key !== "Tab") return;
    const items = [...container.querySelectorAll("button, input, select, textarea, [tabindex]")].filter((el) => !el.disabled && el.offsetParent !== null);
    if (!items.length) return;
    const first = items[0], last = items.at(-1);
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  };
  container.addEventListener("keydown", onKey);
  return () => previous?.focus?.();
}

// ---------------- file changes ----------------

const DIFF_CONTEXT = 3;
const DIFF_MAX_LINES = 1600;

/**
 * Line diff of two texts: a list of { type: " " | "+" | "-", text, oldNo, newNo }.
 * Common leading and trailing lines are skipped first, which keeps the comparison small for typical edits.
 */
function lineDiff(oldText, newText) {
  const a = oldText ? oldText.replace(/\r\n/g, "\n").split("\n") : [];
  const b = newText ? newText.replace(/\r\n/g, "\n").split("\n") : [];
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const rows = [];
  for (let i = 0; i < start; i++) rows.push({ type: " ", text: a[i], oldNo: i + 1, newNo: i + 1 });

  const n = endA - start, m = endB - start;
  if (n > DIFF_MAX_LINES || m > DIFF_MAX_LINES) {
    // Too large to align line by line: show the middle as removed then added.
    for (let i = start; i < endA; i++) rows.push({ type: "-", text: a[i], oldNo: i + 1 });
    for (let j = start; j < endB; j++) rows.push({ type: "+", text: b[j], newNo: j + 1 });
  } else {
    // Longest common subsequence over the differing middle.
    const width = m + 1;
    const table = new Uint16Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        table[i * width + j] = a[start + i] === b[start + j] ? table[(i + 1) * width + j + 1] + 1 : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
      }
    }
    let i = 0, j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && a[start + i] === b[start + j]) { rows.push({ type: " ", text: a[start + i], oldNo: start + i + 1, newNo: start + j + 1 }); i++; j++; }
      else if (j < m && (i === n || table[i * width + j + 1] >= table[(i + 1) * width + j])) { rows.push({ type: "+", text: b[start + j], newNo: start + j + 1 }); j++; }
      else { rows.push({ type: "-", text: a[start + i], oldNo: start + i + 1 }); i++; }
    }
  }
  for (let k = 0; endA + k < a.length; k++) rows.push({ type: " ", text: a[endA + k], oldNo: endA + k + 1, newNo: endB + k + 1 });
  return rows;
}

/** One file's change as a collapsible diff, showing only the lines around each edit. */
function changeView(change, basePath, open) {
  const name = basePath && change.path.startsWith(basePath) ? change.path.slice(basePath.length).replace(/^[\\/]/, "") : change.path;
  const rows = change.truncated ? [] : lineDiff(change.oldText ?? "", change.newText);
  const added = rows.filter((r) => r.type === "+").length;
  const removed = rows.filter((r) => r.type === "-").length;
  const body = h("div", { class: "diff selectable", hidden: !open });

  const build = () => {
    if (body.childElementCount) return;
    if (change.truncated) return void body.append(h("div", { class: "diff-gap" }, "This file is too large to show here."));
    const keep = new Uint8Array(rows.length);
    rows.forEach((row, index) => {
      if (row.type === " ") return;
      for (let k = Math.max(0, index - DIFF_CONTEXT); k <= Math.min(rows.length - 1, index + DIFF_CONTEXT); k++) keep[k] = 1;
    });
    let skipped = 0;
    const flush = () => {
      if (skipped) body.append(h("div", { class: "diff-gap" }, `${skipped} unchanged ${skipped === 1 ? "line" : "lines"}`));
      skipped = 0;
    };
    rows.forEach((row, index) => {
      if (!keep[index]) return void skipped++;
      flush();
      body.append(h("div", { class: `diff-line ${row.type === "+" ? "add" : row.type === "-" ? "del" : ""}` },
        h("span", { class: "no" }, row.oldNo ?? ""), h("span", { class: "no" }, row.newNo ?? ""), h("span", { class: "code" }, `${row.type} ${row.text}`)));
    });
    flush();
    if (!added && !removed) body.append(h("div", { class: "diff-gap" }, "No line changes."));
  };
  if (open) build();

  const chevron = h("span", null, icon(open ? "chevronDown" : "chevronRight", 14));
  const head = h("div", { class: "change-head", role: "button", tabindex: 0, title: change.path },
    chevron, h("span", { class: "truncate" }, name),
    h("span", { class: "counts num" },
      change.oldText === null && !change.truncated ? h("span", { class: "faint" }, "new file") : null,
      added ? h("span", { class: "add" }, `+${added}`) : null, removed ? h("span", { class: "del" }, `−${removed}`) : null));
  const toggle = () => {
    body.hidden = !body.hidden;
    if (!body.hidden) build();
    fill(chevron, icon(body.hidden ? "chevronRight" : "chevronDown", 14));
  };
  head.addEventListener("click", toggle);
  head.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); toggle(); } });
  return h("div", { class: "change" }, head, body);
}

// ---------------- feedback ----------------

function toast(message, kind = "") {
  let host = document.querySelector(".toasts");
  if (!host) document.body.append((host = h("div", { class: "toasts", role: "status", "aria-live": "polite" })));
  const el = h("div", { class: `toast ${kind}` }, message);
  host.append(el);
  setTimeout(() => el.remove(), kind === "error" ? 6000 : 2600);
}

/** Runs an action and reports failure as a toast instead of an unhandled rejection. */
async function attempt(action, successMessage) {
  try {
    const result = await action();
    if (successMessage) toast(successMessage);
    return result ?? true;
  } catch (err) {
    toast(String(err?.message ?? err), "error");
    return undefined;
  }
}

async function copyText(text, what = "Copied") {
  await attempt(() => navigator.clipboard.writeText(text), what);
}

/** Keeps every running duration ticking without re-rendering its surroundings. */
setInterval(() => {
  const now = Date.now();
  for (const el of document.querySelectorAll("[data-start]")) el.textContent = formatDuration(now - Number(el.dataset.start));
}, 1000);

/** A duration that ticks while the task runs and freezes when it ends. */
function elapsedLabel(task) {
  const live = isActive(task);
  return h("span", { class: "num", dataset: live ? { start: task.startedAt ?? task.createdAt } : {} }, taskElapsed(task));
}
