// A stand-in for Blender that speaks its bridge's protocol (src/blender/py/bridge.py): requests as
// lines of JSON on standard input, answers as files, a marked line for each. What an op does is in
// its name; as a render it "makes" the pictures its job asks for.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const all = process.argv;
const [first, mark] = all.slice(all.indexOf("--") + 1) as [string, string];

if (all.some((arg) => arg.endsWith("render_job.py"))) {
  const job = JSON.parse(readFileSync(first, "utf8"));
  const say = (body: object) => console.log(`${mark} ${JSON.stringify(body)}`);
  if (job.name === "broken") {
    console.log("Error: System is out of GPU memory");
    process.exit(1);
  }
  const files = (job.cameras ?? ["one"]).map((_: string, i: number) => join(job.folder, `${job.name}${i || ""}.png`));
  say({ state: "started", total: files.length, device: "FAKE" });
  console.log("Fra:1 Mem:1M | Remaining:01:05.00 | Mem:3M | Scene | Sample 32/64");
  if (job.name === "slow") await Bun.sleep(60_000);
  for (const [i, path] of files.entries()) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `picture ${i}`);
    say({ state: "done", number: i + 1, path });
  }
  say({ state: "finished" });
  process.exit(0);
}

let objects = 0;
let cancelled = "";
const answer = (id: string, body: object) => {
  const path = join(first, "answers", `${id}.json`);
  writeFileSync(`${path}.part`, JSON.stringify({ ok: true, text: "", objects, dirty: true, file: "", took: 0.1, ...body }));
  renameSync(`${path}.part`, path);
  // Blender ends its progress lines either way, and a driver may print in between.
  process.stdout.write(`Fra:1 Mem:2M\r${id === "lost" ? "" : `\n${mark} ${id}\n`}`);
};

async function handle({ id, op, args }: { id: string; op: string; args: Record<string, any> }): Promise<void> {
  if (op === "crash") {
    writeFileSync(join(first, "recovery.blend"), "scene");
    console.log("Error: EXCEPTION_ACCESS_VIOLATION");
    process.exit(11);
  }
  if (op === "wait") {
    while (cancelled !== id) await Bun.sleep(5);
    return answer(id, { ok: false, text: "Stopped after 0 seconds." });
  }
  if (op === "hang") return;
  if (op === "add") objects++;
  if (op === "warn") console.log("Warning: the cage has no faces");
  if (op === "file_open") return answer(id, { text: "opened", file: args.path, dirty: false });
  if (op === "prepare_render") {
    writeFileSync(args.path, "scene");
    return answer(id, { text: "ready", start: 1, end: 3, camera: "Camera" });
  }
  if (op === "refuse") return answer(id, { ok: false, text: "No." });
  answer(id, { text: `${op} ${JSON.stringify(args)}`, args: all.slice(2, all.indexOf("--")) });
}

answer("ready", { version: [4, 2, 0] });
let busy = Promise.resolve();
for await (const line of console) {
  const request = JSON.parse(line);
  if (request.op === "cancel") cancelled = request.call;
  else busy = busy.then(() => handle(request));
}
