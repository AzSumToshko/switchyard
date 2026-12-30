// The "desktop" part of the toolbox: the user's real Windows desktop, worked by agents beside the
// user, each with a drawn cursor of its own. The tools here say what they are; service.ts does it.
import { z } from "zod";
import type { Toolbox } from "../service";
import { judged, type ToolArea, type ToolDef } from "../tooldef";
import { ToolError, clientAgent, type Caller } from "../outputs";
import { appFacts } from "../scopes";
import { secretsOf } from "../secrets/index";
import { HelperBackend } from "./helper";
import { clipboardStamp, clipboardText } from "../misc";
import { ownDesktops, ownTools, provideOwn } from "./own/index";
import { chord, opensCode } from "./keys";
import { OFFICE_CODE_WORDS, clicksRun, isOffice, privateWindow, typingRuns } from "./sensitive";
import type { WindowInfo } from "./protocol";
import { DesktopService, windowId } from "./service";

const TARGET =
  'Which control: a ref from a snapshot ("d12"), its visible text ("Save"), role and name (button "Save"), its automation id (id=saveButton), or a screen point "x,y". ' +
  "When several match you are told which, and pick one by ref or nth.";
const target = () => z.string().describe(TARGET);
const windowArg = () => z.string().optional().describe('The window: its id from desktop_windows ("w1a2b"), a part of its title, or its program\'s name. Default: the window you are in.');
const nth = () => z.number().int().min(1).optional().describe("Which of several matches, counted from 1.");
const waitSeconds = () => z.number().min(0).max(600).optional().describe("How long to wait while the user is using that window (default 60). It goes on by itself when they leave.");
const real = () => z.boolean().optional().describe("Use the real pointer and keyboard for a moment, when the program ignored the ordinary way (canvas, games, some web content).");

/** A setting from the environment: "0" turns it off. */
const on = (name: string) => process.env[name] !== "0";

/** The daemon's one desktop service, made on first use. */
export function desktopService(box: Toolbox): DesktopService {
  return box.service("desktop", () => {
    const service = new DesktopService({
      log: box.hooks.log,
      attach: (taskId, path, caption, folder) => {
        try {
          box.hub.attachImage(taskId, path, caption, "page", [folder]);
          return "Added to your task's report.";
        } catch (err) {
          return `Not added to the task's report: ${(err as Error).message}`;
        }
      },
      frozen: () => (box.frozen ? `the user stopped all agents (${box.frozen.reason})` : undefined),
      // own desktop: the user's setting, [desktop] in config.toml
      defaultMode: (key, client) => {
        const setting = box.hub.getConfig?.().desktop;
        // A session outside names its program ("claude-code"), the setting its agent ("claude"): the
        // tool permissions read it the same way (clientAgent).
        const agent = key.startsWith("task-") ? box.hub.get(key.slice(5))?.agent : client;
        const named = agent ? setting?.agents[agent.toLowerCase()] ?? (key.startsWith("task-") ? undefined : setting?.agents[clientAgent(agent)]) : undefined;
        return named || setting?.mode || "shared";
      },
      clipboardText,
      clipboardStamp,
    });
    const helper = new HelperBackend({
      overlay: on("SWITCHYARD_DESKTOP_CURSORS"),
      hotkey: on("SWITCHYARD_DESKTOP_HOTKEY"),
      borrow: on("SWITCHYARD_DESKTOP_BORROW"),
      log: box.hooks.log,
      onHotkey: () => box.freeze("the stop hotkey"),
    });
    service.provide("shared", () => helper);
    box.onFreeze((frozen, reason) => {
      service.freeze(frozen, reason);
      void helper.freeze(frozen);
    });
    box.onTaskEnd((key) => service.end(key));
    box.onShutdown(() => helper.close());
    // A picture of the whole screen (screen_capture) shows a password manager as well as anything.
    box.screenGuard = async (title) => {
      const all = await helper.windows().catch(() => undefined);
      if (!all) return;
      const q = title?.toLowerCase();
      const hit = all.find((window) => !window.minimized && privateWindow(window) && (!q || window.title.toLowerCase().includes(q)));
      if (hit) throw new ToolError(q ? `${privateWindow(hit)}.` : `${hit.process} is open on the screen, and no agent may see it. Ask the user to minimize it, or take a picture of one window.`);
    };
    provideOwn(box, service);
    return service;
  });
}

/**
 * The user's own screen is theirs: clicking and typing there asks first until they allow it. On a
 * desktop of the agent's own (a sandbox) nothing of theirs is in reach, so it does not.
 */
const onUsersScreen = (box: Toolbox, caller: Caller) => desktopService(box).mode(caller.key, caller.client) === "shared";

/**
 * What the tool permissions are told about an action on the user's screen: the program it acts in,
 * so one answer can cover that program ("Allow in notepad"), and, where the action may start a
 * program, that it is a command. Keys typed into a console, the Run box or an editor with a terminal
 * inside run as commands; so do clicks, "invoke", a context menu's entry and drags in Explorer, in a
 * file dialog of any program, in Start, search, Task Manager and launchers (a double-click on a .bat
 * runs it). The program is its file, and where an action runs commands is a place of its own: "Allow
 * in explorer" given for moving a window is not an answer for opening files there. A window that
 * cannot be told gets no place, and what is done there counts as a command: what is not known is
 * not allowed by default.
 */
type Reach = "keys" | "clicks" | undefined;

/**
 * A call in an Office window that reaches its macros, where code is written and run in the
 * program's own process: alt+f11 (the Visual Basic editor) or alt+f8 (the list of macros), or a
 * menu entry or button named for them (Developer > Visual Basic, View Code, Macros). An answer
 * given for working in Excel does not cover it: it is a command there.
 */
export function reachesMacros(window: Pick<WindowInfo, "process">, args: Record<string, unknown>): boolean {
  if (!isOffice(window)) return false;
  const keys = Array.isArray(args.keys) ? args.keys : [args.keys];
  const code = (one: unknown) => {
    try {
      return typeof one === "string" && opensCode(chord(one));
    } catch {
      return false;
    }
  };
  return keys.some(code) || [args.target, args.menu, args.choose].some((text) => typeof text === "string" && OFFICE_CODE_WORDS.test(text));
}
export const screenFacts = (reach: (args: Record<string, unknown>) => Reach) => async (box: Toolbox, caller: Caller, args: Record<string, unknown>) => {
  if (!onUsersScreen(box, caller)) return undefined;
  const how = reach(args);
  let window: WindowInfo | undefined;
  try {
    window = await desktopService(box).peek(caller, { window: typeof args.window === "string" ? args.window : undefined, target: typeof args.target === "string" ? args.target : undefined });
  } catch {
    window = undefined;
  }
  if (!window) return { shellLike: how !== undefined, target: "unknown", about: `The window could not be told${how ? `; what is ${how === "keys" ? "typed" : "clicked"} may run as a command` : ""}.` };
  const target = `${window.hwnd}|${window.pid}`;
  if (privateWindow(window)) return { shellLike: how !== undefined, target, bind: { window: window.hwnd } };
  const commands = how === undefined ? false : (how === "keys" ? typingRuns(window) : clicksRun(window)) || reachesMacros(window, args);
  const program = window.process.toLowerCase().replace(/\.exe$/, "");
  const file = (window.path || window.process).toLowerCase();
  const name = program.length > 24 ? `${program.slice(0, 23)}…` : program;
  return {
    scope: { kind: "app" as const, value: `${file}${commands ? "|commands" : ""}`, label: commands ? `for commands in ${name}` : `in ${name}`, family: "desktop" },
    shellLike: commands,
    target: `${target}|${commands ? "commands" : "window"}`,
    bind: { window: window.hwnd },
    about: `In the window "${window.title.slice(0, 120)}" of ${window.path || window.process}${commands ? `, where what is ${how === "keys" ? "typed" : "clicked"} may run as a command` : ""}.`,
  };
};

/** desktop_action's actions that press, pick or drop something, and so may open what they are on; and set_value, which types. */
const ACTION_REACH: Record<string, Reach> = { invoke: "clicks", toggle: "clicks", select: "clicks", menu: "clicks", drag: "clicks", set_value: "keys" };
const typing = (): Reach => "keys";
const clicking = (): Reach => "clicks";
const acting = (args: Record<string, unknown>): Reach => ACTION_REACH[String(args.action)];
const arranging = (): Reach => undefined;

/**
 * The arguments of a call on the user's screen, aimed at the window it was judged on by its handle:
 * a title names whichever window has it when the call is made, which may be another by then.
 */
function pinned<T extends { window?: string }>(args: T): T {
  const hwnd = judged(args)?.window;
  return hwnd === undefined ? args : { ...args, window: windowId(hwnd) };
}

// app_launch starts any program with any arguments, as a shell would.
const tools: ToolDef[] = [
  {
    name: "desktop_windows", risk: "observe", group: "desktop", title: "List the open windows",
    description: "The windows open on the user's Windows desktop, front to back, with an id (w1a2b), title, program, which screen and where, and the screens there are. Start here, then desktop_snapshot reads one.",
    schema: {},
    run: (box, caller) => desktopService(box).windows(caller),
  },
  {
    name: "desktop_snapshot", risk: "observe", seesScreen: true, group: "desktop", title: "Read a window",
    description: "A window's controls as compact text: each with a ref (d12), its role, name, value and state, open menus and dialogs included. Works on windows behind others and does not disturb the user. " +
      "Long lists are summed up and the whole stays inside a budget; find looks for a text instead. Actions already answer with what they changed, so you rarely need this after one. For web pages use the browser_* tools.",
    schema: {
      window: windowArg(),
      scope: z.string().optional().describe("Read only inside this control (a target). On a text field or document: its text."),
      find: z.string().optional().describe("Only the controls whose name, value or id holds this text."),
      changes_only: z.boolean().optional().describe("Only what is different from your last look."),
      budget: z.number().optional().describe("Most characters to return (default 6000)."),
      offset: z.number().int().optional().describe("Continue from here, as a cut-off snapshot told you."),
      boxes: z.boolean().optional().describe("Also say where each control is, as x,y,width,height."),
    },
    run: (box, caller, args) => desktopService(box).snapshot(caller, args),
  },
  {
    name: "desktop_click", asksFirst: onUsersScreen, facts: screenFacts(clicking), group: "desktop", title: "Click in a window",
    description: "Click a control in a window on the user's desktop. It is pressed directly, without moving the user's pointer or taking their keyboard; your own drawn cursor shows where. " +
      "Where a program takes only real clicks, the pointer is borrowed for a split second while the user is still, and put back. If the user is in that window it waits until they leave. Answers with what changed.",
    schema: {
      target: target(), window: windowArg(), nth: nth(),
      button: z.enum(["left", "right", "middle"]).optional().describe("right reads the context menu; add choose to pick from it."),
      double: z.boolean().optional(),
      choose: z.string().optional().describe('Right-click and take this entry of the context menu, e.g. "Rename" or "New > Folder".'),
      real: real(), wait_seconds: waitSeconds(),
    },
    maxSeconds: 660, run: (box, caller, args) => desktopService(box).click(caller, pinned(args)),
  },
  {
    name: "desktop_type", asksFirst: onUsersScreen, facts: screenFacts(typing), group: "desktop", title: "Type in a window",
    description: "Type text into a field of a window, named by its label, text or ref; without a target, where that window's caret is. Works on windows in the background. A field's content is replaced, a document is added to at the caret; clear says otherwise. Answers with what changed.",
    schema: {
      target: target().optional(), text: z.string().optional().describe("The text. An empty text with a target clears the field."), window: windowArg(), nth: nth(),
      secret: z.string().optional().describe("Instead of text: a stored secret by its name (secret_list), typed in without you ever seeing it, when the user's rules for it allow."),
      clear: z.boolean().optional().describe("true: replace what is there. false: add to it."),
      submit: z.boolean().optional().describe("Press enter afterwards."),
      real: real(), wait_seconds: waitSeconds(),
    },
    maxSeconds: 900, run: async (box, caller, given) => {
      const args = pinned(given);
      if (args.secret === undefined) {
        if (args.text === undefined) throw new ToolError("Give the text to type, or the name of a stored secret.");
        return desktopService(box).type(caller, args);
      }
      if (args.text !== undefined) throw new ToolError("Give text or secret, not both.");
      // The user's rules for the secret decide, and may ask them; its value is hidden from every answer from then on.
      // An answer for typing it holds for the window it is typed into (its program file and title), and never for a program's environment.
      const window = await desktopService(box).peek(caller, { window: args.window, target: args.target }).catch(() => undefined);
      if (!window) throw new ToolError("Say which window to type the secret into (window), so the user can be asked about that one.");
      const into = { program: window.path || window.process, title: window.title || window.process, cls: window.cls };
      const value = await secretsOf(box).resolveForEnv(caller, args.secret, `typing it into ${args.window ?? "a window"}${args.target ? ` (${args.target})` : ""}`, into);
      // The user may have taken a while to answer: the window must still be the one they were asked
      // about, with the same program and title (a browser's title follows the page it shows).
      const now = await desktopService(box).peek(caller, { window: windowId(window.hwnd) }).catch(() => undefined);
      if (!now || now.hwnd !== window.hwnd || (now.path || now.process) !== into.program || (now.title || now.process) !== into.title || now.cls !== into.cls) {
        throw new ToolError("The window changed while the user was asked (it closed, or shows something else now), so the secret was not typed. Call again to be asked about the window as it is.");
      }
      return desktopService(box).type(caller, { ...args, window: windowId(window.hwnd), text: value });
    },
  },
  {
    name: "desktop_press", asksFirst: onUsersScreen, facts: screenFacts(typing), group: "desktop", title: "Press keys in a window",
    description: "Press a key or shortcut in a window: enter, esc, tab, down, f5, ctrl+s, alt+f4, or a list pressed in order. Plain keys go to the control directly; most shortcuts borrow the keyboard for a moment. To type text use desktop_type; for a menu entry desktop_action menu needs no keyboard.",
    schema: {
      keys: z.union([z.string(), z.array(z.string())]).describe('One key or shortcut, or a list, e.g. ["down","down","enter"].'),
      window: windowArg(), target: z.string().optional().describe("The control to press them in. Default: the one with the focus."),
      real: real(), wait_seconds: waitSeconds(),
    },
    maxSeconds: 660, run: (box, caller, args) => desktopService(box).press(caller, pinned(args)),
  },
  {
    name: "desktop_action", asksFirst: onUsersScreen, facts: screenFacts(acting), group: "desktop", title: "Menus, lists, sliders, scrolling, dragging",
    description: "What a click is not enough for: menu (\"File > Save As\"; with a target, that control's context menu), select a list entry or tab, expand or collapse, toggle, set_value (a field, a slider, a dropdown's entry, a checkbox on/off), scroll, focus, invoke, and drag to another control or point. All but drag work without the pointer. Answers with what changed.",
    schema: {
      action: z.enum(["invoke", "toggle", "select", "expand", "collapse", "scroll", "set_value", "focus", "menu", "drag"]),
      target: target().optional(), window: windowArg(), nth: nth(),
      menu: z.string().optional().describe('For menu: the way through it, e.g. "File > Save As".'),
      value: z.string().optional().describe("For set_value: the text, the number, the dropdown's entry, or on/off."),
      direction: z.enum(["up", "down", "left", "right", "top", "bottom", "into_view"]).optional().describe("For scroll. into_view (default with a target) brings the target into view."),
      amount: z.number().optional().describe("For scroll: how many pages (default 1)."),
      to: z.string().optional().describe("For drag: where to, a target or \"x,y\"."),
      add: z.boolean().optional().describe("For select: keep what is selected already."),
      real: real(), wait_seconds: waitSeconds(),
    },
    maxSeconds: 660, run: (box, caller, args) => desktopService(box).action(caller, pinned(args)),
  },
  {
    name: "desktop_wait", risk: "observe", seesScreen: true, group: "desktop", title: "Wait for something in a window",
    description: "Wait until a window appears, a text or control shows in a window, or one of them is gone. Better than taking snapshots in a loop.",
    schema: {
      for: z.enum(["window", "text", "element", "gone"]).describe("gone: until the text, target or window given is no longer there."),
      window: z.string().optional().describe("The window to wait for (a part of its title), or to look in."),
      text: z.string().optional(), target: z.string().optional().describe("The control, for element or gone."),
      timeout: z.number().min(0).max(600).optional().describe("Seconds (default 30)."),
    },
    maxSeconds: 620, run: (box, caller, args) => desktopService(box).waitUntil(caller, args),
  },
  {
    name: "desktop_screenshot", risk: "observe", seesScreen: true, group: "desktop", title: "Picture of a window or screen",
    description: "A picture of one window (also when it is behind others, without bringing it forward), of a screen, or of a region, shown to you and kept with your task's report. marks paints each control's ref on it, to use as a target. A snapshot is cheaper when you only need the text.",
    schema: {
      window: windowArg(), screen: z.number().int().optional().describe("A whole screen by its number from desktop_windows."),
      region: z.string().optional().describe('Only this part: "x,y,width,height" in screen coordinates.'),
      marks: z.boolean().optional().describe("Paint refs over the controls that can be clicked."),
      caption: z.string().optional().describe("What the picture shows, for the task report."),
      save_to: z.string().optional().describe("Also save a copy at this path inside your project."),
      inline: z.boolean().optional().describe("false: only save it, do not show it to you."),
    },
    run: (box, caller, args) => desktopService(box).screenshot(caller, args),
  },
  {
    name: "desktop_ocr", risk: "observe", seesScreen: true, group: "desktop", title: "Read text off a picture of a window",
    description: "Reads the text drawn in a window with Windows' own text recognition, each line with where it is. For programs whose snapshot is empty (canvas, games, remote desktops, pictures).",
    schema: {
      window: windowArg(), region: z.string().optional().describe('Only this part: "x,y,width,height" in screen coordinates.'),
      find: z.string().optional().describe("Only lines holding this text."),
      language: z.string().optional().describe('A language tag such as "en-US" or "bg-BG". Default: the user\'s languages.'),
    },
    run: (box, caller, args) => desktopService(box).ocr(caller, args),
  },
  {
    name: "window_manage", asksFirst: onUsersScreen, facts: screenFacts(arranging), group: "desktop", title: "Move, size, minimize or close a window",
    description: "Bring a window to the front for the user, minimize, maximize, restore, move (to a point or another screen), resize or close it. All but focus leave the user's own window in front. close asks politely: a program with unsaved work asks back, and you are told.",
    schema: {
      window: windowArg(), action: z.enum(["focus", "minimize", "maximize", "restore", "move", "resize", "close"]),
      x: z.number().int().optional().describe("Left edge on the desktop; on that screen when screen is given."), y: z.number().int().optional(),
      width: z.number().int().optional(), height: z.number().int().optional(),
      screen: z.number().int().optional().describe("For move: the screen to put it on."),
      wait_seconds: waitSeconds(),
    },
    maxSeconds: 660, run: (box, caller, args) => desktopService(box).manage(caller, pinned(args)),
  },
  {
    name: "app_launch", shellLike: true, asksFirst: true, group: "desktop", title: "Start a program",
    // Without arguments of its own, one program file can be allowed, and that file is what starts; with them it is asked about each time.
    facts: async (box, caller, args) => (args.args ? undefined : appFacts(caller, await desktopService(box).launchFile(caller, args).catch(() => undefined))),
    description: "Start a program by its Start-menu name (Notepad, Excel, Calculator, also Store apps) or its path, and get the window it opens. The user's own window stays in front. The program stays open after your task unless you close it with window_manage.",
    schema: {
      name: z.string().optional().describe("As in the Start menu."), path: z.string().optional().describe("Or the path of a program or document."),
      args: z.string().optional().describe("Arguments, as on a command line."),
      focus: z.boolean().optional().describe("Let its window come to the front, when it is meant for the user."),
      timeout: z.number().optional().describe("Seconds to wait for its window (default 20)."),
    },
    maxSeconds: 160, run: (box, caller, args) => desktopService(box).launch(caller, args),
  },
  ...ownTools,
];

export const area: ToolArea = {
  name: "desktop",
  tools,
  init: (box) => void desktopService(box),
  view: (box) => ({ ...desktopService(box).view(), own: ownDesktops(box).view() }),
  route: (box, req) => {
    const service = desktopService(box);
    if (req.path === "own" || req.path.startsWith("own/")) return ownDesktops(box).route(req);
    if (req.path === "cursors" && req.method === "GET") return service.view();
    if (req.path === "stop" && req.method === "POST") return { stopped: service.stopCaller(String(req.body?.key ?? "")) };
    // Which desktop a caller works on: { key, mode: "shared" | "own" }.
    if (req.path === "mode" && req.method === "POST") {
      service.setMode(String(req.body?.key ?? ""), req.body?.mode, true);
      return { key: req.body?.key, mode: service.mode(String(req.body?.key ?? "")) };
    }
    return undefined;
  },
};
