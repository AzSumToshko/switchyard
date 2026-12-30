// What the desktop app asks of the browser beyond a picture a second: the live view, the user's
// clicks and keys in it, and connecting the user's own browser. Reached with the daemon's own
// token only; a worker's token gets no further than /tools/call.
import { join } from "node:path";
import { CdpError } from "./cdp";
import { ToolError } from "./outputs";
import type { Toolbox } from "./service";
import { existsSync } from "../files";

export interface BrowserRequest {
  path: string;
  method: string;
  body: any;
  query: URLSearchParams;
  /** The port the daemon listens on, which the pairing code names. */
  port: number;
  /**
   * The request came from the app. Only the app is shown the pairing code (the private security record, C6).
   * A function is asked only where it matters, since telling the app apart can mean a lookup.
   */
  owner?: boolean | (() => Promise<boolean>);
}

const ADDRESS = { edge: "edge://extensions", chrome: "chrome://extensions" } as const;

function browserPath(name: "edge" | "chrome"): string | undefined {
  const inside = name === "edge" ? ["Microsoft", "Edge", "Application", "msedge.exe"] : ["Google", "Chrome", "Application", "chrome.exe"];
  return [process.env["ProgramFiles(x86)"], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean).map((root) => join(root!, ...inside)).find((path) => existsSync(path));
}

const steps = (name: "edge" | "chrome", folder: string) => [
  `In ${name === "edge" ? "Edge" : "Chrome"}, open ${ADDRESS[name]} (paste it into the address bar).`,
  `Turn on Developer mode, press "Load unpacked" and choose the folder ${folder}`,
  "Press the Switchyard button in the browser's toolbar (it may be behind the puzzle piece), paste the pairing code and press Pair.",
];

const start = (command: string[]) => {
  Bun.spawn(command, { stdout: "ignore", stderr: "ignore", stdin: "ignore", windowsHide: false }).unref();
};

/** Answers a request under /tools/browser/, or undefined when it is not one of these. `open` starts a program; tests replace it. */
export async function browserRoute(box: Toolbox, req: BrowserRequest, open: (command: string[]) => void = start): Promise<Response | undefined> {
  const post = req.method === "POST";
  const { user, attached, live } = box.browser;
  try {
    switch (req.path) {
      case "/tools/browser/stream": {
        if (post) return undefined;
        return live.stream(req.query.get("key") ?? "", req.query.get("tab") ?? undefined) ?? Response.json({ error: "That browser is no longer open." }, { status: 404 });
      }
      case "/tools/browser/input":
        return post ? Response.json(await live.input(req.body ?? {})) : undefined;
      case "/tools/browser/extension": {
        if (post) {
          // A new code: every paired browser has to be paired again.
          if (req.body?.action !== "new_code") return Response.json({ error: "Use action new_code." }, { status: 400 });
          user.renew();
        }
        const folder = user.extensionFolder();
        const browsers = (["edge", "chrome"] as const).filter((name) => browserPath(name));
        const owner = typeof req.owner === "function" ? await req.owner() : req.owner === true;
        return Response.json({ folder, code: owner ? user.code(req.port) : null, connected: attached.connected(), browsers: browsers.map((name) => ({ name, address: ADDRESS[name], steps: steps(name, folder) })) });
      }
      // Edge and Chrome open their extensions page only when a person types its address: given on the
      // command line it becomes an empty tab. So the browser and the folder are opened, and the app
      // shows the address to paste.
      case "/tools/browser/extension/open": {
        if (!post) return undefined;
        const name = req.body?.browser === "chrome" ? "chrome" : "edge";
        const exe = browserPath(name);
        if (!exe) return Response.json({ error: `${name === "edge" ? "Edge" : "Chrome"} was not found on this computer.` }, { status: 404 });
        const folder = user.extensionFolder();
        open([exe, "--new-window", "about:blank"]);
        if (process.platform === "win32") open(["explorer", folder]);
        return Response.json({ address: ADDRESS[name], folder, steps: steps(name, folder), code: user.code(req.port) });
      }
    }
  } catch (err) {
    if (err instanceof ToolError || err instanceof CdpError) return Response.json({ error: err.message }, { status: 400 });
    throw err;
  }
  return undefined;
}
