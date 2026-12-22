// Tools for agents (src/toolbox): the browser, the servers and the questions agents work with.
// Three things live here: the Settings section that registers the tools with the agents' own
// programs and lists what is running now; a window to look on at an agent's browser, with Stop;
// and the dialog that puts an agent's question in front of the user.

/** What is running now. An older service, or the demo, answers with something else: then nothing is. */
async function toolsView() {
  const view = await bridge.get("/tools/view").catch(() => null);
  return { browsers: view?.browsers ?? [], servers: view?.servers ?? [], asks: view?.asks ?? [] };
}

/** The names Playwright's tools go by, next to the ones that replace them. */
async function showToolMapping() {
  const map = await attempt(() => bridge.get("/tools/playwright"));
  if (!Array.isArray(map)) return;
  openDialog((close) => [
    h("div", { class: "dialog-head" }, h("h1", { id: "dialog-title", class: "grow" }, "From Playwright to Switchyard")),
    h("div", { class: "dialog-body" },
      h("p", { class: "muted" }, "Agents that know Playwright's tools find the same work under these names. Nothing is turned off for you: remove Playwright from a program yourself once you are happy with these."),
      h("div", { class: "table-box" }, map.map(([from, to]) => h("div", { class: "set-row compact" },
        h("div", { class: "text mono tools-map-from" }, from), h("div", { class: "text mono" }, to))))),
    h("div", { class: "dialog-foot" }, h("span", { class: "grow" }), h("button", { class: "primary", onclick: close }, "Close")),
  ], "wide");
}

/** Looks on at one agent's browser: the page as it is now, drawn again every second. Nothing here touches the page. */
function watchBrowser(key, label) {
  const picture = h("img", { class: "tools-watch", alt: `What ${label} sees in its browser` });
  const where = h("p", { class: "help" }, "Opening…");
  let open = true;
  const { close } = openDialog((done) => [
    h("div", { class: "dialog-head" }, h("h1", { id: "dialog-title", class: "grow" }, `${label}: browser`)),
    h("div", { class: "dialog-body" }, where, picture),
    h("div", { class: "dialog-foot" },
      h("span", { class: "help grow" }, "You are only looking: the agent keeps working."),
      h("button", { class: "danger", onclick: async () => {
        if (await attempt(() => bridge.post("/tools/browser/stop", { key }), "Browser closed")) { open = false; done(); void renderSettings(); }
      } }, "Stop this browser"),
      h("button", { class: "primary", onclick: () => { open = false; done(); } }, "Close")),
  ], "wide");
  const draw = async () => {
    if (!open || !picture.isConnected) return;
    const frame = await bridge.get(`/tools/frame?key=${encodeURIComponent(key)}`).catch(() => null);
    if (!picture.isConnected) return;
    if (frame?.dataUrl) {
      picture.src = frame.dataUrl;
      where.textContent = `${frame.title ? `${frame.title}, ` : ""}${frame.url}`;
    } else {
      where.textContent = "This browser is closed.";
      return;
    }
    setTimeout(draw, 1000);
  };
  void draw();
  return close;
}

/** An agent's question, with its answers as buttons. Closing it without answering leaves it waiting in Settings. */
function showAsk(ask) {
  const typed = ask.freeText ? h("input", { placeholder: "Or type an answer", "aria-label": "Your answer", spellcheck: false }) : null;
  const send = async (answer, close) => {
    if (!answer) return;
    if (await attempt(() => bridge.post("/tools/asks/answer", { id: ask.id, answer }), "Answer sent")) close();
  };
  openDialog((close) => [
    h("div", { class: "dialog-body" },
      h("p", { class: "help" }, `${ask.from} asks`),
      h("h1", { id: "dialog-title" }, ask.question),
      ask.detail ? h("p", { class: "muted tools-ask-detail" }, ask.detail) : null,
      typed),
    h("div", { class: "dialog-foot" },
      h("button", { onclick: close }, "Later"), h("span", { class: "grow" }),
      typed ? h("button", { onclick: () => send(typed.value.trim(), close) }, "Send") : null,
      ask.options.map((option, index) => h("button", { class: index === 0 && !typed ? "primary" : "", onclick: () => send(option, close) }, option))),
  ], "confirm");
}

// A question is shown once by itself; after "Later" it waits in Settings, Tools for agents.
const shownAsks = new Set();
setInterval(async () => {
  if (document.hidden || document.querySelector(".overlay")) return;
  const { asks } = await toolsView();
  const ask = asks.find((candidate) => !shownAsks.has(candidate.id));
  if (!ask || document.querySelector(".overlay")) return;
  shownAsks.add(ask.id);
  showAsk(ask);
}, 3000);

/** Settings, Tools for agents. Draws at once and fills in when the service has answered. */
function toolsSection(section) {
  const programs = h("div", { class: "table-box" }, h("div", { class: "set-row" }, h("div", { class: "text" }, h("p", null, "Checking…"))));
  const running = h("div", { class: "table-box" });
  const runningHead = h("h2", { class: "tools-sub" }, "Running now");
  const again = () => void renderSettings();

  bridge.get("/tools/setup").then((targets) => {
    if (!Array.isArray(targets) || !targets.length) return fill(programs, h("div", { class: "set-row" }, h("div", { class: "text" }, h("p", null, "The background service is older than this window. Restart it to set the tools up."))));
    fill(programs, targets.map((target) => {
      const state = target.error ? target.error
        : !target.present ? `Not set up on this computer (${target.path} is not there).`
        : target.installed && target.current ? `Registered as "switchyard-tools" in ${target.path}.`
        : target.installed ? "Registered, but for another copy of Switchyard. Install again to point it here."
        : `Not registered. Installing adds one entry to ${target.path} and keeps a copy of the file as it was.`;
      const act = async (verb, done) => {
        const result = await attempt(() => bridge.post(`/tools/setup/${verb}`, { targets: [target.id] }));
        if (result) { toast(result.changes?.[0] ?? done); again(); }
      };
      return h("div", { class: "set-row" },
        h("div", { class: "text" }, h("h2", null, target.label), h("p", null, state),
          target.playwright ? h("p", null, `Playwright's server is registered here too, as "${target.playwright}". Both work side by side. To turn it off: ${target.playwrightHint}`) : null),
        h("div", { class: "row" },
          target.present && !(target.installed && target.current) ? h("button", { class: "small", title: target.entry, onclick: () => act("install", "Registered") }, target.installed ? "Install again" : "Install") : null,
          target.installed ? h("button", { class: "small", onclick: () => act("remove", "Removed") }, "Remove") : null));
    }));
  }).catch(() => fill(programs, h("div", { class: "set-row" }, h("div", { class: "text" }, h("p", null, "Could not find out. The background service may be older than this window.")))));

  toolsView().then(({ browsers, servers, asks }) => {
    const rows = [
      ...asks.map((ask) => h("div", { class: "set-row" },
        h("div", { class: "text" }, h("h2", null, `${ask.from} asks`), h("p", null, ask.question)),
        h("button", { class: "small", onclick: () => showAsk(ask) }, "Answer"))),
      ...browsers.map((browser) => {
        const tab = browser.tabs.find((candidate) => candidate.active) ?? browser.tabs[0];
        return h("div", { class: "set-row" },
          h("div", { class: "text" }, h("h2", null, `${browser.label}: browser${browser.profile ? ` (profile ${browser.profile})` : ""}`),
            h("p", null, tab ? `${browser.tabs.length === 1 ? "" : `${browser.tabs.length} tabs. `}${tab.title ? `${tab.title}, ` : ""}${tab.url}` : "No tab open.")),
          h("div", { class: "row" },
            h("button", { class: "small", onclick: () => watchBrowser(browser.key, browser.label) }, "Watch"),
            h("button", { class: "small danger", onclick: async () => { if (await attempt(() => bridge.post("/tools/browser/stop", { key: browser.key }), "Browser closed")) again(); } }, "Stop")));
      }),
      ...servers.map((server) => h("div", { class: "set-row" },
        h("div", { class: "text" }, h("h2", null, `${server.label ?? server.owner}: ${server.name}`), h("p", { class: "mono" }, `${server.url ?? ""} ${server.command}`.trim())),
        h("button", { class: "small danger", onclick: async () => { if (await attempt(() => bridge.post("/tools/serve/stop", { id: server.id }), "Server stopped")) again(); } }, "Stop"))),
    ];
    if (rows.length) fill(running, rows);
    else { runningHead.remove(); running.remove(); }
  });

  return section("tools", "Tools for agents",
    "A browser of their own for every agent, servers they start and stop, and questions they can put to you. Workers started here have these already; register them to use them in sessions you start yourself.",
    h("div", { class: "stack" }, programs, runningHead, running),
    [h("button", { onclick: showToolMapping }, "Playwright's tools, and ours")]);
}
