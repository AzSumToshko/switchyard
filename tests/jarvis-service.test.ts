// The speech service's own logic (voice/*.py), run with the voice's installed Python: no sound,
// no microphone and no speech model. Skipped on a computer without voice.
import "./home";
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const python = join(homedir(), ".switchyard", "voice", "venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
const service = join(import.meta.dir, "..", "voice", "jarvis_voice.py");

async function runs(script: string, ...args: string[]) {
  const child = Bun.spawn([python, join(import.meta.dir, script), service, ...args], { stdout: "pipe", stderr: "pipe", windowsHide: true, env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", PYTHONIOENCODING: "utf-8" } });
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(err).toBe("");
  return out.trim();
}

test.if(existsSync(python))("it is stopped by a stop word, the app or the talk button, and never by its own voice", async () => {
  expect(await runs("jarvis-listener.py")).toBe("ok");
}, 60_000);

test.if(existsSync(python))("it learns the owner's voice from three phrases, and takes no doubt for a yes", async () => {
  expect(await runs("jarvis-owner.py")).toBe("ok");
}, 60_000);

const live = process.env.SWITCHYARD_LIVE_VOICE === "1" && existsSync(python);
test.if(live)("live: names given to Whisper are not heard where nobody said them", async () => {
  const out = await runs("jarvis-hearing-live.py");
  console.log(out);
  expect(out.endsWith("ok")).toBe(true);
}, 120_000);

test.if(live)("live: the real voice check tells two voices apart, in both languages", async () => {
  const out = await runs("jarvis-owner-live.py");
  console.log(out);
  expect(out.endsWith("ok")).toBe(true);
}, 120_000);

test.if(live)("live: a stop word is heard, and its own voice does not stop it", async () => {
  const out = await runs("jarvis-stop-live.py");
  console.log(out);
  expect(out.endsWith("ok")).toBe(true);
}, 120_000);
