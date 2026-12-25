// A stand-in for the speech service that also answers agents: no microphone, no sound. What the
// "user" answers is decided by the question: "silence", "mute" and "hang" do that, "crash" ends
// the service, anything else is answered with the question itself.
const say = (event: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(event)}\n`);
say({ event: "ready", device: "cpu", compute: "int8", model: "fake", mic: "none", tts: "piper", load_ms: 1, gpu_note: null });
say({ event: "listening", mode: "wake" });
let hanging = "";
for await (const line of console) {
  const msg = JSON.parse(line);
  if (msg.cmd === "shutdown") process.exit(0);
  if (msg.cmd === "speak") {
    say({ event: "speaking", text: msg.text });
    await Bun.sleep(60);
    say({ event: "spoken", engine: "fake", id: msg.id });
    // As the real one does: after its own replies it listens on, after an agent's words it does not.
    if (msg.listen !== 0) say({ event: "listening", mode: "followup" });
  } else if (msg.cmd === "mute") say({ event: "muted" });
  else if (msg.cmd === "unmute") say({ event: "unmuted" });
  else if (msg.cmd === "ptt_start") say({ event: "listening", mode: "ptt" });
  else if (msg.cmd === "ptt_stop") say({ event: "listening", mode: "wake" });
  else if (msg.cmd === "cancel_ask") {
    if (hanging === msg.id) say({ event: "answer", id: msg.id, text: "", lang: "en", reason: "cancelled" });
    say({ event: "listening", mode: "wake" });
  } else if (msg.cmd === "ask") {
    say({ event: "listening", mode: "answer" });
    // The question comes announced as the agent's ("An agent asks: …"); what it asks decides what happens here.
    const text = String(msg.text).replace(/^.*? (?:asks|пита): /, "");
    if (text === "crash") process.exit(1);
    if (text === "hang") { hanging = msg.id; continue; }
    await Bun.sleep(40);
    const reason = text === "silence" ? "silence" : text === "mute" ? "muted" : "answered";
    say({ event: "answer", id: msg.id, text: reason === "answered" ? `${text} (${msg.language ?? "any"}, ${msg.seconds}s)` : "", lang: msg.lang, reason });
    say({ event: "listening", mode: "wake" });
  }
}
