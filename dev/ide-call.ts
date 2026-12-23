// Calls the editor's routes on a running daemon, for trying them from a shell.
//   bun dev/ide-call.ts GET ide/workspace
//   bun dev/ide-call.ts POST ide/workspace '{"roots":["C:/code/app"]}'
// SWITCHYARD_HOME says which daemon (its daemon.json is read for the port and the token).
import { readFileSync } from "node:fs";
import { DAEMON_INFO_PATH } from "../src/config";

const [method = "GET", given = "ide/workspace", body] = process.argv.slice(2);
// A leading "/" may be left off: Git Bash rewrites an argument that starts with one into a Windows path.
const path = given.startsWith("/") ? given : `/${given}`;
const info = JSON.parse(readFileSync(DAEMON_INFO_PATH, "utf8")) as { port: number; token: string };
const started = performance.now();
const response = await fetch(`http://127.0.0.1:${info.port}${path}`, {
  method,
  headers: { "x-switchyard-token": info.token, "content-type": "application/json" },
  body: method === "POST" ? body ?? "{}" : undefined,
});
const text = await response.text();
let shown = text;
try {
  shown = JSON.stringify(JSON.parse(text), null, 1);
} catch {
  // not JSON: shown as it came
}
console.log(`${response.status} in ${Math.round(performance.now() - started)} ms`);
console.log(shown.length > 3000 ? `${shown.slice(0, 3000)}\n… (${shown.length} characters)` : shown);
