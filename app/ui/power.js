// Sleep and wake (src/power.ts): putting this computer to sleep, letting the phone wake it, and
// the wake relay that does that while the phone is away from home. Shown in Settings, Phone, and
// as one line of Health. Reading which adapters can wake the computer takes Windows a few seconds,
// so these rows draw at once and fill in when the answer comes.

/** Asks Windows, through the user's approval, to let the adapter wake the computer. */
async function fixWake(after) {
  const done = await attempt(() => bridge.post("/power/fix"));
  if (!done) return;
  if (done.ready) {
    toast("This computer can be woken already.");
    after?.();
    return;
  }
  toast("Approve the prompt Windows shows. This page updates when Windows has the change.");
  // The script runs only after the prompt is approved, and changing the adapter takes a few
  // seconds more, so Windows is asked again for a while until it says the computer can be woken.
  for (let tries = 0; tries < 30; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const info = await bridge.get("/power?fresh=1").catch(() => null);
    if (info?.ready && !info.fix) {
      toast("This computer can be woken from the phone now.");
      break;
    }
  }
  after?.();
}

/** Puts the computer to sleep, asking first; asks again, saying why, when work would be cut off. */
async function sleepComputer() {
  const info = await attempt(() => bridge.get("/power"));
  if (!info) return;
  const ahead = info.ready ? "The phone app can wake it again." : "The phone cannot wake it yet; see Settings, Health.";
  confirmAction(info.refusal ? "Sleep anyway?" : "Put this computer to sleep?", info.refusal ? `${info.refusal} ${ahead}` : `It goes to sleep in a few seconds. ${ahead}`, "Sleep", () =>
    attempt(() => bridge.post("/power/sleep", { force: true }), "Going to sleep"));
}

/** The Health line: whether the phone can wake this computer, and the fix when it cannot. */
function wakeHealthRow(row) {
  // Replaced in place, not wrapped, so the rows keep their dividing lines.
  let shown = row(null, "Wake from the phone", "Checking which network adapter can wake this computer…");
  const show = (next) => { shown.replaceWith(next); shown = next; };
  // Only this row is drawn again after "Allow waking", so unsaved changes elsewhere on the page stay.
  const load = (fresh) => bridge.get(fresh ? "/power?fresh=1" : "/power").then((info) => {
    const name = info.adapter ? `${info.adapter.name} (${info.adapter.mac})` : "";
    const good = info.ready && !info.problems.length;
    const text = good
      ? `${name} wakes this computer from sleep when the phone sends a magic packet. To wake it after a full shut down as well, turn on Wake on LAN in the BIOS and turn off fast startup in Windows.`
      : `${info.problems.join(" ")}${info.fix ? " Allowing it needs an administrator: Windows asks once." : ""}`;
    show(row(good ? true : info.adapter ? false : null, "Wake from the phone", text,
      info.fix ? h("button", { class: "small", title: info.fix, onclick: () => fixWake(() => void load(true)) }, "Allow waking") : null));
  }).catch(() => show(row(null, "Wake from the phone", "Could not find out. The background service may be older than this window.")));
  load(false);
  return shown;
}

/** Settings, Phone: sleeping, and the wake relay for when the phone is away. */
function wakeRows() {
  const status = h("p", null, "Checking…");
  const url = h("input", { placeholder: "http://100.101.102.103:47619", spellcheck: false, "aria-label": "Wake relay address" });
  const secret = h("input", { type: "password", placeholder: "Secret", autocomplete: "off", spellcheck: false, class: "max-width-220px", "aria-label": "Wake relay secret" });
  const relayNote = h("p", null, "A small program on a machine that is always on, on the same network as this computer, sends the wake-up for the phone when it is away from home. Install it with tools/wake-relay/install.sh, which fills these in. At home the phone wakes the computer itself.");
  bridge.get("/power").then((info) => {
    url.value = info.relay.url;
    if (info.relay.configured) secret.placeholder = "Secret (saved; type to replace)";
    status.textContent = !info.adapter ? info.problems.join(" ")
      : info.ready ? `The phone wakes it through ${info.adapter.name} (${info.adapter.mac}) on the home Wi-Fi${info.relay.configured ? ", and through the relay when away" : ""}. Open the Switchyard app once while the computer is on, so it learns how.`
      : `The phone cannot wake it yet: ${info.problems.join(" ")} See Health below.`;
  }).catch(() => { status.textContent = "Could not find out. The background service may be older than this window."; });
  return [
    h("div", { class: "set-row" }, h("div", { class: "text" }, h("h2", null, "Sleep and wake"),
        status,
        h("div", { class: "row margin-top-8px" }, h("button", { class: "small", onclick: sleepComputer }, "Sleep now"))),
      null),
    h("div", { class: "set-row" }, h("div", { class: "text" }, h("h2", null, "Wake relay"), relayNote,
      h("div", { class: "row margin-top-8px" }, url, secret,
        h("button", { class: "small", onclick: async () => {
          const saved = await attempt(() => bridge.post("/power/relay", { url: url.value, secret: secret.value }), url.value.trim() ? "Wake relay saved" : "Wake relay removed");
          if (saved) { secret.value = ""; secret.placeholder = saved.configured ? "Secret (saved; type to replace)" : "Secret"; }
        } }, "Save"),
        h("button", { class: "small", onclick: async () => { const result = await attempt(() => bridge.post("/power/relay/test")); if (result) toast(result.message); } }, "Test")))),
  ];
}
