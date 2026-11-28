// The phone link: a small page served only on the Tailscale address, plus optional push notifications.
// From the page you can watch tasks, answer a permission request and stop a task. It cannot start
// tasks or change settings, so a paired phone can do far less than the local API's token allows.
//
// A phone is paired once with a short code shown in the desktop app (valid for ten minutes, usable
// once). After that it is recognised by a cookie the page's scripts cannot read. Nothing secret is
// ever part of an address, so nothing secret ends up in browser history or in a notification.
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { HOME, type Config } from "./config";
import type { Hub } from "./hub";
import { readJson, writeJson } from "./store";

const SESSIONS_PATH = join(HOME, "remote.json");
const CODE_TTL_MS = 10 * 60_000;
const CODE_ATTEMPTS = 5;
const MAX_PHONES = 8;
const COOKIE = "switchyard_session";
/** No look-alike characters: the code is read off one screen and typed on another. */
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** This machine's address on the tailnet (100.64.0.0/10), if Tailscale is up. */
export function tailscaleAddress(): string | undefined {
  for (const list of Object.values(networkInterfaces())) {
    for (const net of list ?? []) {
      const [a, b] = net.address.split(".").map(Number);
      if (net.family === "IPv4" && a === 100 && b! >= 64 && b! <= 127) return net.address;
    }
  }
  return undefined;
}

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const sameText = (a: string, b: string) => {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
};

const STYLE = `<style>
:root{--bg:#fff;--card:#f6f6f7;--line:#dedee3;--text:#18181b;--muted:#5d5d67;--ok:#177a41;--bad:#c9323e;--warn:#9a6400;--ink:#18181b;--on:#fff}
@media(prefers-color-scheme:dark){:root{--bg:#111113;--card:#1c1c20;--line:#303037;--text:#ececef;--muted:#a3a3ad;--ok:#4cb873;--bad:#ea6b74;--warn:#dcab4c;--ink:#ececef;--on:#141416}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:15px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;padding:16px 14px 40px;max-width:560px;margin-inline:auto}
h1{font-size:18px;margin:4px 0 2px}p.sub{color:var(--muted);margin:0 0 16px;font-size:13px}h2{font-size:13px;color:var(--muted);font-weight:500;margin:20px 2px 8px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px 14px;margin-bottom:10px}.t{font-weight:600;word-break:break-word}.m{color:var(--muted);font-size:13px;margin-top:2px}
.ask{margin-top:10px;padding-top:10px;border-top:1px solid var(--line)}.ask b{color:var(--warn)}.row{display:flex;gap:8px;margin-top:10px}
button{flex:1;font:inherit;font-weight:600;height:44px;border-radius:10px;border:1px solid var(--line);background:var(--bg);color:var(--text)}button.go{background:var(--ink);color:var(--on);border-color:var(--ink)}button.no{color:var(--bad)}
.s{font-size:12px;font-weight:600}.done{color:var(--ok)}.failed{color:var(--bad)}.needs_approval{color:var(--warn)}.empty{color:var(--muted);text-align:center;padding:30px 0}
input{flex:1;min-width:0;font:inherit;font-weight:600;height:44px;border-radius:10px;border:1px solid var(--line);background:var(--bg);color:var(--text);padding:0 12px;letter-spacing:.08em;text-transform:uppercase}
</style>`;
const HEAD = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>Switchyard</title>${STYLE}</head>`;

const PAIR_PAGE = `${HEAD}<body><h1>Switchyard</h1><p class="sub">Pair this phone with your computer.</p>
<div class="card"><div class="t">Pairing code</div><div class="m">On your computer, open Switchyard, go to Settings, Phone, and choose Pair a phone. Type the code shown there.</div>
<div class="row"><input id="code" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX" aria-label="Pairing code"></div>
<div class="row"><button class="go" id="go">Pair</button></div><div class="m failed" id="err"></div></div>
<script>
const input=document.getElementById("code"),err=document.getElementById("err");
async function pair(){err.textContent="";const r=await fetch("/api/pair",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({code:input.value})}).catch(()=>null);
if(r&&r.ok){location.replace("/");return}err.textContent=r?(await r.json().catch(()=>({}))).error||"That did not work.":"Not reachable."}
document.getElementById("go").onclick=pair;input.addEventListener("keydown",e=>{if(e.key==="Enter")pair()});
if(location.hash.length>1){input.value=decodeURIComponent(location.hash.slice(1));history.replaceState(null,"","/pair");pair()}else input.focus();
</script></body></html>`;

const PAGE = `${HEAD}<body><h1>Switchyard</h1><p class="sub" id="sub">Connecting…</p><div id="list"></div>
<script>
const el=(t,c,x)=>{const e=document.createElement(t);if(c)e.className=c;if(x!=null)e.textContent=x;return e};
const label={queued:"Queued",scheduled:"Scheduled",running:"Running",needs_approval:"Needs approval",done:"Done",failed:"Failed",cancelled:"Cancelled",interrupted:"Interrupted"};
const post=(path,body)=>fetch(path,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body||{})}).then(load);
function card(t){const c=el("div","card");c.append(el("div","t",t.title));c.append(el("div","m",(label[t.status]||t.status)+" · "+t.agent+(t.project?" · "+t.project:"")));
if(t.ask){const a=el("div","ask");a.append(el("b",null,t.agent+" asks: "),document.createTextNode(t.ask));const r=el("div","row");
const y=el("button","go","Allow");y.onclick=()=>post("/api/tasks/"+t.id+"/permission",{allow:true,ask:t.askId});
const n=el("button","no","Deny");n.onclick=()=>post("/api/tasks/"+t.id+"/permission",{allow:false,ask:t.askId});r.append(n,y);a.append(r);c.append(a)}
else if(t.active){const r=el("div","row");const s=el("button","no","Stop");s.onclick=()=>{if(confirm("Stop this task?"))post("/api/tasks/"+t.id+"/cancel")};r.append(s);c.append(r)}return c}
async function load(){try{const r=await fetch("/api/state");if(r.status===401){location.replace("/pair");return}if(!r.ok)throw new Error("Not reachable");const d=await r.json();
const active=d.tasks.filter(t=>t.active),recent=d.tasks.filter(t=>!t.active);document.getElementById("sub").textContent=active.length?active.length+" running":"Nothing is running";
const list=document.getElementById("list");list.replaceChildren();if(active.length){list.append(el("h2",null,"Running"));active.forEach(t=>list.append(card(t)))}
if(recent.length){list.append(el("h2",null,"Recent"));recent.forEach(t=>list.append(card(t)))}if(!d.tasks.length)list.append(el("div","empty","No tasks yet."))}
catch(e){document.getElementById("sub").textContent=e.message}}
load();setInterval(load,4000);
</script></body></html>`;

const ACTIVE = new Set(["queued", "scheduled", "running", "needs_approval"]);
const HTML = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-frame-options": "DENY", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; base-uri 'none'" };

interface Session {
  hash: string;
  createdAt: number;
}

export class Remote {
  private server?: ReturnType<typeof Bun.serve>;
  private sessions: Session[] = [];
  private pairing?: { code: string; expiresAt: number; attempts: number };
  /** Address of the page, or the reason it is not being served. */
  status: { url?: string; reason?: string } = { reason: "Turned off." };

  constructor(private hub: Hub) {
    const stored = readJson<{ sessions?: Session[] }>(SESSIONS_PATH, {});
    this.sessions = Array.isArray(stored.sessions) ? stored.sessions.filter((s) => typeof s?.hash === "string") : [];
  }

  /** How many phones are paired. */
  get paired(): number {
    return this.sessions.length;
  }

  /** Makes a new pairing code, replacing any earlier one. */
  pair(): { code: string; url: string; expiresAt: number } {
    if (!this.status.url) throw new Error(this.status.reason ?? "The phone page is not running.");
    const raw = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
    const code = `${raw.slice(0, 4)}-${raw.slice(4)}`;
    this.pairing = { code, expiresAt: Date.now() + CODE_TTL_MS, attempts: 0 };
    return { code, url: `${this.status.url}/pair#${code}`, expiresAt: this.pairing.expiresAt };
  }

  /** Forgets every paired phone. */
  unpair(): void {
    this.sessions = [];
    this.pairing = undefined;
    writeJson(SESSIONS_PATH, { sessions: [] }, { mode: 0o600 });
  }

  /** Exchanges a pairing code for a session token, or says why not. */
  redeem(given: string): { token: string } | { error: string } {
    const pairing = this.pairing;
    if (!pairing || Date.now() > pairing.expiresAt) return { error: "There is no valid pairing code. Make a new one in Switchyard on your computer." };
    const normal = (text: string) => text.toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!sameText(normal(String(given ?? "")), normal(pairing.code))) {
      // A handful of guesses, then the code is gone: eight characters must not be searchable.
      if (++pairing.attempts >= CODE_ATTEMPTS) this.pairing = undefined;
      return { error: "That code is not right." };
    }
    this.pairing = undefined;
    const token = randomBytes(32).toString("base64url");
    this.sessions = [...this.sessions, { hash: hash(token), createdAt: Date.now() }].slice(-MAX_PHONES);
    writeJson(SESSIONS_PATH, { sessions: this.sessions }, { mode: 0o600 });
    return { token };
  }

  private known(req: Request): boolean {
    const token = req.headers.get("cookie")?.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
    if (!token) return false;
    const digest = hash(token);
    return this.sessions.some((session) => sameText(session.hash, digest));
  }

  /** Starts, restarts or stops the page to match the config. */
  apply(config: Config): void {
    this.server?.stop(true);
    this.server = undefined;
    if (!config.remote.enabled) return void (this.status = { reason: "Turned off." });
    const address = tailscaleAddress();
    if (!address) return void (this.status = { reason: "Tailscale is not connected on this computer, so there is no private address to serve the page on." });
    const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });
    try {
      this.server = Bun.serve({
        hostname: address, // never 0.0.0.0: the page is reachable from the tailnet only
        port: config.remote.port,
        fetch: async (req) => {
          const url = new URL(req.url);
          const post = req.method === "POST";
          // A request another site makes the browser send carries that site as its origin.
          const origin = req.headers.get("origin");
          if (post && origin && origin !== url.origin) return json({ error: "forbidden" }, 403);

          if (url.pathname === "/pair" && !post) return new Response(PAIR_PAGE, { headers: HTML });
          if (url.pathname === "/api/pair" && post) {
            const result = this.redeem(((await req.json().catch(() => ({}))) as any)?.code);
            if ("error" in result) return json(result, 400);
            return json({ ok: true }, 200, { "set-cookie": `${COOKIE}=${result.token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000` });
          }
          if (!this.known(req)) {
            if (url.pathname === "/" && !post) return new Response(null, { status: 302, headers: { location: "/pair", "cache-control": "no-store" } });
            return json({ error: "unauthorized" }, 401);
          }
          if (url.pathname === "/" && !post) return new Response(PAGE, { headers: HTML });
          if (url.pathname === "/api/state" && !post) {
            const tasks = this.hub.list().sort((a, b) => b.createdAt - a.createdAt).slice(0, 25).map((t) => ({
              id: t.id, title: t.title, status: t.status, agent: t.agent, active: ACTIVE.has(t.status),
              project: (t.projectRoot ?? t.worktree?.repo ?? t.cwd).split(/[\\/]/).filter(Boolean).pop(),
              ask: t.pendingPermission?.title, askId: t.pendingPermission?.id,
            }));
            return json({ tasks });
          }
          const match = url.pathname.match(/^\/api\/tasks\/([^/]+)\/(permission|cancel)$/);
          if (match && post) {
            try {
              const [, id, action] = match as unknown as [string, string, string];
              if (action === "cancel") await this.hub.cancel(id);
              else {
                const body = (await req.json().catch(() => ({}))) as any;
                const pending = this.hub.get(id)?.pendingPermission;
                // The answer must name the question it was given for: another one may be showing by now.
                if (!pending || typeof body?.ask !== "string" || body.ask !== pending.id) return json({ error: "That request was already answered. The page will refresh." }, 409);
                const wanted = body.allow === true ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"];
                this.hub.resolvePermission(id, pending.options.find((o) => wanted.includes(o.kind))?.optionId ?? null, pending.id);
              }
              return json({ ok: true });
            } catch (err) {
              return json({ error: (err as Error).message }, 400);
            }
          }
          return json({ error: "not found" }, 404);
        },
      });
      this.status = { url: `http://${address}:${config.remote.port}` };
    } catch (err) {
      this.status = { reason: `Could not start on ${address}:${config.remote.port}: ${(err as Error).message}` };
    }
  }

  stop(): void {
    this.server?.stop(true);
  }
}

/**
 * Sends a push through an ntfy-compatible address. `token` is an ntfy access token, for a server
 * that does not accept anonymous posts. Failures are ignored: a notification must never break a task.
 */
export async function push(notifyUrl: string, title: string, body: string, options: { click?: string; token?: string } = {}): Promise<boolean> {
  if (!notifyUrl) return false;
  try {
    const response = await fetch(notifyUrl, {
      method: "POST",
      // Header values must be Latin-1; ntfy accepts an RFC 2047 encoded title for anything else.
      headers: {
        Title: `=?UTF-8?B?${Buffer.from(title).toString("base64")}?=`,
        ...(options.click ? { Click: options.click } : {}),
        ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    return response.ok;
  } catch {
    return false; // offline or the address is wrong; the app still shows the event
  }
}
