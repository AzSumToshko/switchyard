// Takes a picture of a page with the browser already on this computer (Edge or Chrome, headless),
// for checking the interface by eye from a script:
//   bun dev/shot.ts http://127.0.0.1:47616/index.html#map out.png [1280x800]
// The page gets five seconds to load its data and draw. Each run has a browser profile of its
// own, so several can run at once.
import { existsSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { browserApart, throwawayProfile } from "./throwaway-profile";

const [url, outArg, size = "1280x800"] = process.argv.slice(2);
if (!url || !outArg) {
  console.error("usage: bun dev/shot.ts <url> <out.png> [WIDTHxHEIGHT]");
  process.exit(2);
}
const roots = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA].filter((root): root is string => Boolean(root));
const browser = roots.flatMap((root) => [join(root, "Microsoft", "Edge", "Application", "msedge.exe"), join(root, "Google", "Chrome", "Application", "chrome.exe")]).find((path) => existsSync(path))
  ?? Bun.which("chromium") ?? Bun.which("google-chrome");
if (!browser) {
  console.error("No Edge or Chrome was found.");
  process.exit(1);
}
const out = resolve(outArg);
// Not signed in to the user's Windows account, and deleted when the script ends, however it ends.
const throwaway = throwawayProfile("switchyard-shot-");
rmSync(out, { force: true });
const child = Bun.spawn([browser, "--headless=new", "--disable-gpu", "--hide-scrollbars", ...browserApart(), "--virtual-time-budget=5000", `--window-size=${size.replace("x", ",")}`, `--user-data-dir=${throwaway.dir}`, `--screenshot=${out}`, url], { stdout: "ignore", stderr: "ignore", stdin: "ignore", windowsHide: true });
throwaway.started(child);
const timer = setTimeout(() => child.kill(), 30_000);
await child.exited;
clearTimeout(timer);
throwaway.cleanUp();
if (!existsSync(out)) {
  console.error("No picture was taken.");
  process.exit(1);
}
console.log(out);
