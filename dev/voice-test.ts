// Runs recorded commands through the voice assistant from end to end, without a microphone and without
// changing anything: WAV files go through the installed speech service (its --test-file mode),
// each command it hears goes to the real brain (Claude Code), and the action is only reported,
// never carried out. Prints what was heard, the reply, the action and how long each step took.
// Needs voice installed (Settings > Catalina, or POST /voice/install).
// Usage: bun dev/voice-test.ts [--speak] file.wav [file.wav ...]
//   --speak  also synthesizes each reply with the offline voice and reports how long that took
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { MODELS_DIR, VOICE_DIR, askClaude, knownProjects, lineReader, parseEvent, summarize, systemPrompt, writeServiceFiles, type Lang } from "../src/jarvis";
import { speechArgs } from "../src/jarvis-voices";

const args = process.argv.slice(2);
const speak = args.includes("--speak");
const files = args.filter((a) => a !== "--speak");
const python = join(VOICE_DIR, "venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
if (!existsSync(python) || !files.length) {
  console.error(existsSync(python) ? "usage: bun dev/voice-test.ts [--speak] file.wav [...]" : "Voice is not installed. Install it in Settings > Catalina first.");
  process.exit(1);
}
const script = writeServiceFiles(); // the service as this source has it
const config = loadConfig().voice!;
// A state like the demo's, so the brain has something to talk about.
const now = Date.now();
const state = {
  tasks: [
    { id: "d1", title: "Add CSV export to invoices", agent: "claude", status: "needs_approval", projectName: "billing-api", projectRoot: "C:\\work\\billing-api", createdAt: now - 14 * 60_000 },
    { id: "d2", title: "Export button on the invoices page", agent: "codex", status: "running", projectName: "storefront", projectRoot: "C:\\work\\storefront", createdAt: now - 9 * 60_000 },
    { id: "d6", title: "Fix the flaky cart test", agent: "claude", status: "done", projectName: "storefront", projectRoot: "C:\\work\\storefront", endedAt: now - 70 * 60_000 },
  ],
  live: [{ id: "claude:s1", provider: "claude", kind: "session", title: "Checkout flow rewrite", state: "working", projectName: "storefront", project: "C:\\work\\storefront" }],
  agents: [{ id: "claude", enabled: true, available: true }, { id: "codex", enabled: true, available: true }],
};
const projects = knownProjects(state);

const child = Bun.spawn([python, script, "--models-dir", MODELS_DIR, "--model", config.model, "--device", config.device, "--languages", config.languages.join(","), "--wake", config.wake_word, "--test-file", ...files], { stdout: "pipe", stderr: "ignore", env: { ...process.env, PYTHONIOENCODING: "utf-8", HF_HUB_OFFLINE: "1" } });
const finals: { file: string; text: string; lang: Lang; ms: number; audioMs: number }[] = [];
let file = "";
const reader = lineReader((line) => {
  const event = parseEvent(line);
  if (!event) return;
  if (event.event === "ready") console.log(`speech service: ${event.model} on ${event.device} (${event.compute}), loaded in ${(event.load_ms / 1000).toFixed(1)} s${event.gpu_note ? `; ${event.gpu_note}` : ""}`);
  if (event.event === "log" && event.message.startsWith("file ")) file = event.message.slice(5);
  if (event.event === "final") finals.push({ file, text: event.text, lang: event.lang as Lang, ms: event.ms, audioMs: event.audio_ms });
});
for await (const chunk of child.stdout) reader.push(chunk);
reader.end();
await child.exited;

const heardFiles = new Set(finals.map((f) => f.file));
for (const name of files.map((f) => f.split(/[\\/]/).pop()!)) if (!heardFiles.has(name)) console.log(`\n${name}: no command heard (no wake word)`);
const out = mkdtempSync(join(tmpdir(), "jarvis-replies-"));
for (const [index, heard] of finals.entries()) {
  const started = Date.now();
  const prompt = `State of Switchyard:\n${summarize(state, projects)}\n\nThe user just said (${heard.lang === "bg" ? "in Bulgarian" : "in English"}): "${heard.text}"`;
  let line: string;
  try {
    const reply = await askClaude(prompt, systemPrompt(heard.lang, config), config.brain_model);
    line = `reply (${Date.now() - started} ms): ${reply.say}\naction: ${reply.action}${reply.task_id ? ` ${reply.task_id}` : ""}${reply.live_id ? ` ${reply.live_id}` : ""}${reply.project ? ` project=${reply.project}` : ""}${reply.agent ? ` agent=${reply.agent}` : ""}${reply.prompt ? ` prompt="${reply.prompt}"` : ""}`;
    if (speak) {
      const wav = join(out, `${index}.wav`);
      const synth = Bun.spawnSync([python, script, "--models-dir", MODELS_DIR, ...speechArgs({ ...config, tts: "piper", tts_bg: "", tts_en: "" }), `--say=${reply.say}`, "--lang", heard.lang, "--out", wav], { stdout: "pipe", stderr: "ignore" });
      const spoken = parseEvent(synth.stdout.toString().trim().split("\n").at(-1) ?? "");
      line += `\nspoken: ${spoken?.event === "spoken" ? spoken.engine : "failed"} -> ${wav}`;
    }
  } catch (err) {
    line = `brain failed: ${(err as Error).message}`;
  }
  console.log(`\n${heard.file}: heard (${heard.lang}, ${heard.ms} ms for ${(heard.audioMs / 1000).toFixed(1)} s of speech): ${heard.text}\n${line}`);
}
