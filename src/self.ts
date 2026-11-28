// How this program starts another copy of itself.
// From source it is "bun cli.ts <command>"; built into a single executable it is "<exe> <command>".
import { basename, join } from "node:path";

/** True when running as a compiled executable rather than under the bun runtime. */
export const compiled = !/^bun(\.exe)?$/i.test(basename(process.execPath));

/** The command line that runs `sub` (for example "daemon" or "mcp") with this same build. */
export function selfCommand(sub: string): string[] {
  return compiled ? [process.execPath, sub] : [process.execPath, join(import.meta.dir, "cli.ts"), sub];
}
