// How this program starts another copy of itself.
// From source it is "bun cli.ts <command>"; built into a single executable it is "<exe> <command>".
import { basename, dirname, join } from "node:path";
import { existsSync } from "./files";

/** True when running as a compiled executable rather than under the bun runtime. */
export const compiled = !/^bun(\.exe)?$/i.test(basename(process.execPath));

/** The command line that runs `sub` (for example "daemon" or "mcp") with this same build. */
export function selfCommand(sub: string): string[] {
  if (!compiled) return [process.execPath, join(import.meta.dir, "cli.ts"), sub];
  // An update moves the running executable aside (switchyardd.old-<n>.exe) and puts the new one in
  // its place. Whatever this older copy starts from then on should be the new one.
  const current = join(dirname(process.execPath), "switchyardd.exe");
  return [/\.old-\d+\.exe$/i.test(process.execPath) && existsSync(current) ? current : process.execPath, sub];
}
