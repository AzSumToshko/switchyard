// The phone link: a small page served only on the Tailscale address, plus optional push notifications.
// From the page you can watch tasks, answer a permission request and stop a task. It cannot start
// tasks or change settings, so the address it uses grants far less than the local API's token.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { writeJson } from "./store";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { HOME, type Config } from "./config";
import type { Hub } from "./hub";

const SECRET_PATH = join(HOME, "remote.json");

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

function secret(): string {
  try {
    const stored = JSON.parse(readFileSync(SECRET_PATH, "utf8")).key;
    if (typeof stored === "string" && stored.length >= 32) return stored;
  } catch {
    // create one below
  }
  const key = randomBytes(24).toString("base64url");
  writeJson(SECRET_PATH, { key }, { mode: 0o600 });
  return key;
}

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>Switchyard</title>
<style>
:root{--bg:#fff;--card:#f6f6f7;--line:#dedee3;--text:#18181b;--muted:#5d5d67;--ok:#177a41;--bad:#c9323e;--warn:#9a6400;--ink:#18181b;--on:#fff}
@media(prefers-color-scheme:dark){:root{--bg:#111113;--card:#1c1c20;--line:#303037;--text:#ececef;--muted:#a3a3ad;--ok:#4cb873;--bad:#ea6b74;--warn:#dcab4c;--ink:#ececef;--on:#141416}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:15px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;padding:16px 14px 40px;max-width:560px;margin-inline:auto}
h1{font-size:18px;margin:4px 0 2px}p.sub{color:var(--muted);margin:0 0 16px;font-size:13px}h2{font-size:13px;color:var(--muted);font-weight:500;margin:20px 2px 8px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px 14px;margin-bottom:10px}.t{font-weight:600;word-break:break-word}.m{color:var(--muted);font-size:13px;margin-top:2px}
.ask{margin-top:10px;padding-top:10px;border-top:1px solid var(--line)}.ask b{color:var(--warn)}.row{display:flex;gap:8px;margin-top:10px}
button{flex:1;font:inherit;font-weight:600;height:44px;border-radius:10px;border:1px solid var(--line);background:var(--bg);color:var(--text)}button.go{background:var(--ink);color:var(--on);border-color:var(--ink)}button.no{color:var(--bad)}
.s{font-size:12px;font-weight:600}.done{color:var(--ok)}.failed{color:var(--bad)}.needs_approval{color:var(--warn)}.empty{color:var(--muted);text-align:center;padding:30px 0}
</style></head><body><h1>Switchyard</h1><p class="sub" id="sub">Connecting…</p><div id="list"></div>
<script>
const key=new URLSearchParams(location.search).get("k");const el=(t,c,x)=>{const e=document.createElement(t);if(c)e.className=c;if(x!=null)e.textContent=x;return e};
const label={queued:"Queued",scheduled:"Scheduled",running:"Running",needs_approval:"Needs approval",done:"Done",failed:"Failed",cancelled:"Cancelled",interrupted:"Interrupted"};
const post=(path,body)=>fetch(path+"?k="+encodeURIComponent(key),{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body||{})}).then(load);
function card(t){const c=el("div","card");c.append(el("div","t",t.title));c.append(el("div","m",(label[t.status]||t.status)+" · "+t.agent+(t.project?" · "+t.project:"")));
if(t.ask){const a=el("div","ask");const b=el("b",null,t.agent+" asks: ");a.append(b,document.createTextNode(t.ask));const r=el("div","row");const y=el("button","go","Allow");y.onclick=()=>post("/api/tasks/"+t.id+"/permission",{allow:true});const n=el("button","no","Deny");n.onclick=()=>post("/api/tasks/"+t.id+"/permission",{allow:false});r.append(y,n);a.append(r);c.append(a)}
else if(t.active){const r=el("div","row");const s=el("button","no","Stop");s.onclick=()=>{if(confirm("Stop this task?"))post("/api/tasks/"+t.id+"/cancel")};r.append(s);c.append(r)}return c}
async function load(){try{const r=await fetch("/api/state?k="+encodeURIComponent(key));if(!r.ok)throw new Error(r.status===401?"This link is no longer valid.":"Not reachable");const d=await r.json();
const active=d.tasks.filter(t=>t.active),recent=d.tasks.filter(t=>!t.active);document.getElementById("sub").textContent=active.length?active.length+" running":"Nothing is running";
const list=document.getElementById("list");list.replaceChildren();if(active.length){list.append(el("h2",null,"Running"));active.forEach(t=>list.append(card(t)))}
if(recent.length){list.append(el("h2",null,"Recent"));recent.forEach(t=>list.append(card(t)))}if(!d.tasks.length)list.append(el("div","empty","No tasks yet."))}
catch(e){document.getElementById("sub").textContent=e.message}}
load();setInterval(load,4000);
</script></body></html>`;

const ACTIVE = new Set(["queued", "scheduled", "running", "needs_approval"]);

export class Remote {
  private server?: ReturnType<typeof Bun.serve>;
  private key = "";
  /** Address of the page including its key, or the reason it is not being served. */
  status: { url?: string; reason?: string } = { reason: "Turned off." };

  constructor(private hub: Hub) {}

  /** Starts, restarts or stops the page to match the config. */
  apply(config: Config): void {
    this.server?.stop(true);
    this.server = undefined;
    if (!config.remote.enabled) return void (this.status = { reason: "Turned off." });
    const address = tailscaleAddress();
    if (!address) return void (this.status = { reason: "Tailscale is not connected on this computer, so there is no private address to serve the page on." });
    this.key = secret();
    const keyBytes = Buffer.from(this.key);
    const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
    try {
      this.server = Bun.serve({
        hostname: address, // never 0.0.0.0: the page is reachable from the tailnet only
        port: config.remote.port,
        fetch: async (req) => {
          const url = new URL(req.url);
          const given = Buffer.from(url.searchParams.get("k") ?? "");
          if (given.length !== keyBytes.length || !timingSafeEqual(given, keyBytes)) return json({ error: "unauthorized" }, 401);
          if (url.pathname === "/") return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" } });
          if (url.pathname === "/api/state") {
            const tasks = this.hub.list().sort((a, b) => b.createdAt - a.createdAt).slice(0, 25).map((t) => ({
              id: t.id, title: t.title, status: t.status, agent: t.agent, active: ACTIVE.has(t.status),
              project: (t.worktree?.repo ?? t.cwd).split(/[\\/]/).filter(Boolean).pop(), ask: t.pendingPermission?.title,
            }));
            return json({ tasks });
          }
          const match = url.pathname.match(/^\/api\/tasks\/([^/]+)\/(permission|cancel)$/);
          if (match && req.method === "POST") {
            try {
              const [, id, action] = match as unknown as [string, string, string];
              if (action === "cancel") await this.hub.cancel(id);
              else {
                const allow = ((await req.json().catch(() => ({}))) as any)?.allow === true;
                const options = this.hub.get(id)?.pendingPermission?.options ?? [];
                const wanted = allow ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"];
                this.hub.resolvePermission(id, options.find((o) => wanted.includes(o.kind))?.optionId ?? null);
              }
              return json({ ok: true });
            } catch (err) {
              return json({ error: (err as Error).message }, 400);
            }
          }
          return json({ error: "not found" }, 404);
        },
      });
      this.status = { url: `http://${address}:${config.remote.port}/?k=${this.key}` };
    } catch (err) {
      this.status = { reason: `Could not start on ${address}:${config.remote.port}: ${(err as Error).message}` };
    }
  }

  stop(): void {
    this.server?.stop(true);
  }
}

/** Sends a push through an ntfy-compatible address. Failures are ignored: a notification must never break a task. */
export async function push(notifyUrl: string, title: string, body: string, click?: string): Promise<void> {
  if (!notifyUrl) return;
  try {
    await fetch(notifyUrl, {
      method: "POST",
      // Header values must be Latin-1; ntfy accepts an RFC 2047 encoded title for anything else.
      headers: { Title: `=?UTF-8?B?${Buffer.from(title).toString("base64")}?=`, ...(click ? { Click: click } : {}) },
      body,
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    // offline or the address is wrong; the app still shows the event
  }
}
