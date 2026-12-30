// The broker between agents and the user's secrets. An agent names a secret and says what it is for;
// the broker checks the user's rules for it, asks the user when the rules say so, writes the use
// down, and hands the value to the code that needs it (a field, a request, a program's
// environment). The value is never part of an answer.
//
// Names, rules and counts are in ~/.switchyard/secrets.json, uses in secrets-log.jsonl, values only
// in Windows Credential Manager (credman.ts).
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { HOME } from "../../config";
import { inside } from "../../shots";
import { readJson, writeJson, writeText } from "../../store";
import { questionWhole } from "../misc";
import { ToolError, type Caller } from "../outputs";
import type { Toolbox } from "../service";
import { windowsVault, type Credential, type Vault } from "./credman";
import { MIN_VALUE, Redactor } from "./redact";
import { existsSync } from "../../files";

export const KINDS = ["password", "api_key", "token", "login", "text"] as const;
export type SecretKind = (typeof KINDS)[number];

/** What is known about a secret besides its value. */
export interface SecretMeta {
  name: string;
  description: string;
  kind: SecretKind;
  /** Agents that may use it ("claude", "codex"...); empty: any. */
  agents: string[];
  /** Project folders it may be used in; empty: any. */
  projects: string[];
  /** Sites and hosts it may be sent to; empty: no site for filling in pages, and the user is asked before every other use. */
  hosts: string[];
  /** The user is asked before each use. */
  ask: boolean;
  /** A credential of another program it stands for. Read, never written or deleted. */
  target?: string;
  /** A login has a user name beside the password. The name itself is not told. */
  hasUsername?: boolean;
  createdAt: number;
  updatedAt: number;
  lastUsedAt?: number;
  uses: number;
}

/** One use, or one refused, as secrets-log.jsonl keeps it. Never the value. */
export interface SecretUse {
  at: number;
  secret: string;
  outcome: "used" | "refused";
  /** How: filled into a page, sent in a request, given to a program. */
  way: SecretWay;
  /** Where it went: an origin, a host, "a program". */
  where: string;
  purpose: string;
  caller: string;
  label: string;
  agent?: string;
  taskId?: string;
  project?: string;
  reason?: string;
}

export type SecretWay = "page" | "http" | "env" | "typed";

/**
 * Where a secret is typed: the window, by its program file (its whole path) and title, or the site a
 * browser shows. `cls` is the window's class, which says what drew it (a browser's, whatever the
 * program file is called).
 */
export interface TypedInto { program: string; title: string; site?: string; cls?: string }

/**
 * Web browsers: the title of one of their windows is the page's to choose, so it does not say which
 * site a secret would be typed into, and no answer for typing into one holds for more than one use.
 * Known by the program's name (with or without its path and .exe), or by the class of window the
 * engines draw (Chromium's, which Yandex's browser.exe and every Electron program use, Gecko's, which
 * Pale Moon uses, Internet Explorer's, and Qt's, which the Qt WebEngine browsers use: qutebrowser,
 * Falkon, Otter). Every Qt program is asked about once each time too: its window's class cannot
 * tell a browser from a password manager.
 */
const BROWSERS = /(?:^|[\\/])(?:msedge|msedgewebview2|chrome|chromium|firefox|brave|opera|vivaldi|iexplore|arc|waterfox|librewolf|thorium|floorp|zen|browser|palemoon|basilisk|seamonkey|maxthon|slimjet|iron|yandex|qutebrowser|falkon|otter|otter-browser|konqueror|ladybird|midori|k-meleon|kmeleon|min|epic|centbrowser|ucbrowser|sleipnir)(?:\.exe)?$/i;
const BROWSER_CLASSES = /^(?:Chrome_WidgetWin_\d{1,3}|MozillaWindowClass|MozillaDialogClass|IEFrame|Qt\d{0,8}QWindowIcon)$/;

/**
 * Whether a window may be a web browser's. One whose class or program file could not be read is
 * taken for one: what it shows cannot be told, so an answer for it holds for one use too.
 */
export function browserWindow(into: TypedInto): boolean {
  if (BROWSERS.test(into.program.trim()) || BROWSER_CLASSES.test(into.cls ?? "")) return true;
  return !into.cls || !/^(?:[A-Za-z]:[\\/]|[\\/]{2})/.test(into.program);
}

/** An agent asked the user to add a secret. */
export interface SecretRequest {
  id: string;
  name: string;
  description: string;
  kind: SecretKind;
  why: string;
  /** Where the agent says it will use it: a suggestion the user sees and may change. */
  hosts: string[];
  from: string;
  owner: string;
  taskId?: string;
  at: number;
  state: "open" | "added" | "declined";
  /** The name the user gave it, when it is not the one asked for. */
  addedAs?: string;
}

/** What the other parts of the toolbox use: `box.service<SecretsService>("secrets", ...)`. */
export interface SecretsService {
  /** The value, for a program's environment or a field, after the user's rules allowed it. "name:username" gives a login's user name. */
  resolveForEnv(caller: Caller, name: string, purpose: string, into?: TypedInto): Promise<string>;
  /** Hides every value in use, also ones used after this was called. */
  redactor(): (text: string) => string;
  knownValues(): { name: string; value: string }[];
}

const ALLOW_ONCE = "Allow once";
const ALLOW_TASK = "Allow for this task";
const ALLOW_SESSION = "Allow for this session";
/** A secret's name as a call gives it ("shop-db:username" is shop-db), to compare. */
const bare = (name: string) => name.trim().replace(/:(?:username|password|value)$/i, "").toLowerCase();
const DENY = "Deny";
/** After a "Deny" the same use is refused without asking again for this long. */
const DENIED_MS = 10 * 60_000;
const REQUEST_MS = 86_400_000;
/** Values used this recently are hidden from the start: files and pages of the last days may still hold them. */
const RECENT_MS = 7 * 86_400_000;
const MAX_LOG = 2_000_000;

const list = (value: unknown): string[] => [...new Set((Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : []).map((entry) => String(entry).trim()).filter(Boolean))].slice(0, 50);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const text = (value: unknown, max: number) => String(value ?? "").trim().slice(0, max);
/** How much of what an agent says a secret is for is shown and kept. */
const MAX_PURPOSE = 300;
/** Text cut to `max` characters, with an ellipsis when something was left out. */
const cut = (value: unknown, max: number) => {
  const whole = String(value ?? "").trim();
  return whole.length > max ? `${whole.slice(0, max - 1).trimEnd()}…` : whole;
};

/** Text on one line: every run of spaces, tabs and line breaks (Unicode's too) made one space. */
const oneLine = (value: string) => value.replace(/[\s\u0085\u2028\u2029]+/g, " ").trim();

/** A name is also part of a Credential Manager target and of a mark in answers, so it stays simple. */
export function checkName(value: unknown): string {
  const name = text(value, 100);
  if (!/^[\w][\w.-]{0,63}$/.test(name)) throw new ToolError(`"${name}" cannot be a secret's name: use letters, digits, dots, dashes and underscores, at most 64.`);
  return name;
}

/** Where values go in Credential Manager. A Switchyard with another home folder keeps its own apart. */
export function targetPrefix(home = HOME): string {
  if (process.env.SWITCHYARD_SECRETS_PREFIX) return process.env.SWITCHYARD_SECRETS_PREFIX;
  const usual = resolve(join(homedir(), ".switchyard"));
  return same(resolve(home), usual) ? "switchyard:" : `switchyard:${createHash("sha256").update(resolve(home).toLowerCase()).digest("hex").slice(0, 8)}:`;
}

/** This computer and the user's own network, where http without encryption is usual. */
function isNear(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1") return true;
  if (/^(127|10)\.\d+\.\d+\.\d+$|^192\.168\.\d+\.\d+$|^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$|^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+$/.test(host)) return true;
  return !host.includes(".") && !host.includes(":") ? true : /\.(local|lan|home|internal|home\.arpa)$/.test(host);
}

/** One entry of a secret's list of hosts, as the user wrote it, brought into one form. */
export function cleanHost(entry: string): string {
  const match = entry.trim().toLowerCase().match(/^(?:(https?):\/\/)?(\*\.)?(\[[0-9a-f:.]+\]|[^\s/:*?#@]+)(?::(\d{1,5}))?(?:[/?#].*)?$/);
  if (!match) throw new ToolError(`"${entry}" is not a site or host. Write example.com, *.example.com, localhost:3000 or http://example.com.`);
  const [, scheme, any, host, port] = match;
  // As the browser and fetch write it: names in other alphabets in their ASCII form.
  const ascii = URL.canParse(`http://${host}`) ? new URL(`http://${host}`).hostname : host;
  return `${scheme ? `${scheme}://` : ""}${any ?? ""}${ascii}${port ? `:${port}` : ""}`;
}

/**
 * Whether a list of hosts allows an address. "example.com" is that host alone, "*.example.com" its
 * subdomains; a port or a scheme counts when it is written. Without a scheme, a host elsewhere has
 * to be reached over https: a value sent over plain http can be read on the way.
 */
export function hostAllowed(hosts: string[], url: URL): boolean {
  const scheme = url.protocol.replace(":", "");
  if (scheme !== "http" && scheme !== "https") return false;
  const host = url.hostname.toLowerCase();
  const port = url.port || (scheme === "https" ? "443" : "80");
  return hosts.some((entry) => {
    const match = entry.match(/^(?:(https?):\/\/)?(\*\.)?(\[[^\]]+\]|[^:]+)(?::(\d+))?$/);
    if (!match) return false;
    const [, wantScheme, any, want, wantPort] = match;
    if (wantScheme ? wantScheme !== scheme : scheme === "http" && !isNear(host)) return false;
    if (wantPort && wantPort !== port) return false;
    return any ? host.endsWith(`.${want}`) : host === want;
  });
}

/** A window a secret is typed into, in words: the site a browser shows, else the program and the title. */
const typedWhere = (into: TypedInto) => (into.site ? `${into.site} in ${into.program}` : `the window "${text(into.title, 120)}" of ${into.program}`);

export class SecretsBroker implements SecretsService {
  private metas: SecretMeta[];
  private redact = new Redactor();
  /** What the user allowed for the rest of a task: caller, secret, way and place. */
  private grants = new Set<string>();
  private denied = new Map<string, number>();
  /** Allowed once for one half of a login: the other half, for the same page, is not asked about again. */
  private halves = new Map<string, { part: string; until: number }>();
  /** The question that is open for a use, so a second call waits for the same one. */
  private asking = new Map<string, string>();
  private requests: SecretRequest[] = [];
  private waiters = new Map<string, Set<() => void>>();
  private seq = 0;
  private readonly path: string;
  private readonly logPath: string;
  /** How long a call waits for the user's OK. */
  private readonly askMs: number;
  readonly prefix: string;

  constructor(private box: Pick<Toolbox, "asks" | "hooks" | "frozen">, private vault: Vault = windowsVault, options: { home?: string; prefix?: string; askMs?: number } = {}) {
    const home = options.home ?? HOME;
    this.path = join(home, "secrets.json");
    this.logPath = join(home, "secrets-log.jsonl");
    this.prefix = options.prefix ?? targetPrefix(home);
    this.askMs = options.askMs ?? 45_000;
    const stored = readJson<{ secrets?: SecretMeta[] }>(this.path, {});
    this.metas = Array.isArray(stored.secrets) ? stored.secrets : [];
    for (const meta of this.metas) {
      if (!meta.lastUsedAt || Date.now() - meta.lastUsedAt > RECENT_MS) continue;
      try {
        const found = this.vault.read(this.targetOf(meta));
        if (found) this.redact.add(meta.name, found.value);
      } catch (err) {
        box.hooks.log(`secret ${meta.name}: ${(err as Error).message}`);
      }
    }
  }

  private targetOf = (meta: Pick<SecretMeta, "name" | "target">) => meta.target ?? `${this.prefix}${meta.name}`;
  private save = () => writeJson(this.path, { secrets: this.metas }, { pretty: true, mode: 0o600 });
  private get(name: string): SecretMeta | undefined {
    return this.metas.find((meta) => same(meta.name, name));
  }

  redactor(): (text: string) => string {
    return this.redact.clean;
  }

  /** The values hidden by redactor(), each with its name: for the commit scan's worker (shareKnown). */
  knownValues(): { name: string; value: string }[] {
    return this.redact.entries();
  }

  // ---- what an agent may use ----

  /** Why a caller may not use a secret, whatever for; undefined when it may. */
  private refusal(caller: Caller, meta: SecretMeta): string | undefined {
    if (meta.agents.length) {
      const client = (caller.client ?? "").toLowerCase();
      // A task's agent is known by its id. A session outside says its program's name: "claude-code", "codex-mcp-client".
      const matches = meta.agents.some((agent) => client === agent.toLowerCase() || (!caller.taskId && client.startsWith(`${agent.toLowerCase()}-`)));
      if (!matches) return `The user allows "${meta.name}" only for ${meta.agents.join(", ")}.`;
    }
    if (meta.projects.length) {
      const folders = [...caller.roots, ...(caller.cwd ? [caller.cwd] : [])];
      if (!folders.some((folder) => meta.projects.some((project) => inside(folder, project)))) return `The user allows "${meta.name}" only in other projects.`;
    }
    return undefined;
  }

  /** The secrets a caller may use, and how many more there are. */
  listFor(caller: Caller): { secrets: SecretMeta[]; others: number } {
    const secrets = this.metas.filter((meta) => !this.refusal(caller, meta));
    return { secrets, others: this.metas.length - secrets.length };
  }

  /** The user's rules for one use of a secret; throws with what the agent should know when they do not allow it. */
  async authorize(caller: Caller, name: string, use: { way: SecretWay; purpose: string; url?: URL; part?: "username" | "password"; into?: TypedInto }): Promise<SecretMeta> {
    const meta = this.get(name);
    if (!meta) throw new ToolError(`There is no secret "${name}". secret_list shows the ones you may use; secret_request asks the user to add one.`);
    const where = use.url ? (use.way === "page" ? use.url.origin : use.url.host) : use.into ? typedWhere(use.into) : "a program";
    const refuse = (reason: string): never => {
      this.write(caller, meta, { ...use, where }, "refused", reason);
      throw new ToolError(reason);
    };
    const no = this.refusal(caller, meta);
    if (no) refuse(no);
    if (use.url) {
      if (use.way === "page" && !meta.hosts.length) refuse(`"${meta.name}" has no allowed sites, so it is not filled into pages. Ask the user to add ${use.url.origin} to its sites in Switchyard.`);
      if (meta.hosts.length && !hostAllowed(meta.hosts, use.url)) refuse(`"${meta.name}" may not be used on ${use.url.origin}. It is for ${meta.hosts.join(", ")}.${use.url.protocol === "http:" ? " Without encryption (http) it is only sent to this computer and the local network, unless the user wrote http:// in its sites." : ""}`);
    }
    // A program (or a window typed into) can send what it is given anywhere, and a secret with no
    // hosts may go to any address: neither is kept anywhere by a list, so the user decides each time.
    const unbound = use.way === "env" || use.way === "typed" || !meta.hosts.length;
    const once = use.way === "typed" && Boolean(use.into && !use.into.site && browserWindow(use.into));
    if (meta.ask || unbound) await this.approval(caller, meta, { ...use, where, once }, refuse);
    if (this.box.frozen) refuse("The user stopped all agents while this was waiting. Nothing was used.");
    // The user may have changed or deleted it while the question was open.
    if (this.get(name) !== meta) throw new ToolError(`"${name}" was changed meanwhile. Call again.`);
    return meta;
  }

  /** `once`: only "Allow once" is offered, and no answer is kept for later uses. */
  private async approval(caller: Caller, meta: SecretMeta, use: { way: SecretWay; purpose: string; where: string; part?: "username" | "password"; once?: boolean }, refuse: (reason: string) => never): Promise<void> {
    const key = `${caller.key}|${meta.name.toLowerCase()}|${use.way}|${use.where}`;
    if (this.grants.has(key)) return;
    // The user was just asked about this very call, which named the secret (src/policygate.ts), and
    // allowed it: that answer is this one too. Asking again would put the same question twice.
    if (caller.approved) return;
    // A standing answer the tool's question got, which named this secret, holds for it in the calls it
    // covers; not for a secret with no sites, whose every use is its own question, and not for typing
    // one, whose answer holds for one window (the key above) and a standing answer is for any.
    if (meta.hosts.length && use.way !== "typed" && caller.approvedSecrets?.some((one) => bare(one) === meta.name.toLowerCase())) return;
    const half = this.halves.get(key);
    if (half) this.halves.delete(key);
    if (half && half.part === use.part && Date.now() < half.until) return;
    const said = `The user did not allow "${meta.name}" for ${use.where}. Do not try again another way; go on without it or tell the user what is missing.`;
    if (Date.now() - (this.denied.get(key) ?? 0) < DENIED_MS) refuse(said);
    let ask = this.box.asks.get(this.asking.get(key) ?? "");
    // A question nobody answered for a day is no longer shown, so it is asked anew.
    if (!ask || (ask.answer === undefined && Date.now() - ask.at > 80_000_000)) {
      // Hidden before it is cut, so no piece of a secret is left too short to be known for one; on
      // one line, so it cannot add a line that reads like Switchyard's own warning.
      const purpose = cut(oneLine(this.redact.clean(String(use.purpose ?? "").slice(0, 20_000))), MAX_PURPOSE);
      const verb = use.way === "page" ? `fill it in on ${use.where}` : use.way === "http" ? `send it to ${use.where}` : use.way === "typed" ? `type it into ${use.where}` : "give it to a program";
      // What is asked first, and who asks last: a long name cannot push the secret or where it goes
      // out of sight, nor past where a question stops counting as whole.
      const question = `Use the secret "${meta.name}" to ${verb}? (${caller.label})`;
      const whole = questionWhole(question);
      ask = this.box.asks.create(caller, {
        question,
        // The warnings first, and what the agent says it is for after them, cut short: a long
        // purpose would otherwise push them past where the detail is cut (src/toolbox/misc.ts).
        detail: [!meta.hosts.length ? "It has no sites set, so nothing keeps it to one place." : use.way === "env" || use.way === "typed" ? `It is limited to ${meta.hosts.join(", ")}, which Switchyard cannot check once a program has it.` : "", use.once ? "A web page sets its window's title, so check which site the browser shows." : "", "The agent does not see the value.", purpose && `For: ${purpose}`].filter(Boolean).join("\n"),
        // A secret with no sites could go anywhere next time, and a browser's window could show any
        // site next time, so each such use is its own question.
        // A question too long to count as whole is answered for this one use only.
        options: meta.hosts.length && !use.once && whole ? [ALLOW_ONCE, caller.taskId ? ALLOW_TASK : ALLOW_SESSION, DENY] : [ALLOW_ONCE, DENY], free_text: false,
        // A request to act, like a tool's: a phone may allow it once when it is shown whole, never for
        // longer (src/phone-marks.ts), and the voice assistant takes it as an approval, not a question.
        kind: "permission",
      });
      this.asking.set(key, ask.id);
    }
    const answered = await this.box.asks.wait(ask.id, this.askMs);
    if (answered?.answer === undefined) throw new ToolError(`The user has not yet said whether you may use "${meta.name}" for ${use.where}. The question stays open in the Switchyard app: go on with something else and make the same call again later.`);
    // One answer is for one use: of two calls that waited for it, the second asks again.
    if (this.asking.get(key) !== ask.id) {
      if (this.get(meta.name) !== meta) throw new ToolError(`"${meta.name}" was changed meanwhile. Call again.`);
      return this.approval(caller, meta, use, refuse);
    }
    this.asking.delete(key);
    if ((answered.answer === ALLOW_TASK || answered.answer === ALLOW_SESSION) && !use.once) this.grants.add(key);
    else if (answered.answer === ALLOW_ONCE) {
      if (use.part && meta.hasUsername) this.halves.set(key, { part: use.part === "username" ? "password" : "username", until: Date.now() + 5 * 60_000 });
    } else {
      this.denied.set(key, Date.now());
      refuse(said);
    }
  }

  /** Reads the value of a secret whose use was allowed, hides it from here on, and writes the use down. */
  take(caller: Caller, meta: SecretMeta, use: { way: SecretWay; purpose: string; where: string }): Credential {
    const found = this.vault.read(this.targetOf(meta));
    if (!found?.value) throw new ToolError(`The value of "${meta.name}" is no longer in Windows Credential Manager. Ask the user to enter it again in Switchyard.`);
    if (found.value.length < MIN_VALUE) throw new ToolError(`"${meta.name}" is shorter than ${MIN_VALUE} characters, too short to keep out of answers, so it is not used.`);
    this.redact.add(meta.name, found.value);
    meta.lastUsedAt = Date.now();
    meta.uses++;
    this.save();
    this.write(caller, meta, use, "used");
    return found;
  }

  /**
   * The value for a program's environment, or (`into`) to type into a window. An answer for one is
   * not an answer for the other, and one for typing holds for that window only: its program and
   * title, or the site a browser shows.
   */
  async resolveForEnv(caller: Caller, name: string, purpose = "", into?: TypedInto): Promise<string> {
    const [, wanted = "", part] = String(name ?? "").trim().match(/^([^:]*)(?::(username|password|value))?$/) ?? [];
    const use = into ? { way: "typed" as const, purpose: purpose || "typing it into a window", into } : { way: "env" as const, purpose: purpose || "a program's environment" };
    const meta = await this.authorize(caller, wanted || String(name), use);
    if (part === "username" && !meta.hasUsername) throw new ToolError(`"${meta.name}" has no user name.`);
    const found = this.take(caller, meta, { ...use, where: into ? typedWhere(into) : "a program" });
    return part === "username" ? found.username ?? "" : found.value;
  }

  // ---- the log ----

  private write(caller: Caller, meta: SecretMeta, use: { way: SecretWay; purpose: string; where: string }, outcome: SecretUse["outcome"], reason?: string): void {
    const entry: SecretUse = {
      at: Date.now(), secret: meta.name, outcome, way: use.way, where: use.where, purpose: oneLine(this.redact.clean(text(use.purpose, MAX_PURPOSE))),
      caller: caller.key, label: caller.label, agent: caller.client, taskId: caller.taskId, project: caller.cwd ?? caller.roots[0], reason,
    };
    try {
      if (existsSync(this.logPath) && statSync(this.logPath).size > MAX_LOG) {
        const lines = readFileSync(this.logPath, "utf8").split("\n");
        writeText(this.logPath, lines.slice(Math.floor(lines.length / 2)).join("\n"), 0o600);
      }
      appendFileSync(this.logPath, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    } catch (err) {
      this.box.hooks.log(`secrets log: ${(err as Error).message}`);
    }
  }

  /** The latest uses first. */
  log(options: { name?: string; limit?: number } = {}): SecretUse[] {
    if (!existsSync(this.logPath)) return [];
    const uses: SecretUse[] = [];
    for (const line of readFileSync(this.logPath, "utf8").split("\n").reverse()) {
      if (!line) continue;
      try {
        const use = JSON.parse(line) as SecretUse;
        if (!options.name || same(use.secret, options.name)) uses.push(use);
      } catch {
        // half a line, from a power cut
      }
      if (uses.length >= Math.min(options.limit || 200, 2000)) break;
    }
    return uses;
  }

  // ---- the user's side: the app only ----

  /** Everything but the values. `stored` is false when Windows no longer has the value. */
  all(): (SecretMeta & { stored: boolean })[] {
    const have = new Set((process.platform === "win32" || this.vault !== windowsVault ? this.vault.targets(this.prefix) : []).map((target) => target.toLowerCase()));
    return this.metas.map((meta) => ({ ...meta, stored: meta.target ? Boolean(this.vault.read(meta.target)) : have.has(this.targetOf(meta).toLowerCase()) }));
  }

  private rules(body: any, base?: SecretMeta): Pick<SecretMeta, "description" | "agents" | "projects" | "hosts" | "ask"> {
    return {
      description: body.description === undefined ? base?.description ?? "" : text(body.description, 500),
      agents: body.agents === undefined ? base?.agents ?? [] : list(body.agents),
      projects: body.projects === undefined ? base?.projects ?? [] : list(body.projects),
      hosts: body.hosts === undefined ? base?.hosts ?? [] : [...new Set(list(body.hosts).map(cleanHost))],
      // A new secret asks before each use until the user says otherwise.
      ask: body.ask === undefined ? base?.ask ?? true : body.ask === true,
    };
  }

  /** Adds a secret, or gives an existing one a new value. With `target` it stands for a credential of another program. */
  set(body: any): SecretMeta {
    const name = checkName(body.name);
    const base = this.get(name);
    const kind = (body.kind ?? base?.kind ?? "text") as SecretKind;
    if (!KINDS.includes(kind)) throw new ToolError(`A secret's kind is one of ${KINDS.join(", ")}.`);
    const rules = this.rules(body, base);
    const target = text(body.target, 1000) || undefined;
    let username: string | undefined;
    if (target) {
      if (body.value !== undefined) throw new ToolError("Give a value or the name of an existing credential, not both.");
      const found = this.vault.read(target);
      if (!found?.value) throw new ToolError(`Windows Credential Manager has no generic credential called "${target}".`);
      username = found.username;
    } else {
      // A value copied from a page or a file often brings its line break along.
      const value = String(body.value ?? "").replace(/[\r\n]+$/, "");
      if (value.length < MIN_VALUE) throw new ToolError(value ? `The value is too short: at least ${MIN_VALUE} characters, so it can be kept out of answers.` : "Enter the value.");
      if (/\0/.test(value)) throw new ToolError("The value holds a character that cannot be stored.");
      username = text(body.username, 500) || undefined;
      if (kind === "login" && !username) throw new ToolError("A login needs the user name too.");
      this.vault.write(`${this.prefix}${name}`, { value, username });
      // An old value may still be in an agent's files and pages, and stays hidden; the new one is from its first use.
    }
    if (target && base && !base.target) this.vault.remove(this.targetOf(base));
    const meta: SecretMeta = { name: base?.name ?? name, kind, ...rules, target, hasUsername: Boolean(username) || undefined, createdAt: base?.createdAt ?? Date.now(), updatedAt: Date.now(), lastUsedAt: base?.lastUsedAt, uses: base?.uses ?? 0 };
    this.metas = [...this.metas.filter((entry) => entry !== base), meta];
    this.forget(meta.name);
    this.save();
    return meta;
  }

  /** Changes the description and the rules, not the value. */
  update(body: any): SecretMeta {
    const base = this.get(text(body.name, 100));
    if (!base) throw new ToolError(`There is no secret "${text(body.name, 100)}".`);
    if (body.value !== undefined || body.username !== undefined) throw new ToolError("A new value is given with set.");
    const meta: SecretMeta = { ...base, ...this.rules(body, base), updatedAt: Date.now() };
    this.metas = this.metas.map((entry) => (entry === base ? meta : entry));
    this.forget(meta.name);
    this.save();
    return meta;
  }

  /** Removes it here and from Credential Manager; the credential of another program stays where it is. */
  remove(name: unknown): boolean {
    const meta = this.get(text(name, 100));
    if (!meta) return false;
    if (!meta.target) this.vault.remove(this.targetOf(meta));
    this.metas = this.metas.filter((entry) => entry !== meta);
    this.forget(meta.name);
    this.save();
    return true;
  }

  /** What the user allowed under a secret's old rules is asked again under the new ones. */
  private forget(name: string): void {
    const about = `|${name.toLowerCase()}|`;
    for (const key of [...this.grants]) if (key.includes(about)) this.grants.delete(key);
    for (const map of [this.denied, this.asking, this.halves]) for (const key of [...map.keys()]) if (key.includes(about)) map.delete(key);
  }

  endTask(callerKey: string): void {
    for (const key of [...this.grants]) if (key.startsWith(`${callerKey}|`)) this.grants.delete(key);
    for (const map of [this.denied, this.asking, this.halves]) for (const key of [...map.keys()]) if (key.startsWith(`${callerKey}|`)) map.delete(key);
    this.requests = this.requests.filter((request) => request.owner !== callerKey);
  }

  // ---- agents asking for a secret ----

  openRequests(): SecretRequest[] {
    return this.requests.filter((request) => request.state === "open" && Date.now() - request.at < REQUEST_MS);
  }

  /** Asks the user to add a secret. The value is typed into the app, never into an answer an agent reads. */
  request(caller: Caller, args: { name: string; description?: string; kind?: SecretKind; why: string; hosts?: string[] }): SecretRequest {
    const name = checkName(args.name);
    const why = text(args.why, 600);
    if (!why) throw new ToolError("Say why you need it: the user decides by that.");
    const have = this.get(name);
    if (have) {
      const no = this.refusal(caller, have);
      throw new ToolError(no ? `There is a secret "${have.name}" already, but you may not use it. ${no}` : `There is a secret "${have.name}" already, and you may use it.`);
    }
    const open = this.openRequests().filter((request) => request.owner === caller.key);
    const again = open.find((request) => same(request.name, name));
    if (again) return again;
    if (open.length >= 3) throw new ToolError("You already asked for three secrets the user has not added yet. Wait for those first.");
    const request: SecretRequest = {
      id: `s${Date.now().toString(36)}${(this.seq++).toString(36)}`, name, description: text(args.description, 500), kind: args.kind ?? "password", why,
      hosts: [...new Set(list(args.hosts).map(cleanHost))], from: caller.label, owner: caller.key, taskId: caller.taskId, at: Date.now(), state: "open",
    };
    this.requests = [...this.requests, request].slice(-50);
    this.box.hooks.notify(`${caller.label} needs a secret: ${name}`, `${why.slice(0, 300)}\nAdd it in Switchyard, under Secrets. Do not write it in a chat.`);
    return request;
  }

  requestOf(caller: Caller, id: string): SecretRequest {
    const request = this.requests.find((entry) => entry.id === id && entry.owner === caller.key);
    if (!request) throw new ToolError(`You have no request for a secret with the id ${id}.`);
    return request;
  }

  /** Waits until the user added or declined it, up to `ms`. */
  waitRequest(request: SecretRequest, ms: number): Promise<SecretRequest> {
    if (request.state !== "open" || ms <= 0) return Promise.resolve(request);
    return new Promise((done) => {
      const set = this.waiters.get(request.id) ?? new Set();
      const wake = () => {
        clearTimeout(timer);
        set.delete(wake);
        done(request);
      };
      const timer = setTimeout(wake, ms);
      set.add(wake);
      this.waiters.set(request.id, set);
    });
  }

  /** The user's answer to a request: the value (and what set() takes), or `decline: true`. */
  answerRequest(body: any): SecretRequest {
    const request = this.requests.find((entry) => entry.id === String(body.id ?? ""));
    if (!request || request.state !== "open") throw new ToolError("That request is no longer open.");
    if (body.decline === true) request.state = "declined";
    else {
      const name = checkName(body.name ?? request.name);
      if (this.get(name)) throw new ToolError(`There is a secret "${name}" already. Choose another name.`);
      const { id: _, decline: __, ...given } = body;
      request.addedAs = this.set({ description: request.description, kind: request.kind, hosts: request.hosts, ...given, name }).name;
      request.state = "added";
    }
    for (const wake of [...(this.waiters.get(request.id) ?? [])]) wake();
    this.waiters.delete(request.id);
    return request;
  }
}
