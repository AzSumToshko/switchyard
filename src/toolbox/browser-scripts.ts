// browser_script: what an agent did in a tab, kept as a named script that can be run again, and
// written out as a Playwright test. Every action that worked is noted as it is done
// (BrowserService.remember), with its element named by role and text instead of by a ref, which
// means nothing on the next page. Scripts belong to a project: every agent working on it has them.
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { projectRoot } from "../roots";
import { readJson, writeJson } from "../store";
import { SCRIPTS_DIR, ToolError, projectPath, slug, type Caller, type ToolResult } from "./outputs";
import { oneLine, short, type BrowserService, type Session, type Tab } from "./browser";
import { formatSnapshot, parseTarget, resolveTarget, type Item, type PageData } from "./snapshot";
import { existsSync } from "../files";

/** An element, named so that it can be found on another day: what a tool takes as target and nth, and what it was. */
export interface StepTarget {
  target: string;
  nth?: number;
  /** Its role and name when it was used, for the Playwright test. */
  role?: string;
  name?: string;
}

export type Step =
  | { do: "open"; url?: string; action?: "back" | "forward" | "reload" }
  | (StepTarget & { do: "click"; button?: "left" | "right" | "middle"; double?: boolean; modifiers?: string[]; force?: boolean })
  | (StepTarget & { do: "type"; text: string; password?: boolean; append?: boolean; slowly?: boolean; submit?: boolean })
  | { do: "fill"; fields: (StepTarget & { value: string | boolean | string[]; password?: boolean })[]; submit?: boolean | StepTarget }
  | { do: "press"; keys: string[]; at?: StepTarget }
  | { do: "action"; action: "hover" | "select" | "check" | "uncheck" | "scroll" | "drag" | "upload" | "focus"; at?: StepTarget; to?: StepTarget; value?: string | string[]; by?: number }
  | { do: "wait"; text?: string; text_gone?: string; target?: string; target_gone?: string; url?: string; idle?: boolean; timeout_seconds?: number }
  | { do: "eval"; code: string; at?: StepTarget }
  | (StepTarget & { do: "secret"; label?: string; submit?: boolean });

interface Script {
  name: string;
  description?: string;
  steps: Step[];
  /** Parameters and what they are when not given. null: it has to be given. */
  params: Record<string, string | null>;
  title?: string;
  by: string;
  at: number;
}

/** Finds a path to an element that has no name, from the nearest id down. Runs in the page. */
const CSS_PATH = `((e) => { const parts = []; for (; e && e.nodeType === 1 && parts.length < 8; e = e.parentElement) { if (e.id && document.querySelectorAll("#" + CSS.escape(e.id)).length === 1) { parts.unshift("#" + CSS.escape(e.id)); break; } const same = e.parentElement ? [...e.parentElement.children].filter((c) => c.localName === e.localName) : []; parts.unshift(e.localName + (same.length > 1 ? ":nth-of-type(" + (same.indexOf(e) + 1) + ")" : "")); } return parts.join(" > "); })`;

/** Whether one call of a tool, made by a script for its caller, may go ahead (Toolbox.allows). */
export type StepCheck = (tool: string, args: Record<string, unknown>) => Promise<{ allow: true } | { allow: false; reason: string }>;

const hole = (name: string) => `{{${name}}}`;
const text = (value: unknown) => JSON.stringify(value);

export class Scripts {
  constructor(private browser: BrowserService) {}

  /** The name an element keeps: what the caller wrote when that says it, else its role and text, else a path to it. */
  async stable(session: Session, tab: Tab, given: string, item: Item | undefined, nth: number | undefined, page: PageData, want: "field" | "any" = "any"): Promise<StepTarget> {
    const about = item ? { role: item.role === "clickable" ? item.tag : item.role, name: item.name || undefined } : {};
    if (!item) return { target: given };
    if (!parseTarget(given).ref) return { target: given, nth, ...about };
    const kind = item.role === "clickable" ? item.tag ?? "clickable" : item.role;
    const candidates = [item.name ? `${item.role} "${item.name}"` : "", item.name && !/["\n]/.test(item.name) ? `text=${item.name}` : "", item.placeholder ? `placeholder=${item.placeholder}` : ""].filter(Boolean);
    for (const candidate of candidates) if (resolveTarget(page.items, parseTarget(candidate), { want }).item?.ref === item.ref) return { target: candidate, role: kind, name: about.name };
    for (const candidate of candidates.slice(0, 1)) {
      for (let n = 1; n <= 30; n++) if (resolveTarget(page.items, parseTarget(candidate), { want, nth: n }).item?.ref === item.ref) return { target: candidate, nth: n, role: kind, name: about.name };
    }
    const path = await session.proc.browser.cdp.send<any>("Runtime.evaluate", { expression: `${CSS_PATH}(__sy.el(${JSON.stringify(item.ref)}))`, contextId: await this.browser.world(session, tab), returnByValue: true }, tab.sessionId).catch(() => undefined);
    return path?.result?.value ? { target: `css=${path.result.value}` } : { target: given, ...about };
  }

  // ---- keeping them ----

  private folder(caller: Caller): string {
    const from = caller.roots.at(-1) ?? caller.cwd;
    if (!from) throw new ToolError("Scripts are kept per project, and Switchyard does not know which folder you work in.");
    const root = projectRoot(from);
    return join(SCRIPTS_DIR, `${slug(basename(root), 30)}-${createHash("sha256").update(root.replace(/\\/g, "/").toLowerCase()).digest("hex").slice(0, 8)}`);
  }

  private path(caller: Caller, name: string | undefined): string {
    if (!name?.trim()) throw new ToolError("Give the script's name.");
    return join(this.folder(caller), `${slug(name, 60)}.json`);
  }

  private load(caller: Caller, name: string | undefined): Script {
    const path = this.path(caller, name);
    const script = readJson<Script | null>(path, null, () => {});
    if (!script) throw new ToolError(`There is no script "${name}" for this project. ${this.names(caller).length ? `There are: ${this.names(caller).join(", ")}.` : "None is saved yet."}`);
    return script;
  }

  private names(caller: Caller): string[] {
    const folder = this.folder(caller);
    return existsSync(folder) ? readdirSync(folder).filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5)).sort() : [];
  }

  /**
   * `check` judges each step of a run as the call of its own tool it stands for (Toolbox.allows):
   * replaying a flow in the user's own browser is acting there step by step, each on its own site.
   */
  async tool(caller: Caller, args: { action: "save" | "run" | "list" | "export"; name?: string; description?: string; last?: number; params?: Record<string, string>; from_step?: number; save_to?: string; tab?: string }, check?: StepCheck): Promise<ToolResult> {
    switch (args.action) {
      case "list": {
        const names = this.names(caller);
        if (!names.length) return { text: "No script is saved for this project yet. Do a flow in your browser, then save it with action \"save\" and a name." };
        return { text: names.map((name) => {
          const script = this.load(caller, name);
          const params = Object.entries(script.params);
          return `${name}: ${script.steps.length} steps${params.length ? `, params ${params.map(([key, value]) => (value === null ? `${key} (needed)` : `${key}=${short(value, 30)}`)).join(", ")}` : ""}${script.description ? `. ${script.description}` : ""} (${new Date(script.at).toISOString().slice(0, 10)}, ${script.by})`;
        }).join("\n") };
      }
      case "save":
        return this.save(caller, args);
      case "run":
        if (!check) throw new ToolError("A script can only be run through its tool.");
        return this.run(caller, args, check);
      case "export":
        return this.export(caller, args);
    }
    throw new ToolError("Use action save, run, list or export.");
  }

  private save(caller: Caller, args: { name?: string; description?: string; last?: number; params?: Record<string, string>; tab?: string }): ToolResult {
    const path = this.path(caller, args.name);
    const session = this.browser.current(caller.key);
    if (!session) throw new ToolError("You have no browser open, so there is nothing to save.");
    const tab = this.browser.tab(session, args.tab);
    let steps = session.steps.filter((entry) => entry.tab === tab.id).map((entry) => entry.step);
    if (args.last) steps = steps.slice(-args.last);
    if (!steps.length) throw new ToolError(`Nothing was done in tab ${tab.id} yet that could be saved.`);
    const params: Script["params"] = {};
    // A password is never written into a file: it becomes a parameter that has to be given.
    let passwords = 0;
    const password = () => {
      const name = passwords++ ? `password${passwords}` : "password";
      params[name] = null;
      return hole(name);
    };
    steps = steps.map((step) => (step.do === "type" && step.password ? { ...step, text: password() } : step.do === "fill" ? { ...step, fields: step.fields.map((field) => (field.password ? { ...field, value: password() } : field)) } : step));
    for (const [name, value] of Object.entries(args.params ?? {})) {
      if (!/^\w{1,40}$/.test(name)) throw new ToolError(`"${name}" is not a parameter name. Use letters, digits and underscores.`);
      if (!value) throw new ToolError(`Give the value of ${name} as you typed it, so its place in the steps is found.`);
      const filled = walk(steps, (one) => one.split(value).join(hole(name)));
      if (text(filled) === text(steps)) throw new ToolError(`"${short(value, 60)}" (${name}) is in none of the steps.`);
      steps = filled;
      params[name] = value;
    }
    const script: Script = { name: slug(args.name!, 60), description: args.description ? oneLine(args.description, 200) : undefined, steps, params, title: tab.title || undefined, by: caller.client ?? caller.label, at: Date.now() };
    mkdirSync(this.folder(caller), { recursive: true });
    const replaced = existsSync(path);
    writeJson(path, script, { pretty: true, mode: 0o600 });
    return { text: [
      `${replaced ? "Replaced" : "Saved"} the script "${script.name}" (${steps.length} steps) for this project: ${path}`,
      ...steps.map((step, index) => `${index + 1}. ${describe(step)}`),
      Object.keys(params).length ? `Parameters: ${Object.entries(params).map(([name, value]) => (value === null ? `${name} (has to be given)` : `${name} (default "${short(value, 40)}")`)).join(", ")}.` : "Pass params, e.g. {\"email\": \"a@b.c\"}, when saving to make a value changeable.",
      steps[0]!.do === "open" ? "" : "It does not begin by opening a page, so it runs on whatever page is open then.",
      "Too much in it? Save again with last=<number of steps>.",
    ].filter(Boolean).join("\n") };
  }

  // ---- running them ----

  private async run(caller: Caller, args: { name?: string; params?: Record<string, string>; from_step?: number }, check: StepCheck): Promise<ToolResult> {
    const script = this.load(caller, args.name);
    const unknown = Object.keys(args.params ?? {}).filter((name) => !(name in script.params));
    if (unknown.length) throw new ToolError(`"${script.name}" has no parameter ${unknown.join(", ")}. It has: ${Object.keys(script.params).join(", ") || "none"}.`);
    const from = Math.max(1, args.from_step ?? 1);
    if (from > script.steps.length) throw new ToolError(`"${script.name}" has only ${script.steps.length} steps.`);
    const rest = script.steps.slice(from - 1);
    const values: Record<string, string> = {};
    for (const [name, value] of Object.entries(script.params)) {
      const given = args.params?.[name] ?? value;
      if (given === null) {
        if (text(rest).includes(hole(name))) throw new ToolError(`"${script.name}" needs the parameter ${name}: params: { "${name}": "…" }.`);
      } else values[name] = given;
    }
    const steps = walk(rest, (one) => one.replace(/\{\{(\w+)\}\}/g, (whole, name) => values[name] ?? whole));
    const lines: string[] = [];
    const started = Date.now();
    for (const [index, step] of steps.entries()) {
      const number = from + index;
      const said = `${number}. ${describe(script.steps[number - 1]!)}`;
      try {
        if (step.do === "secret") throw new ToolError(`this step types a stored secret${step.label ? ` (${step.label})` : ""} into ${step.target}, which a script cannot do by itself. Do it with secret_fill, then run the script again with from_step ${number + 1}`);
        for (const call of this.calls(caller, step)) {
          const verdict = await check(call.tool, call.args);
          if (!verdict.allow) throw new ToolError(verdict.reason);
          await call.run();
        }
        lines.push(said);
      } catch (err) {
        const page = await this.browser.snapshot(caller, { max_chars: 2500 }).then((result) => result.text, (reason) => (reason as Error).message);
        return { isError: true, text: [`"${script.name}" stopped at step ${number} of ${script.steps.length}: ${describe(script.steps[number - 1]!)}`, `Why: ${(err as Error).message}`, lines.length ? `Done before it:\n${lines.join("\n")}` : "Nothing was done before it.", `The page now:\n${page}`, `Fix what is in the way and go on with from_step ${number}, or do the flow again and save it under the same name.`].join("\n") };
      }
    }
    const page = await this.browser.snapshot(caller, { max_chars: 2500 }).then((result) => result.text, (reason) => (reason as Error).message);
    return { text: [`"${script.name}" ran: ${lines.length} steps in ${((Date.now() - started) / 1000).toFixed(1)}s.`, ...lines, `The page now:\n${page}`].join("\n") };
  }

  /**
   * The calls of tools a step is: each is judged as that tool's own call before it is made, with the
   * arguments the tool is given, so the site it acts on is the one judged.
   */
  private calls(caller: Caller, step: Step): { tool: string; args: Record<string, unknown>; run: () => Promise<ToolResult> }[] {
    const { browser } = this;
    // A page of a script may take longer to draw than one an agent has looked at: every element is waited for.
    const nameOf = (at: StepTarget | undefined) => (at ? { target: at.target, nth: at.nth } : {});
    const call = (tool: string, args: Record<string, unknown>, run: (caller: Caller, args: any) => Promise<ToolResult>) => ({ tool, args, run: () => run(caller, args) });
    switch (step.do) {
      case "open":
        return [call("browser_open", { url: step.url, action: step.action, snapshot: false }, (caller, args) => browser.open(caller, args))];
      case "click":
        return [call("browser_click", { target: step.target, nth: step.nth, button: step.button, double: step.double, modifiers: step.modifiers, force: step.force, timeout_seconds: 10 }, (caller, args) => browser.click(caller, args))];
      case "type":
        return [call("browser_type", { target: step.target, nth: step.nth, text: step.text, append: step.append, slowly: step.slowly, submit: step.submit }, (caller, args) => browser.type(caller, args))];
      case "fill": {
        const submit = typeof step.submit === "object" ? step.submit : undefined;
        return [
          call("browser_fill", { fields: step.fields.map((field) => ({ target: field.target, nth: field.nth, value: field.value })), submit: step.submit === true }, (caller, args) => browser.fill(caller, args)),
          ...(submit ? [call("browser_click", { target: submit.target, nth: submit.nth, timeout_seconds: 10 }, (caller, args) => browser.click(caller, args))] : []),
        ];
      }
      case "press":
        return [call("browser_press", { keys: step.keys, target: step.at?.target }, (caller, args) => browser.press(caller, args))];
      case "action":
        return [call("browser_action", { action: step.action, ...nameOf(step.at), to: step.to?.target, value: step.value, by: step.by }, (caller, args) => browser.action(caller, args))];
      case "wait":
        return [call("browser_wait", { text: step.text, text_gone: step.text_gone, target: step.target, target_gone: step.target_gone, url: step.url, idle: step.idle, timeout_seconds: step.timeout_seconds ?? 20 }, (caller, args) => browser.wait(caller, args))];
      case "eval":
        return [call("browser_eval", { code: step.code, target: step.at?.target, max_chars: 500 }, (caller, args) => browser.evaluate(caller, args))];
      case "secret":
        throw new ToolError("A script cannot type a secret by itself.");
    }
  }

  // ---- as a Playwright test ----

  private export(caller: Caller, args: { name?: string; save_to?: string }): ToolResult {
    const script = this.load(caller, args.name);
    const code = playwright(script);
    if (!args.save_to) return { text: `${code}\nGive save_to (e.g. "tests/${script.name}.spec.ts") to write it into your project.` };
    const path = projectPath(caller, /[\\/]$/.test(args.save_to) ? join(args.save_to, `${script.name}.spec.ts`) : args.save_to);
    if (existsSync(path) && statSync(path).isDirectory()) throw new ToolError(`${path} is a folder. Name the file, e.g. ${join(args.save_to, `${script.name}.spec.ts`)}.`);
    mkdirSync(join(path, ".."), { recursive: true });
    const replaced = existsSync(path);
    writeFileSync(path, code);
    return { text: `${replaced ? "Replaced" : "Wrote"} ${path}: a Playwright test of ${script.steps.length} steps. It was written from the recorded names and has not been run; run it with npx playwright test, and add what the page must show at the end.` };
  }
}

/** Every string of the steps that a person wrote or chose, changed by `change`. */
function walk(steps: Step[], change: (text: string) => string): Step[] {
  const fixed = new Set(["do", "action", "button", "role"]);
  const go = (value: any, key?: string): any => (typeof value === "string" ? (key && fixed.has(key) ? value : change(value)) : Array.isArray(value) ? value.map((one) => go(one)) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([name, one]) => [name, go(one, name)])) : value);
  return go(steps);
}

const named = (at: StepTarget | undefined) => (at ? `${at.target}${at.nth ? ` (number ${at.nth})` : ""}` : "the page");

/** A step in a few words, as it was recorded: a parameter shows as its name. */
export function describe(step: Step): string {
  switch (step.do) {
    case "open": return step.action ? `go ${step.action}` : `open ${step.url}`;
    case "click": return `${step.double ? "double-click" : step.button === "right" ? "right-click" : "click"} ${named(step)}`;
    case "type": return `type "${step.password && !step.text.startsWith("{{") ? "…" : short(step.text, 40)}" into ${named(step)}${step.submit ? " and press Enter" : ""}`;
    case "fill": return `fill ${step.fields.map((field) => `${named(field)} = ${field.password && !String(field.value).startsWith("{{") ? "…" : short(String(field.value), 30)}`).join(", ")}${step.submit === true ? " and press Enter" : step.submit ? ` and click ${named(step.submit)}` : ""}`;
    case "press": return `press ${step.keys.join(", ")}${step.at ? ` in ${named(step.at)}` : ""}`;
    case "action": return `${step.action} ${named(step.at)}${step.value !== undefined ? ` = ${short(String(step.value), 40)}` : ""}${step.to ? ` to ${named(step.to)}` : ""}`;
    case "wait": return `wait for ${[step.text && `"${step.text}"`, step.text_gone && `"${step.text_gone}" to go`, step.target, step.target_gone && `${step.target_gone} to go`, step.url && `the address ${step.url}`, step.idle && "a quiet network"].filter(Boolean).join(" and ")}`;
    case "eval": return `run ${short(oneLine(step.code), 60)}`;
    case "secret": return `type a stored secret${step.label ? ` (${step.label})` : ""} into ${named(step)}`;
  }
}

const ARIA = new Set(["link", "button", "textbox", "searchbox", "checkbox", "radio", "slider", "spinbutton", "combobox", "listbox", "switch", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "treeitem", "heading", "img", "dialog", "alert", "status"]);

export function playwright(script: Pick<Script, "name" | "steps" | "params" | "title" | "description">): string {
  const env = (name: string) => `process.env.${name.toUpperCase()}`;
  /** A text as code: a parameter in it becomes a variable. */
  const str = (value: string): string => {
    if (!/\{\{\w+\}\}/.test(value)) return JSON.stringify(value);
    const alone = /^\{\{(\w+)\}\}$/.exec(value);
    if (alone) return `params.${alone[1]}`;
    return `\`${value.replace(/[`\\]|\$\{/g, (c) => `\\${c}`).replace(/\{\{(\w+)\}\}/g, (_, name) => `\${params.${name}}`)}\``;
  };
  const locator = (at: StepTarget): string => {
    const target = parseTarget(at.target);
    if (target.xy) return "";
    const css = target.css !== undefined;
    let base: string;
    if (css) base = `page.locator(${str(target.css!)})`;
    else if (target.label !== undefined) base = `page.getByLabel(${str(target.label)})`;
    else if (target.placeholder !== undefined) base = `page.getByPlaceholder(${str(target.placeholder)})`;
    else if (target.testid !== undefined) base = `page.getByTestId(${str(target.testid)})`;
    else if (at.role && ARIA.has(at.role) && at.name) base = `page.getByRole(${str(at.role)}, { name: ${str(at.name)}, exact: true })`;
    else base = `page.getByText(${str(at.name ?? target.name ?? target.text ?? at.target)}, { exact: true })`;
    return at.nth ? `${base}.nth(${at.nth - 1})` : base;
  };
  const key = (combo: string) => str(combo);
  const put = (at: StepTarget, value: string | boolean | string[]): string => {
    const on = locator(at);
    if (at.role === "combobox" && typeof value === "string") return `await ${on}.selectOption({ label: ${str(value)} });`;
    if (["checkbox", "radio", "switch"].includes(at.role ?? "") || typeof value === "boolean") return `await ${on}.setChecked(${value === true || /^(true|on|yes|checked|1)$/i.test(String(value))});`;
    if (at.role === "file") return `await ${on}.setInputFiles(${Array.isArray(value) ? `[${value.map(str).join(", ")}]` : str(String(value))});`;
    if (Array.isArray(value)) return `await ${on}.selectOption([${value.map((one) => `{ label: ${str(one)} }`).join(", ")}]);`;
    return `await ${on}.fill(${str(value)});`;
  };
  const click = (at: StepTarget, how: { button?: string; double?: boolean; modifiers?: string[]; force?: boolean } = {}): string => {
    const xy = parseTarget(at.target).xy;
    if (xy) return `await page.mouse.click(${xy[0]}, ${xy[1]}); // a point on the page: fragile, name the element instead`;
    const options = [how.button && how.button !== "left" ? `button: ${JSON.stringify(how.button)}` : "", how.modifiers?.length ? `modifiers: ${JSON.stringify(how.modifiers)}` : "", how.force ? "force: true" : ""].filter(Boolean).join(", ");
    return `await ${locator(at)}.${how.double ? "dblclick" : "click"}(${options ? `{ ${options} }` : ""});`;
  };
  const code = (step: Step): string[] => {
    switch (step.do) {
      case "open": return [step.action ? `await page.${step.action === "back" ? "goBack" : step.action === "forward" ? "goForward" : "reload"}();` : `await page.goto(${str(/^\w+:/.test(step.url ?? "") && !/^localhost:/i.test(step.url!) ? step.url! : `http://${step.url}`)});`];
      case "click": return [click(step, step)];
      case "type": return [step.append ? `await ${locator(step)}.press("End");\n  await ${locator(step)}.pressSequentially(${str(step.text)});` : step.slowly ? `await ${locator(step)}.fill("");\n  await ${locator(step)}.pressSequentially(${str(step.text)});` : put(step, step.text), ...(step.submit ? [`await ${locator(step)}.press("Enter");`] : [])];
      case "fill": return [...step.fields.map((field) => put(field, field.value)), ...(step.submit === true ? ["await page.keyboard.press(\"Enter\");"] : step.submit ? [click(step.submit)] : [])];
      case "press": return [...(step.at ? [click(step.at)] : []), ...step.keys.map((combo) => `await page.keyboard.press(${key(combo)});`)];
      case "action": {
        const at = step.at;
        switch (step.action) {
          case "hover": case "focus": return [`await ${locator(at!)}.${step.action}();`];
          case "check": case "uncheck": return [put(at!, step.action === "check")];
          case "select": return [`await ${locator(at!)}.selectOption(${Array.isArray(step.value) ? `[${step.value.map((one) => `{ label: ${str(one)} }`).join(", ")}]` : `{ label: ${str(String(step.value))} }`});`];
          case "upload": return [`await ${locator(at!)}.setInputFiles(${Array.isArray(step.value) ? `[${step.value.map(str).join(", ")}]` : str(String(step.value))});`];
          case "drag": return [`await ${locator(at!)}.dragTo(${locator(step.to!)});`];
          case "scroll": return /^(top|bottom|up|down)$/i.test(at?.target ?? "down") ? [`await page.mouse.wheel(0, ${/^(top|up)$/i.test(at?.target ?? "") ? -(step.by ?? 5000) : step.by ?? 700});`] : [`await ${locator(at!)}.scrollIntoViewIfNeeded();`];
        }
        return [];
      }
      case "wait": return [
        ...(step.text ? [`await expect(page.getByText(${str(step.text)}).first()).toBeVisible();`] : []), ...(step.text_gone ? [`await expect(page.getByText(${str(step.text_gone)}).first()).toBeHidden();`] : []),
        ...(step.target ? [`await expect(${locator({ target: step.target })}).toBeVisible();`] : []), ...(step.target_gone ? [`await expect(${locator({ target: step.target_gone })}).toBeHidden();`] : []),
        ...(step.url ? [`await page.waitForURL((url) => url.href.includes(${str(step.url)}));`] : []), ...(step.idle ? ["await page.waitForLoadState(\"networkidle\");"] : []),
      ];
      case "eval": return [`await page.evaluate(${JSON.stringify(step.code)});`];
      case "secret": return [`await ${locator(step)}.fill(${env(step.label?.replace(/\W+/g, "_") || "secret")}!); // a stored secret: give it to the test in its environment`, ...(step.submit ? [`await ${locator(step)}.press("Enter");`] : [])];
    }
  };
  const params = Object.entries(script.params);
  return [
    `// Written by Switchyard from the recorded browser script "${script.name}".`,
    "import { expect, test } from \"@playwright/test\";", "",
    ...(params.length ? ["const params = {", ...params.map(([name, value]) => `  ${name}: ${env(name)}${value === null ? "!" : ` ?? ${JSON.stringify(value)}`},`), "};", ""] : []),
    `test(${JSON.stringify(script.description || script.name)}, async ({ page }) => {`,
    ...script.steps.flatMap(code).map((one) => `  ${one}`),
    ...(script.title ? [`  await expect(page).toHaveTitle(${JSON.stringify(script.title)});`] : []),
    "});", "",
  ].join("\n");
}
