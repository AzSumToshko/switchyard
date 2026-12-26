// A stand-in for the GitHub CLI in the git tools' tests. It answers from canned replies in the file
// FAKE_GH names, [pattern, reply] pairs tried in order against its arguments joined by spaces, and
// writes each call (its arguments and what came on standard input) to that file plus ".log".
import { appendFileSync, readFileSync } from "node:fs";

const file = process.env.FAKE_GH;
if (!file) {
  console.error("FAKE_GH is not set");
  process.exit(2);
}
const args = process.argv.slice(2);
const stdin = await Bun.stdin.text().catch(() => "");
appendFileSync(`${file}.log`, `${JSON.stringify({ args, stdin })}\n`);
const replies = JSON.parse(readFileSync(file, "utf8")) as [string, { out?: unknown; err?: string; code?: number }][];
const joined = args.join(" ");
const reply = replies.find(([pattern]) => new RegExp(pattern).test(joined))?.[1];
if (!reply) {
  console.error(`gh: no canned reply for: ${joined} (HTTP 404)`);
  process.exit(1);
}
if (reply.out !== undefined) process.stdout.write(typeof reply.out === "string" ? reply.out : JSON.stringify(reply.out));
if (reply.err) process.stderr.write(reply.err);
process.exit(reply.code ?? 0);
