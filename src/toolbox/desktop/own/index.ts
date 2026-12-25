// The "own" half of the desktop tools: choosing which desktop to work on, and the agent's own one.
import { z } from "zod";
import type { Toolbox } from "../../service";
import type { ToolDef } from "../../tooldef";
import type { DesktopService } from "../service";
import { OwnDesktops } from "./service";

export { checkHealth, type OwnHealth } from "./health";

const NAME = "desktop-own";

/** The daemon's own-desktop service. It is made together with the desktop service, which it provides "own" to. */
export const ownDesktops = (box: Toolbox): OwnDesktops =>
  box.service<OwnDesktops>(NAME, () => {
    throw new Error("the desktop service is not running");
  });

export function provideOwn(box: Toolbox, desktop: DesktopService): void {
  const own = box.service(NAME, () => new OwnDesktops({
    log: box.hooks.log,
    frozen: () => (box.frozen ? `the user stopped all agents (${box.frozen.reason})` : undefined),
    settings: () => box.hub.getConfig?.().desktop ?? { memory_mb: 4096, vgpu: false },
    setMode: (key, mode) => desktop.setMode(key, mode),
    mode: (caller) => desktop.mode(caller.key, caller.client),
    userMode: (caller) => desktop.userMode(caller.key, caller.client),
  }));
  desktop.provide("own", (key, caller) => own.backend(key, caller));
  box.onFreeze((frozen) => own.freeze(frozen));
  box.onTaskEnd((key) => void own.stop(key, "the task ended"));
  box.onShutdown(() => own.shutdown());
}

export const ownTools: ToolDef[] = [
  {
    name: "desktop_mode", group: "desktop", title: "Choose the desktop to work on",
    description: 'Which desktop your desktop_* tools, window_manage and app_launch work on. "shared": the user\'s own, beside them, unless the user chose a desktop of your own for you; only they can undo that. "own": a separate Windows (a sandbox in a window the user can watch) with its own pointer and keyboard, where nothing waits for the user. ' +
      "Choose own for long work with many clicks, for trying out programs or installers, and for anything that would be in the user's way; it has none of the user's programs, files or sign-ins. Starting it takes about a minute.",
    schema: { mode: z.enum(["shared", "own"]) },
    maxSeconds: 120, run: (box, caller, args) => ownDesktops(box).setMode(caller, args.mode),
  },
  {
    name: "desktop_own", group: "desktop", title: "Your own desktop",
    description: "The separate Windows of your own: status, start (or show its window again), stop, and files in and out. copy_in takes a file or folder of your project into C:\\Switchyard\\files there; copy_out takes one from that folder into your project. Everything else in it is gone when it closes, which it does when your task ends.",
    schema: {
      action: z.enum(["status", "start", "stop", "copy_in", "copy_out"]),
      path: z.string().optional().describe("copy_in: a path in your project. copy_out: a path in C:\\Switchyard\\files."),
      to: z.string().optional().describe("Where to put it, when not under the same name: in C:\\Switchyard\\files for copy_in, in your project for copy_out."),
    },
    riskFor: (args) => (args.action === "status" ? "observe" : "act"),
    maxSeconds: 120, run: (box, caller, args) => ownDesktops(box).tool(caller, args),
  },
];
