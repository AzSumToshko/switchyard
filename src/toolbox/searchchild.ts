// The process the agents' pattern searches run in (saferegex.ts). A regular expression cannot be
// stopped while it runs, in a Worker or anywhere else in a process, so each search runs here, where
// the daemon can end the whole process at the search's deadline. Started as `switchyardd
// search-child` (src/cli.ts loads nothing else for it). It reads one job a line on stdin,
// { id, source, flags, texts }, and answers each on stdout with the same id. It reads no file,
// starts nothing and imports nothing.

export async function runSearchChild(): Promise<void> {
  const say = (answer: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(answer)}\n`);
  say({ ready: true });
  for await (const line of console) {
    if (!line.trim()) continue;
    let id: unknown;
    try {
      const job = JSON.parse(line) as { id: number; source: string; flags: string; texts: string[] };
      id = job.id;
      const regex = new RegExp(job.source, job.flags.replace(/[gy]/g, ""));
      let answer: Record<string, unknown> = { id, index: -1 };
      for (let i = 0; i < job.texts.length; i++) {
        const found = regex.exec(job.texts[i]!);
        if (found) {
          answer = { id, index: i, at: found.index, text: found[0] };
          break;
        }
      }
      say(answer);
    } catch (error) {
      say({ id, error: String((error as Error)?.message ?? error) });
    }
  }
}
