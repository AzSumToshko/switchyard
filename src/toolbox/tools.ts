// The tools of the "switchyard-tools" MCP server: what each is called, what it tells an agent
// about itself, what it takes, and which part of the toolbox does the work. The MCP process reads
// the first three and passes calls on; the daemon runs them. One list, so the two cannot disagree.
import { z } from "zod";
import { AREAS } from "./areas";
import type { Toolbox } from "./service";
import { openFacts, placed, programFacts, siteScope } from "./scopes";
import { riskOf, type CallFacts, type ToolDef } from "./tooldef";
import type { Caller } from "./outputs";

export type { ToolDef } from "./tooldef";

const TARGET =
  'Which element: a ref from a snapshot ("e12"); its visible text or accessible name ("Save"); a line copied from a snapshot (button "Save"); label=Email; placeholder=Search; css=.selector; or a point "x,y". ' +
  "When several match you are told which, and pick one by ref or nth.";
const SAME = "The element, named as for browser_click: a ref, its text, role \"name\", label=…, css=…, or x,y.";
const target = (full = false) => z.string().describe(full ? TARGET : SAME);
const nth = () => z.number().int().min(1).optional().describe("Which of several matches, counted from 1.");
const tab = () => z.string().optional().describe("A tab id from browser_tabs. Default: the tab you are in.");
const saveTo = () => z.string().optional().describe("Also save a copy at this path inside your project (relative to your working folder, or absolute).");

// Risks, which set what asks first (src/policygate.ts): opening or checking a page sends a request
// out, so it is not "observe"; an HTTP request reaches outside; a picture of one window brings it to
// the front; the clipboard may hold a password the user just copied, so reading it is "outward".
// serve_start and open_for_user start programs as a shell would, so they ask until the user allows them.
const BASE_TOOLS: ToolDef[] = [
  {
    name: "browser_open", risk: "act", group: "browser", title: "Open a page",
    description: "Open an address in your own browser and get a compact snapshot of the page: its controls with refs, headings and text. Your browser is yours alone: other agents cannot see or touch your tabs, cookies or storage. " +
      "Takes a web address, localhost:3000, or a file in your project. Also goes back, forward or reloads. Console errors and failed requests are reported with every answer.",
    schema: {
      url: z.string().optional().describe("Address to open. http(s)://…, localhost:5173/path, or a path to an HTML file in your project."),
      action: z.enum(["back", "forward", "reload"]).optional().describe("Instead of url: move in the tab's history, or reload."),
      new_tab: z.boolean().optional().describe("Open in a new tab instead of the one you are in."),
      wait: z.enum(["load", "idle", "none"]).optional().describe("load (default): until the page has loaded. idle: until the network is quiet too. none: do not wait."),
      viewport: z.string().optional().describe("Window size: desktop (1280x800, default), laptop, wide, tablet, phone, or WIDTHxHEIGHT."),
      profile: z.string().optional().describe("Only on your first call: a named profile kept on disk, to stay signed in to an app between sessions. Without it your browser starts clean and leaves nothing behind."),
      snapshot: z.boolean().optional().describe("false: answer with the title and address only."),
      max_chars: z.number().optional().describe("Budget for the snapshot (default 5000 characters)."),
      timeout_seconds: z.number().optional(),
    },
    maxSeconds: 130, run: (box, caller, args) => box.browser.open(caller, args),
  },
  {
    name: "browser_check", risk: "act", group: "browser", title: "Check a page in one call",
    description: "Open a page (or take the one you are on), wait until it is quiet, and report how it is doing: a screenshot you can see, console errors, failed requests, load time, and a compact snapshot. " +
      "Use it to verify a page after a change instead of separate open, screenshot, console and network calls. Optionally in several window sizes and with an accessibility check.",
    schema: {
      url: z.string().optional().describe("Address to check. Omit to check the page you are on, as it is."),
      viewports: z.array(z.string()).optional().describe('Window sizes to take pictures in, e.g. ["desktop","phone"].'),
      full_page: z.boolean().optional().describe("Picture of the whole page, not only what the window shows."),
      a11y: z.boolean().optional().describe("Also run the accessibility check."),
      snapshot: z.boolean().optional().describe("false: leave the snapshot out."),
      caption: z.string().optional().describe("What the picture shows, for the task report."),
      save_to: saveTo(),
      timeout_seconds: z.number().optional(),
    },
    maxSeconds: 180, run: (box, caller, args) => box.browser.check(caller, args),
  },
  {
    name: "browser_snapshot", risk: "observe", group: "browser", title: "Read the page",
    description: "The page as compact text: every control with a ref (e12), headings, regions, and text cut short. Long lists are summed up and the whole stays inside a budget; read on with offset, or ask browser_find. " +
      "changes_only gives just what changed since your last look. Actions already answer with what they changed, so you rarely need this after a click.",
    schema: {
      changes_only: z.boolean().optional().describe("Only what is different from your last look at the page."),
      scope: z.string().optional().describe("Read only inside this element (a target, e.g. a dialog's ref or css=main)."),
      text: z.enum(["none", "brief", "full"]).optional().describe("none: controls and headings only. brief (default): text cut short. full: all text, lists not summed up."),
      links: z.boolean().optional().describe("Show where links lead."),
      viewport_only: z.boolean().optional().describe("Only what the window shows now."),
      offset: z.number().int().optional().describe("Continue from this item, as a cut-off snapshot told you."),
      max_chars: z.number().optional().describe("Budget (default 6000 characters, about 1500 tokens)."),
      tab: tab(),
    },
    run: (box, caller, args) => box.browser.snapshot(caller, args),
  },
  {
    name: "browser_find", risk: "observe", group: "browser", title: "Find elements on the page",
    description: "Look for elements instead of reading the whole page: by text (in names, values, links), by role (button, link, textbox, heading, …), or by CSS selector. Answers with matching lines and refs, and where each is.",
    schema: {
      text: z.string().optional().describe("Words to look for, in any case."),
      role: z.string().optional().describe("Only this kind: button, link, textbox, checkbox, combobox, heading, text, img, dialog, …"),
      css: z.string().optional().describe("A CSS selector, instead of text and role."),
      limit: z.number().int().optional().describe("How many to show (default 20)."),
      offset: z.number().int().optional(),
      tab: tab(),
    },
    run: (box, caller, args) => box.browser.find(caller, args),
  },
  {
    name: "browser_click", group: "browser", title: "Click",
    description: "Click an element with a real mouse click. It is scrolled into view and waited for until it is visible, enabled, still and not covered; if it cannot be clicked you are told what is in the way. Answers with what changed on the page.",
    schema: {
      target: target(true), nth: nth(),
      button: z.enum(["left", "right", "middle"]).optional(),
      double: z.boolean().optional().describe("Double-click."),
      modifiers: z.array(z.string()).optional().describe('Keys held meanwhile, e.g. ["Control"].'),
      force: z.boolean().optional().describe("Click even if something covers it."),
      timeout_seconds: z.number().optional().describe("How long to wait for it to become clickable (default 5)."),
      tab: tab(),
    },
    maxSeconds: 90, run: (box, caller, args) => box.browser.click(caller, args),
  },
  {
    name: "browser_type", group: "browser", title: "Type into a field",
    description: "Type text into a field, replacing what it holds. Name the field by its label, placeholder, ref or selector. Answers with what changed. For several fields at once use browser_fill.",
    schema: {
      target: target(), text: z.string().describe("The text. An empty text clears the field."), nth: nth(),
      append: z.boolean().optional().describe("Add to what is there instead of replacing it."),
      submit: z.boolean().optional().describe("Press Enter afterwards."),
      slowly: z.boolean().optional().describe("Key by key, for fields that react to each key (autocomplete, masks)."),
      tab: tab(),
    },
    maxSeconds: 60, run: (box, caller, args) => box.browser.type(caller, args),
  },
  {
    name: "browser_fill", group: "browser", title: "Fill a form",
    description: "Fill several fields in one call and optionally submit. Each field takes what fits it: text for a text field, true/false for a checkbox or radio, an option's text for a select, a path for a file input, 2025-03-31 for a date.",
    schema: {
      fields: z.array(z.object({ target: target(), value: z.union([z.string(), z.boolean(), z.array(z.string())]).describe("Text, true/false, an option, or file path(s)."), nth: nth() })).describe("The fields, in order."),
      submit: z.union([z.boolean(), z.string()]).optional().describe('true: press Enter after the last field. Or a target to click, e.g. button "Sign in".'),
      tab: tab(),
    },
    maxSeconds: 120, run: (box, caller, args) => box.browser.fill(caller, args),
  },
  {
    name: "browser_press", group: "browser", title: "Press keys",
    description: "Press a key or a shortcut: Enter, Escape, Tab, ArrowDown, Control+A, Shift+Tab, F5, or a single character. Several in a row as a list. Answers with what changed.",
    schema: {
      keys: z.union([z.string(), z.array(z.string())]).describe('One key or shortcut, or a list pressed in order, e.g. ["ArrowDown","ArrowDown","Enter"].'),
      target: z.string().optional().describe("Click this element first, to put the focus there."),
      tab: tab(),
    },
    run: (box, caller, args) => box.browser.press(caller, args),
  },
  {
    name: "browser_action", group: "browser", title: "Hover, select, check, scroll, drag, upload",
    description: 'The less common ways to act on an element. hover: move the pointer over it (menus, tooltips). select: choose an option by its text. check / uncheck. scroll: to an element, or target "top", "bottom", "down", "up". drag: from target to `to`. upload: give a file input its file(s), from your project. focus.',
    schema: {
      action: z.enum(["hover", "select", "check", "uncheck", "scroll", "drag", "upload", "focus"]),
      target: z.string().optional().describe(`${SAME} For scroll also: top, bottom, down, up.`), nth: nth(),
      value: z.union([z.string(), z.array(z.string())]).optional().describe("select: the option's text or value. upload: file path(s)."),
      to: z.string().optional().describe("drag: where to drop, a target or x,y."),
      by: z.number().optional().describe("scroll down/up: how many pixels (default most of a window)."),
      tab: tab(),
    },
    maxSeconds: 60, run: (box, caller, args) => box.browser.action(caller, args),
  },
  {
    name: "browser_wait", risk: "observe", group: "browser", title: "Wait for something on the page",
    description: "Wait until a text appears or goes away, an element appears or goes away, the address contains something, or the network is quiet. Give several and all must hold. On a timeout you are told what the page shows instead. Clicks and navigation already wait for the page to settle; use this for things that take longer.",
    schema: {
      text: z.string().optional().describe("Text that must appear."),
      text_gone: z.string().optional().describe('Text that must go away (e.g. "Loading").'),
      target: z.string().optional().describe("An element that must appear."),
      target_gone: z.string().optional().describe("An element that must go away."),
      url: z.string().optional().describe("The address must contain this (or match it as a regular expression)."),
      idle: z.boolean().optional().describe("No request in flight for half a second."),
      seconds: z.number().optional().describe("Just wait this long. Rarely the right tool."),
      timeout_seconds: z.number().optional().describe("Give up after this long (default 10, at most 120)."),
      tab: tab(),
    },
    maxSeconds: 130, run: (box, caller, args) => box.browser.wait(caller, args),
  },
  {
    name: "browser_screenshot", risk: "observe", group: "browser", title: "Take a screenshot",
    description: "A picture of the page: what the window shows, the whole page, or one element. You get it inline (scaled down) and as a full-size PNG in your own folder under ~/.switchyard; a Switchyard task's pictures also go into its report. " +
      "One call can take several window sizes and light and dark. format pdf saves the page as a PDF instead.",
    schema: {
      target: z.string().optional().describe("Only this element."),
      full_page: z.boolean().optional().describe("The whole page, top to bottom."),
      viewports: z.array(z.string()).optional().describe("Several window sizes in one call: desktop, laptop, wide, tablet, phone, or WIDTHxHEIGHT."),
      schemes: z.array(z.enum(["light", "dark"])).optional().describe('["light","dark"] for both colour schemes.'),
      caption: z.string().optional().describe("What it shows, in a few words (used in the task report)."),
      save_to: saveTo(),
      inline: z.boolean().optional().describe("false: do not return the picture itself, only its path."),
      attach: z.boolean().optional().describe("false: keep it out of the task report."),
      format: z.enum(["png", "pdf"]).optional(),
      tab: tab(),
    },
    maxSeconds: 120, run: (box, caller, args) => box.browser.screenshot(caller, args),
  },
  {
    name: "browser_diff", risk: "observe", group: "browser", title: "Compare before and after",
    description: 'See what a change did to how the page looks. Call with action "baseline" before, make the change (click, edit code and reload, resize), then "compare": you get how much of the picture differs, where, a picture with the differences marked in red, and what changed in the page\'s text and controls.',
    schema: {
      action: z.enum(["baseline", "compare"]),
      name: z.string().optional().describe("To keep several baselines apart."),
      full_page: z.boolean().optional(),
      target: z.string().optional().describe("Compare only this element."),
      threshold: z.number().optional().describe("How different a pixel must be to count, 0 to 765 (default 40)."),
      save_to: saveTo(),
      tab: tab(),
    },
    maxSeconds: 90, run: (box, caller, args) => box.browser.diff(caller, args),
  },
  {
    name: "browser_console", risk: "observe", group: "browser", title: "Read the console",
    description: "The page's console messages and uncaught errors, newest last, repeats counted. Filter by level or text. New errors are already mentioned with every answer; this shows them all.",
    schema: {
      level: z.enum(["error", "warning", "info", "all"]).optional().describe("The least serious level to show (default all)."),
      contains: z.string().optional(),
      last: z.number().int().optional().describe("How many (default 30)."),
      clear: z.boolean().optional().describe("Forget them afterwards."),
      tab: tab(),
    },
    run: (box, caller, args) => box.browser.console(caller, args),
  },
  {
    name: "browser_network", risk: "observe", group: "browser", title: "Read the network requests",
    description: "The requests the page made: status, method, address, type, time and size. Filter to failed ones, by address, method or type. body_of shows one response's body (JSON indented) and saves all of it.",
    schema: {
      failed: z.boolean().optional().describe("Only failed requests and answers of 400 and up."),
      url: z.string().optional().describe("Only addresses containing this."),
      method: z.string().optional(),
      type: z.string().optional().describe("document, fetch, xhr, script, stylesheet, image, font, websocket, …"),
      last: z.number().int().optional().describe("How many (default 25)."),
      body_of: z.number().int().optional().describe("Show the response of the request with this number."),
      clear: z.boolean().optional(),
      tab: tab(),
    },
    run: (box, caller, args) => box.browser.network(caller, args),
  },
  {
    name: "browser_eval", group: "browser", title: "Run JavaScript in the page",
    description: "Run JavaScript in the page and get the result as JSON. An expression (document.title), a function (() => …, async allowed), or statements with return. With a target, the function gets that element as its argument. Reach for it when no other tool fits; clicking and typing are better done with their own tools, which use real input.",
    schema: {
      code: z.string().describe("Expression, function, or statements with return."),
      target: z.string().optional().describe("An element handed to the function as its argument."),
      max_chars: z.number().optional().describe("Cut the result here (default 4000); all of it is saved to a file."),
      tab: tab(),
    },
    maxSeconds: 90, run: (box, caller, args) => box.browser.evaluate(caller, args),
  },
  {
    name: "browser_tabs", group: "browser", title: "Your tabs",
    description: "List, open, switch to or close your tabs. Only your own are ever listed. close_all ends your browser: its tabs, cookies and storage.",
    schema: {
      action: z.enum(["list", "new", "select", "close", "close_all"]).optional().describe("Default: list."),
      id: z.string().optional().describe("The tab, for select and close (default for close: the one you are in)."),
      url: z.string().optional().describe("new: the address to open."),
    },
    run: (box, caller, args) => box.browser.tabs(caller, args),
  },
  {
    name: "browser_emulate", group: "browser", title: "Emulate a device or condition",
    description: "Change what the page thinks it runs on, until changed back: window size or device, light or dark, reduced motion, print media, offline, a slow network, a location, time zone, locale, user agent. reset undoes all of it. Without arguments it says what is set.",
    schema: {
      viewport: z.string().optional().describe("desktop, laptop, wide, tablet, phone, or WIDTHxHEIGHT."),
      scheme: z.enum(["light", "dark", "none"]).optional(),
      reduced_motion: z.boolean().optional(),
      media: z.enum(["screen", "print", "none"]).optional(),
      offline: z.boolean().optional(),
      network: z.string().optional().describe("slow-3g, fast-3g, 4g, or none."),
      geolocation: z.union([z.object({ latitude: z.number(), longitude: z.number() }), z.literal("none")]).optional(),
      timezone: z.string().optional().describe("e.g. Europe/Sofia"),
      locale: z.string().optional().describe("e.g. bg-BG"),
      user_agent: z.string().optional(),
      reset: z.boolean().optional(),
      tab: tab(),
    },
    run: (box, caller, args) => box.browser.emulate(caller, args),
  },
  {
    name: "browser_storage", group: "browser", title: "Cookies and storage",
    description: "Read, set, remove or clear your browser's cookies, or the page's localStorage or sessionStorage. Useful to sign in with a token, to look at what an app stored, or to start clean.",
    schema: {
      kind: z.enum(["cookies", "local", "session"]),
      action: z.enum(["get", "set", "remove", "clear"]).optional().describe("Default: get."),
      name: z.string().optional().describe("One cookie or key. Omit with get to list all."),
      value: z.string().optional(),
      domain: z.string().optional().describe("cookies: only this domain (get), or the domain to set for."),
      url: z.string().optional().describe("cookies, set: the site it is for, when no page of it is open."),
      tab: tab(),
    },
    run: (box, caller, args) => box.browser.storage(caller, args),
  },
  {
    name: "browser_dialog", group: "browser", title: "Alerts, confirms and prompts",
    description: "By default the page's alert, confirm and prompt dialogs are accepted by themselves and you are told about each, so nothing ever hangs. Set policy to dismiss them instead, or to hold them open so you can answer each with action accept or dismiss.",
    schema: {
      action: z.enum(["accept", "dismiss"]).optional().describe("Answer the dialog that is open (policy hold)."),
      text: z.string().optional().describe("What to type into a prompt."),
      policy: z.enum(["accept", "dismiss", "hold"]).optional().describe("What happens to dialogs from now on."),
      tab: tab(),
    },
    run: (box, caller, args) => box.browser.dialog(caller, args),
  },
  {
    name: "browser_a11y", risk: "observe", group: "browser", title: "Accessibility check",
    description: "Check the page against WCAG with axe-core: missing names and labels, poor contrast, wrong roles, and so on. Problems come sorted by how serious they are, each with the elements and how to fix them.",
    schema: {
      scope: z.string().optional().describe("A CSS selector: check only inside it."),
      level: z.enum(["A", "AA", "AAA"]).optional().describe("Default AA, with best practices."),
      rules: z.array(z.string()).optional().describe('Only these axe rules, e.g. ["color-contrast"].'),
      max: z.number().int().optional().describe("How many kinds of problem to list (default 12)."),
      tab: tab(),
    },
    maxSeconds: 120, run: (box, caller, args) => box.browser.a11y(caller, args),
  },
  {
    name: "browser_record", group: "browser", title: "Record a flow",
    description: "Record what the tab shows while you go through a flow. start, do the steps, stop: you get one picture with a frame per step, each with its time and what you did, plus a page that plays the recording back. A Switchyard task's recording goes into its report.",
    schema: { action: z.enum(["start", "stop"]), name: z.string().optional().describe("What the flow is, in a word or two."), tab: tab() },
    maxSeconds: 90, run: (box, caller, args) => box.browser.record(caller, args),
  },
  {
    name: "browser_attach", risk: "outward", asksFirst: true, group: "browser", title: "Work in the user's own browser",
    description: "Work in the user's own Edge or Chrome, signed in as they are, instead of your private browser. Only for tasks that need their sign-ins; anything else belongs in your private browser. " +
      "You get tabs you open yourself (in a tab group with your name) and tabs the user shares with you, never others. The other browser_* tools then act there until browser_detach. The user connects their browser once; if it is not connected you are told what they have to do.",
    schema: {
      url: z.string().optional().describe("Open this address there right away, in a tab of your own."),
      browser: z.enum(["edge", "chrome"]).optional().describe("Which, when the user connected both."),
      wait_seconds: z.number().optional().describe("Wait this long for the user to connect it (default 0, at most 300)."),
    },
    maxSeconds: 330, run: (box, caller, args) => box.browser.attached.attach(caller, args),
  },
  {
    name: "browser_detach", group: "browser", title: "Leave the user's browser",
    description: "Give the user's own browser back and go on in your private one. Tabs you opened there stay open for the user unless close_tabs is set; tabs they shared are never closed.",
    schema: { close_tabs: z.boolean().optional().describe("Close the tabs you opened there.") },
    run: (box, caller, args) => box.browser.attached.detach(caller, args),
  },
  {
    name: "browser_handoff", group: "browser", title: "Hand the page to the user",
    description: "When a page needs the user themselves (a login, a second factor, a captcha, a payment), put it in front of them in a real window and wait until they are done. Then you go on where they ended, with the sign-in. " +
      "Never type a password you were not given, and never try to get past a captcha: hand it over. If they are not done within the wait you get an id: carry on with other work, or call again with it.",
    schema: {
      reason: z.string().optional().describe('What they should do, e.g. "Sign in to GitHub, with the code from your phone".'),
      tab: tab(),
      id: z.string().optional().describe("Keep waiting for a handoff started earlier."),
      wait_seconds: z.number().optional().describe("How long to wait (default 50, at most 840)."),
    },
    maxSeconds: 900, run: (box, caller, args) => box.browser.handoffs.tool(caller, args),
  },
  {
    name: "browser_downloads", group: "browser", title: "Files the browser downloads",
    description: "What your browser downloaded or is downloading. list: all of them, with progress and path. wait: until the running one (or the next to start) is complete. save: a copy of a finished one into your project. Click what starts the download first.",
    schema: {
      action: z.enum(["list", "wait", "save"]),
      id: z.string().optional().describe('One download, e.g. "d2". Default: the running or the latest one.'),
      save_to: z.string().optional().describe("Where in your project to put a copy (wait and save): a path, or a folder ending in /."),
      timeout_seconds: z.number().optional().describe("wait: give up after this long (default 60, at most 600)."),
    },
    maxSeconds: 610, run: (box, caller, args) => box.browser.downloads.tool(caller, args),
  },
  {
    name: "browser_script", group: "browser", title: "Save and rerun a flow",
    description: "Keep what you just did in a tab as a named script for this project, run it again in one call, or write it out as a Playwright test. save: takes your successful actions in this tab, elements named by role and text; params makes values changeable, and a typed password always becomes a parameter. " +
      "run: does the steps and stops at the first that fails, with the page as it is then. export: a Playwright test file (save_to). list: this project's scripts, also those other agents saved.",
    schema: {
      action: z.enum(["save", "run", "list", "export"]),
      name: z.string().optional().describe('The script, e.g. "sign-in".'),
      params: z.record(z.string(), z.string()).optional().describe('save: values you typed that should be changeable, e.g. {"email":"a@b.c"}. run: their values this time.'),
      last: z.number().int().min(1).optional().describe("save: only your last so many steps."),
      description: z.string().optional().describe("save: what it does, in a few words."),
      from_step: z.number().int().min(1).optional().describe("run: begin at this step."),
      save_to: z.string().optional().describe('export: the file in your project, e.g. "tests/sign-in.spec.ts".'),
      tab: tab(),
    },
    maxSeconds: 600, run: (box, caller, args) => box.browser.scripts.tool(caller, args, (tool, stepArgs) => box.allows(tool, caller, stepArgs)),
  },

  {
    name: "serve_start", shellLike: true, asksFirst: true, group: "toolbox", title: "Start a dev server",
    // A line with {port} in it has no answer of its own: none of the everyday commands an answer covers takes one.
    facts: (_box, caller, args) => programFacts(caller, { command: args.command, cwd: args.cwd, env: args.env, shell: "cmd" }),
    description: "Start a dev server or any long-running command on a port that is free, and wait until it answers. The port is given to the command as the PORT variable and wherever you write {port}. " +
      "You get its address and first output; it keeps running after this call. It is stopped when your Switchyard task ends, or with serve_stop. Use this instead of picking a port and running the server in the background yourself.",
    schema: {
      command: z.string().describe('The command, as in a shell: "bun run dev", "DEMO=1 bun dev/ui-dev.ts", "vite --port {port}".'),
      name: z.string().optional().describe("What to call it (default: from the command)."),
      cwd: z.string().optional().describe("Folder to run in (default: your working folder)."),
      port: z.number().int().optional().describe("A port you would like; another is taken when it is busy."),
      env: z.record(z.string(), z.string()).optional().describe("Extra environment variables."),
      ready_path: z.string().optional().describe("The path that must answer for it to count as up (default /)."),
      ready_log: z.string().optional().describe("Instead: a regular expression its output must print, for things that are not web servers."),
      timeout_seconds: z.number().optional().describe("How long to wait for it to come up (default 40)."),
      keep: z.boolean().optional().describe("Leave it running after your task ends."),
    },
    maxSeconds: 320, run: (box, caller, args) => box.serve.start(caller, args),
  },
  {
    name: "serve_logs", risk: "observe", group: "toolbox", title: "Read a server's output",
    description: "The latest output of something you started with serve_start, with its state. Filter with a regular expression, or pass since_line to get only what is new. Without a name, when you have several, it lists them.",
    schema: {
      name: z.string().optional(),
      lines: z.number().int().optional().describe("How many lines (default 40)."),
      contains: z.string().optional().describe("Only lines matching this regular expression, e.g. error|warn."),
      since_line: z.number().int().optional().describe("Only lines after this one."),
    },
    run: (box, caller, args) => box.serve.logs(caller, args),
  },
  {
    name: "serve_stop", group: "toolbox", title: "Stop a server",
    description: "Stop something you started with serve_start, with everything it started. Its port is free again afterwards.",
    schema: { name: z.string().optional(), all: z.boolean().optional().describe("Stop everything you started.") },
    run: (box, caller, args) => box.serve.stop(caller, args),
  },
  {
    name: "free_port", risk: "observe", group: "toolbox", title: "Get a free port",
    description: "A port on this computer that nothing is listening on right now. serve_start does this for you; use it when you start a server some other way.",
    schema: { preferred: z.number().int().optional().describe("Use this one if it is free.") },
    run: async (box, _caller, args) => ({ text: String(await box.port(args.preferred)) }),
  },
  {
    name: "http_request", risk: "outward", group: "toolbox", title: "Make an HTTP request", facts: (_box, _caller, args) => placed(siteScope(args.url)),
    description: "Call an HTTP API: method, headers, body. You get the status, the main headers and the body, JSON indented and cut to a budget; the whole response is saved to a file in your folder. Use it to test an endpoint without writing a curl command.",
    schema: {
      url: z.string(),
      method: z.string().optional().describe("Default GET, or POST when there is a body."),
      headers: z.record(z.string(), z.string()).optional(),
      json: z.any().optional().describe("A value sent as a JSON body."),
      body: z.string().optional().describe("A raw body."),
      max_chars: z.number().optional().describe("Cut the body here (default 4000)."),
      follow_redirects: z.boolean().optional(),
      timeout_seconds: z.number().optional(),
      save_to: saveTo(),
    },
    maxSeconds: 320, run: (box, caller, args) => box.http(caller, args),
  },
  {
    name: "screen_capture", risk: "act", riskFor: (args) => (args.window ? "act" : "observe"), seesScreen: true, group: "toolbox", title: "Screenshot the desktop or a window",
    description: "A picture of the user's screen, or of one application window by (part of) its title. For desktop apps, installers, terminals: anything that is not a web page. Works only while the user is signed in and the screen is unlocked.",
    schema: {
      window: z.string().optional().describe("Part of the window's title. Omit for the whole screen."),
      caption: z.string().optional(),
      save_to: saveTo(),
      inline: z.boolean().optional(),
    },
    maxSeconds: 60, run: (box, caller, args) => box.screen(caller, args),
  },
  {
    name: "notify_user", group: "toolbox", title: "Tell the user something",
    description: "Send the user a notification on the computer and, when paired, the phone. For something they should know now and are not watching for: a long job finished, something needs their attention. Not for routine progress.",
    schema: { title: z.string().describe("A short headline."), message: z.string().optional().describe("One or two sentences.") },
    run: (box, caller, args) => box.notify(caller, args),
  },
  {
    name: "ask_user", risk: "observe", group: "toolbox", title: "Ask the user a question",
    description: "Put a question to the user, with buttons for the answers, and wait. It shows in the Switchyard app and as a notification. Use it when you cannot go on without a decision only the user can make. " +
      "If no answer comes within the wait you get the question's id back: carry on with other work, or call again with that id to keep waiting.",
    schema: {
      question: z.string().optional().describe("The question, short and answerable."),
      options: z.array(z.string()).optional().describe('Up to six answers as buttons, e.g. ["Yes, delete them","No, keep them"].'),
      detail: z.string().optional().describe("Background the user needs to decide."),
      free_text: z.boolean().optional().describe("Let the user type an answer of their own (default when there are no options)."),
      id: z.string().optional().describe("Keep waiting for a question asked earlier."),
      wait_seconds: z.number().optional().describe("How long to wait (default 50)."),
    },
    maxSeconds: 900, run: (box, caller, args) => box.ask(caller, args),
  },
  {
    name: "clipboard", risk: "outward", riskFor: (args) => (args.action === "write" ? "act" : "outward"), group: "toolbox", title: "Read or write the clipboard",
    description: "Read the text on the user's clipboard, or put text there for them to paste (a command, a link, a snippet).",
    schema: { action: z.enum(["read", "write"]), text: z.string().optional() },
    run: (box, _caller, args) => box.clip(args),
  },
  {
    name: "open_for_user", shellLike: true, asksFirst: true, group: "toolbox", title: "Open something for the user",
    facts: (_box, caller, args) => openFacts(caller, args),
    description: "Open a web address in the user's own browser, or a file in their editor (at a line), or a folder in the file manager, so they can look at it themselves. This is their screen, not your browser: to look at a page yourself use browser_open.",
    schema: {
      target: z.string().describe("An http(s) address, or a file or folder path."),
      line: z.number().int().optional().describe("For a file: the line to go to."),
      changes: z.boolean().optional().describe("For a file open in Switchyard's editor: show what changed in it since the last commit, side by side, instead of the file."),
      with: z.enum(["default", "editor", "browser", "folder"]).optional().describe("editor (default for files), default (the program for that file type), folder (show it in the file manager)."),
    },
    run: (box, caller, args) => box.openFor(caller, args),
  },
];

/** The browser tools that do not act in a page: they choose the browser, or hand a page to the user. */
const NOT_IN_PAGE = new Set(["browser_attach", "browser_detach", "browser_handoff"]);

/**
 * Tools that do more in a page than a person does there: run code in it, or read and set its cookies
 * and storage, which hold the user's sign-ins; and replaying a saved flow, which is any number of
 * actions. In the user's own browser an answer for one of them holds for that tool on that site
 * alone: "Allow on github.com" given for a click is not an answer for reading github.com's cookies.
 */
const DEEP_IN_PAGE = new Set(["browser_eval", "browser_storage", "browser_script"]);

/**
 * The address a call in the user's browser goes to, when it goes somewhere: the one it opens, not the
 * one the tab shows now. Undefined when it is not known before (going back or forward in history).
 */
export function browserTarget(tool: string, args: Record<string, unknown>, session: { tabs: { id: string; url: string }[]; active?: { id: string; url: string } }): { url?: string; known: boolean; tab?: { id: string; url: string } } {
  const str = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
  const tabOf = (id: unknown) => (typeof id === "string" ? session.tabs.find((one) => one.id === id) : session.active);
  if (tool === "browser_open" || tool === "browser_check") {
    if (args.action === "back" || args.action === "forward") return { known: false };
    if (str(args.url) && !args.action) return { url: str(args.url), known: true };
  }
  if (tool === "browser_tabs") {
    if (args.action === "new") return str(args.url) ? { url: str(args.url), known: true } : { known: false };
    if (args.action === "select" || args.action === "close") return { url: tabOf(args.id)?.url, known: Boolean(tabOf(args.id)), tab: tabOf(args.id) };
  }
  if (tool === "browser_storage" && args.kind === "cookies") {
    // A cookie for a domain reaches every site under it: not one site.
    if (str(args.domain)) return { known: false };
    if (str(args.url)) return { url: str(args.url), known: true };
  }
  const tab = tabOf(args.tab);
  return { url: tab?.url, known: Boolean(tab), tab };
}

/** A page's origin ("https://mail.example.com"), or the whole address when it has none (about:blank). */
export function originOf(url: string): string {
  try {
    const origin = new URL(url).origin;
    return origin && origin !== "null" ? origin : url;
  } catch {
    return url;
  }
}

/**
 * Acting in the user's own browser (after browser_attach) is acting as the user, signed in to their
 * accounts: each site is asked about, and an answer can hold for the site. In the agent's own
 * browser nothing changes. Reading a page the user shared is what attaching was for, and does not ask.
 */
function inUsersBrowser(tool: ToolDef) {
  return (box: Toolbox, caller: Caller, args: Record<string, unknown>): CallFacts | undefined => {
    const session = box.browser.current(caller.key);
    if (session?.mode !== "user" || riskOf(tool, args) === "observe") return undefined;
    const deep = DEEP_IN_PAGE.has(tool.name);
    const target = browserTarget(tool.name, args, session);
    const scope = target.known ? siteScope(target.url, deep ? undefined : "user-browser") : undefined;
    const what = tool.name === "browser_eval" ? " It runs code in the page as the user." : tool.name === "browser_storage" ? " It reaches the cookies and storage that keep the user signed in." : tool.name === "browser_script" ? " It replays a saved flow of actions." : "";
    // The tab it acts in, and the site that tab shows: the run keeps to both (Toolbox.tabMoved).
    const bind = target.tab ? { tab: { id: target.tab.id, origin: originOf(target.tab.url), active: tool.name !== "browser_tabs" && typeof args.tab !== "string" } } : undefined;
    return {
      asks: true, scope, target: `user-browser|${target.url ?? "unknown"}`, bind,
      about: `In the user's own browser, signed in as them${scope ? `, on ${scope.value}` : target.known ? "" : ", at an address not known before it is reached"}.${what}`,
    };
  };
}

/** Every tool: the browser and small tools above, then each area's (src/toolbox/areas.ts). */
export const TOOLS: ToolDef[] = [...BASE_TOOLS, ...AREAS.flatMap((area) => area.tools)].map((tool) => (tool.group === "browser" && !NOT_IN_PAGE.has(tool.name) && !tool.facts ? { ...tool, facts: inUsersBrowser(tool) } : tool));

export const toolByName = (name: string) => TOOLS.find((tool) => tool.name === name);
