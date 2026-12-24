// A stand-in for the speech service (voice/jarvis_voice.py): speaks the same JSON-lines protocol
// without a microphone or a model. What it does is chosen by its first argument:
//   ready   says ready and answers commands until told to shut down
//   crash   ends at once with code 1
//   fatal   reports a fatal error and ends with code 2
//   junk    prints lines that are not events, then a valid one, then waits like "ready"
const mode = process.argv[2] ?? "ready";
const say = (event: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(event)}\n`);

if (mode === "crash") process.exit(1);
if (mode === "fatal") {
  say({ event: "error", message: "The speech model large-v3-turbo is not downloaded.", fatal: true });
  process.exit(2);
}
if (mode === "junk") {
  process.stdout.write("Loading model...\n{not json\n");
  // A Cyrillic event written in two pieces, split inside a character.
  const bytes = Buffer.from(`${JSON.stringify({ event: "final", text: "Каталина, какво работи?", lang: "bg" })}\n`);
  process.stdout.write(bytes.subarray(0, 42));
  await Bun.sleep(20);
  process.stdout.write(bytes.subarray(42));
}
say({ event: "ready", device: "cpu", compute: "int8", model: "fake", mic: "none", tts: "off", load_ms: 1, gpu_note: null });
say({ event: "listening", mode: "wake" });

for await (const chunk of Bun.stdin.stream()) {
  for (const line of Buffer.from(chunk).toString("utf8").split("\n").filter(Boolean)) {
    const msg = JSON.parse(line);
    if (msg.cmd === "shutdown") process.exit(0);
    if (msg.cmd === "speak") {
      say({ event: "speaking", text: msg.text });
      say({ event: "spoken", engine: "fake" });
    } else if (msg.cmd === "mute") say({ event: "muted" });
    else if (msg.cmd === "unmute") say({ event: "unmuted" });
    else say({ event: "log", message: `got ${msg.cmd}` });
  }
}
