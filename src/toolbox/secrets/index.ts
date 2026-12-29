// The "secrets" part of the toolbox: agents use the user's passwords, API keys and tokens by name.
// The value goes from Windows Credential Manager straight to where it is needed (a field in the
// agent's browser, a request, a program's environment) and is hidden from every answer. The rules
// are in broker.ts, the hiding in redact.ts, the storage in credman.ts.
import { z } from "zod";
import { hideAlso, shareKnown } from "../../reportkit";
import { httpRequest, refuseNear } from "../misc";
import { ToolError, type Caller, type ToolResult } from "../outputs";
import { placed, siteScope } from "../scopes";
import type { Toolbox } from "../service";
import type { AreaRequest, ToolArea } from "../tooldef";
import { KINDS, SecretsBroker, type SecretMeta } from "./broker";

export type { SecretsService } from "./broker";

/** The one broker of this daemon, made when the toolbox starts (see `init`). */
export const secretsOf = (box: Toolbox) => box.service("secrets", () => new SecretsBroker(box));

const describeSecret = (meta: SecretMeta) => {
  const where = meta.hosts.length
    ? `pages and requests on ${meta.hosts.join(", ")}; programs when the user agrees`
    : "requests and programs, with the user asked each time; not pages (no sites are set)";
  return `${meta.name} (${meta.kind.replace("_", " ")}${meta.hasUsername ? ", with a user name" : ""})${meta.description ? `: ${meta.description}` : ""}\n  For ${where}.${meta.ask ? " The user is asked each time." : ""}`;
};

function listSecrets(box: Toolbox, caller: Caller): ToolResult {
  const { secrets, others } = secretsOf(box).listFor(caller);
  const more = others ? `${others === 1 ? "One more is" : `${others} more are`} not for you to use.` : "";
  if (!secrets.length) return { text: `There is no secret you may use. ${more} secret_request asks the user to add one.`.replace("  ", " ") };
  return { text: [...secrets.map(describeSecret), more, "Values are never shown. Use one with secret_fill (a field in your browser) or secret_http (a request), or name it where a tool takes secret_env."].filter(Boolean).join("\n") };
}

async function fill(box: Toolbox, caller: Caller, args: { name: string; field: "username" | "password" | "value"; target: string; nth?: number; tab?: string; purpose?: string }): Promise<ToolResult> {
  const broker = secretsOf(box);
  const page = await box.browser.where(caller, args.tab);
  const url = new URL(page.url);
  const use = { way: "page" as const, purpose: args.purpose || `the ${args.field} field on ${url.origin}${url.pathname}` };
  const meta = await broker.authorize(caller, args.name, { ...use, url, part: args.field === "username" ? "username" : "password" });
  if (args.field === "username" && !meta.hasUsername) throw new ToolError(`"${meta.name}" has no user name; it is a ${meta.kind.replace("_", " ")}.`);
  const found = broker.take(caller, meta, { ...use, where: url.origin });
  const value = args.field === "username" ? found.username ?? "" : found.value;
  const { field, news } = await box.browser.fillSecret(caller, { target: args.target, nth: args.nth, tab: page.tab, origin: url.origin, value, dots: args.field !== "username" });
  return { text: [`Filled the ${args.field === "username" ? "user name" : "value"} of "${meta.name}" into ${field} on ${url.origin}. Nothing was submitted: click the button, or press Enter with browser_press.`, news].filter(Boolean).join("\n") };
}

type Placement = "header" | "bearer" | "basic" | "query" | "body_field";
interface HttpArgs { url: string; method?: string; headers?: Record<string, string>; json?: unknown; body?: string; max_chars?: number; timeout_seconds?: number; save_to?: string }

/** Puts the secret where the request needs it. Only here do the value and the request meet. */
export function placeSecret(request: HttpArgs, placement: Placement, key: string | undefined, secret: { value: string; username?: string }, usernameKey?: string): HttpArgs {
  const need = (what: string) => {
    if (!key) throw new ToolError(`Give key: ${what}.`);
    return key;
  };
  // A header the agent wrote under the same name would otherwise be sent beside the secret's.
  const withHeader = (name: string, value: string): HttpArgs => ({ ...request, headers: { ...Object.fromEntries(Object.entries(request.headers ?? {}).filter(([have]) => have.toLowerCase() !== name.toLowerCase())), [name]: value } });
  if (placement === "bearer") return withHeader("Authorization", `Bearer ${secret.value}`);
  if (placement === "basic") {
    // A login has both halves. A key alone goes where most APIs want it: as the user name, without a password.
    const pair = secret.username ? `${secret.username}:${secret.value}` : key ? `${key}:${secret.value}` : `${secret.value}:`;
    return withHeader("Authorization", `Basic ${Buffer.from(pair, "utf8").toString("base64")}`);
  }
  if (placement === "header") {
    const name = need("the header's name, e.g. X-Api-Key");
    if (!/^[\w!#$%&'*+.^`|~-]+$/.test(name)) throw new ToolError(`"${name}" is not a header's name.`);
    if (/^(host|content-length|transfer-encoding|connection)$/i.test(name)) throw new ToolError(`A secret is not sent as the ${name} header.`);
    return withHeader(name, secret.value);
  }
  const pairs: [string, string][] = [];
  if (usernameKey && secret.username) pairs.push([usernameKey, secret.username]);
  if (placement === "query") {
    const url = new URL(request.url);
    for (const [name, value] of [...pairs, [need("the parameter's name, e.g. api_key"), secret.value] as [string, string]]) url.searchParams.set(name, value);
    return { ...request, url: url.href };
  }
  pairs.push([need('the field\'s name in the body, e.g. password (or auth.password for one inside another)'), secret.value]);
  const type = Object.entries(request.headers ?? {}).find(([name]) => name.toLowerCase() === "content-type")?.[1] ?? "";
  if (/x-www-form-urlencoded/i.test(type)) {
    if (request.json !== undefined) throw new ToolError("The content type says form fields: give them in body, not json.");
    const form = new URLSearchParams(request.body ?? "");
    for (const [name, value] of pairs) form.set(name, value);
    return { ...request, body: form.toString() };
  }
  let json: any = request.json;
  if (json === undefined && request.body) {
    try {
      json = JSON.parse(request.body);
    } catch {
      throw new ToolError("body_field needs a JSON body (json), or form fields in body with the header content-type: application/x-www-form-urlencoded.");
    }
  }
  json = json === undefined || json === null ? {} : structuredClone(json);
  if (typeof json !== "object" || Array.isArray(json)) throw new ToolError("body_field needs a JSON object as the body.");
  for (const [name, value] of pairs) {
    const parts = name.split(".");
    if (parts.some((part) => !part || part === "__proto__")) throw new ToolError(`"${name}" is not a field's name.`);
    let at = json;
    for (const part of parts.slice(0, -1)) {
      if (!Object.hasOwn(at, part) || at[part] === null || typeof at[part] !== "object") at[part] = {};
      at = at[part];
    }
    at[parts.at(-1)!] = value;
  }
  return { ...request, body: undefined, json };
}

async function http(box: Toolbox, caller: Caller, args: { name: string; request: HttpArgs; placement: Placement; key?: string; username_key?: string; purpose?: string }): Promise<ToolResult> {
  const broker = secretsOf(box);
  const given = args.request.url.trim();
  const href = /^[a-z]+:\/\//i.test(given) ? given : `http://${given}`;
  if (!URL.canParse(href)) throw new ToolError(`"${given}" is not an address.`);
  const url = new URL(href);
  if (!/^https?:$/.test(url.protocol)) throw new ToolError("Only http and https addresses can be requested.");
  // Anything an agent started here could be what listens on this computer, so a secret never goes there.
  await refuseNear(url, { loopback: false });
  // Tried with a stand-in first, so a mistake in the request is told before the user is asked and a use is counted.
  placeSecret({ ...args.request, url: url.href }, args.placement, args.key, { value: "x" }, args.username_key);
  const use = { way: "http" as const, purpose: args.purpose || `${(args.request.method ?? "a request").toUpperCase()} ${url.origin}${url.pathname}` };
  const meta = await broker.authorize(caller, args.name, { ...use, url });
  const secret = broker.take(caller, meta, { ...use, where: url.host });
  const clean = broker.redactor();
  // Redirects are not followed: the secret would go along to wherever they lead.
  const request = { ...placeSecret({ ...args.request, url: url.href }, args.placement, args.key, secret, args.username_key), follow_redirects: false };
  const result = await httpRequest(caller, request, clean, { loopback: false });
  const moved = /^3\d\d\b/.test(result.text) ? "\nThis is a redirect. It was not followed, so the secret does not go to another address by itself; call again with the new address if it is the right one." : "";
  return { ...result, text: clean(result.text) + moved };
}

async function request(box: Toolbox, caller: Caller, args: { name?: string; description?: string; kind?: (typeof KINDS)[number]; why?: string; sites?: string[]; id?: string; wait_seconds?: number }): Promise<ToolResult> {
  const broker = secretsOf(box);
  if (!args.id && !args.name) throw new ToolError("Name the secret you need, or give the id of an earlier request.");
  const asked = args.id ? broker.requestOf(caller, args.id) : broker.request(caller, { name: args.name!, description: args.description, kind: args.kind, why: args.why ?? "", hosts: args.sites });
  await broker.waitRequest(asked, Math.min(Math.max(args.wait_seconds ?? 50, 0), 840) * 1000);
  if (asked.state === "added") return { text: `The user added it as "${asked.addedAs}". Use it with secret_fill, secret_http or a tool's secret_env; the value itself is not shown.` };
  if (asked.state === "declined") return { text: `The user does not want to add "${asked.name}". Go on without it, or say in your answer what could not be done.` };
  return { text: `The user has not added "${asked.name}" yet. The request is waiting in the Switchyard app (id ${asked.id}). Go on with what does not need it, or call secret_request with id "${asked.id}" to keep waiting. Never ask for the value in a chat.` };
}

/** What the app asks for. Values come in here and nowhere else, and none goes out. */
function route(box: Toolbox, { path, method, body, query }: AreaRequest): unknown {
  const broker = secretsOf(box);
  if (method === "GET") {
    if (path === "list") return { secrets: broker.all(), requests: broker.openRequests() };
    if (path === "log") return { uses: broker.log({ name: query.get("name") ?? undefined, limit: Number(query.get("limit")) || undefined }) };
    return undefined;
  }
  if (method !== "POST") return undefined;
  if (path === "set") return { secret: broker.set(body) };
  if (path === "update") return { secret: broker.update(body) };
  if (path === "delete") return { deleted: broker.remove(body.name) };
  if (path === "answer-request") return { request: broker.answerRequest(body) };
  return undefined;
}

const secretName = () => z.string().describe("The secret's name, from secret_list.");
const purpose = () => z.string().optional().describe("What you use it for, in a few words. The user sees it.");

export const area: ToolArea = {
  name: "secrets",
  tools: [
    {
      name: "secret_list", risk: "observe", group: "secrets", title: "List the secrets you may use",
      description: "The passwords, API keys, tokens and logins the user stored in Switchyard for agents to use: names, kinds, what each is for and where it may be used. Never the values; you use a secret by its name. Look here before you ask the user for a password or a key.",
      schema: {},
      run: (box, caller) => listSecrets(box, caller),
    },
    {
      name: "secret_fill", risk: "outward", group: "secrets", title: "Fill a secret into a field",
      facts: (box, caller) => {
        const url = box.browser.current(caller.key)?.active?.url;
        return url ? { about: `On the page ${url.slice(0, 200)}.`, scope: siteScope(url) } : undefined;
      },
      description: "Put a stored user name, password or key into a field of the page open in your own browser, to sign in without ever seeing the value. Only on the sites the user set for that secret. It fills one field and submits nothing: call it for the user name and for the password, then click the button.",
      schema: {
        name: secretName(),
        field: z.enum(["username", "password", "value"]).describe("Which part of the secret: a login's username or password; value for any other kind."),
        target: z.string().describe('The field on the page, named as for browser_type: a ref, its label or placeholder, label=…, css=….'),
        nth: z.number().int().min(1).optional().describe("Which of several matches, counted from 1."),
        tab: z.string().optional().describe("A tab id from browser_tabs. Default: the tab you are in."),
        purpose: purpose(),
      },
      maxSeconds: 110, run: fill,
    },
    {
      name: "secret_http", risk: "outward", group: "secrets", title: "Make an HTTP request with a secret",
      facts: (_box, _caller, args) => placed(siteScope((args.request as { url?: unknown } | undefined)?.url)),
      description: "Call an HTTP API with a stored key, token or login placed in the request for you: as a bearer token, basic authentication, a header, a query parameter or a field of the body. The answer is like http_request's, with the value hidden wherever the server repeats it. Only to the hosts the user set; without any, the user is asked each time. Never to this computer itself. Redirects are not followed.",
      schema: {
        name: secretName(),
        request: z.object({
          url: z.string(),
          method: z.string().optional().describe("Default GET, or POST when there is a body."),
          headers: z.record(z.string(), z.string()).optional(),
          json: z.any().optional().describe("A value sent as a JSON body."),
          body: z.string().optional().describe("A raw body."),
          max_chars: z.number().optional().describe("Cut the shown body here (default 4000)."),
          timeout_seconds: z.number().optional(),
          save_to: z.string().optional().describe("Also save the answer's body at this path inside your project."),
        }).describe("The request without the secret, as for http_request."),
        placement: z.enum(["header", "bearer", "basic", "query", "body_field"]).describe("Where the secret goes. bearer: Authorization: Bearer …. basic: a login's user name and password; for a key alone, key is the user name, or without key the secret is."),
        key: z.string().optional().describe("The name of the header, the query parameter or the body field (auth.password for one inside another)."),
        username_key: z.string().optional().describe("For a login in query or body_field: also put its user name here."),
        purpose: purpose(),
      },
      maxSeconds: 370, run: http,
    },
    {
      name: "secret_request", risk: "observe", group: "secrets", title: "Ask the user to add a secret",
      description: "Ask the user to store a password, key or token you need. They type it into the Switchyard app, never into a chat, and you then use it by its name. Waits for them; if they need longer you get an id to keep waiting with. Never ask for the value itself, and never write one into a file or a command.",
      schema: {
        name: z.string().optional().describe("A short name for it, e.g. github-token. Letters, digits, dots, dashes, underscores."),
        kind: z.enum(KINDS).optional().describe("password, api_key, token, login (a user name and a password) or text."),
        description: z.string().optional().describe("What it is, and where the user finds or makes it, with the rights it needs."),
        why: z.string().optional().describe("What you need it for."),
        sites: z.array(z.string()).optional().describe('Where you will use it, e.g. ["api.github.com"]. The user can change it.'),
        id: z.string().optional().describe("Keep waiting for an earlier request instead of making one."),
        wait_seconds: z.number().optional().describe("How long to wait (default 50, at most 840)."),
      },
      maxSeconds: 850, run: request,
    },
  ],
  init(box) {
    const broker = secretsOf(box);
    box.redact = broker.redactor();
    hideAlso(broker.redactor());
    shareKnown("secrets", () => broker.knownValues());
    box.onTaskEnd((key) => broker.endTask(key));
  },
  route,
  view: (box) => ({ requests: secretsOf(box).openRequests() }),
};
