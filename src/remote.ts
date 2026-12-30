// The phone link: a small page served only on the Tailscale address, plus optional push notifications.
// A paired phone runs the agents from wherever the user is: it starts tasks (in projects the
// computer knows, or below folders the user opened to it in Settings), steers them (pause, resume,
// interrupt with a message, stop, stop at once, approve or deny what they ask), reviews what they
// did (answers, diffs, pictures, the screen when allowed), and applies, discards or commits it.
// It cannot reach folders outside those it was given. Of the settings it changes only the ones
// src/settings.ts lists for it, never what guards this computer, and what gives agents more freedom
// it can only take back; the switch for it is in Settings, Phone.
//
// A phone is paired once with a short code shown in the desktop app (valid for ten minutes, usable
// once). After that it is recognised by a cookie the page's scripts cannot read, and by a second
// key the page keeps for its own address (KEY_HEADER): a cookie goes to every port of an address,
// so a program serving another port of it could take the cookie, but never the key. Each phone is a
// device of its own: the computer lists them, can forget any one of them, and forgets one by itself
// once it has not been used for `remote.device_days` days. The pairing code travels after the # of
// a link, which browsers never send anywhere; nothing secret is ever part of a path or a query.
import { readdirSync, realpathSync, statSync } from "node:fs";
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { networkInterfaces } from "node:os";
import { dirname, join, resolve } from "node:path";
import { HOME, readNotifications, readTasks, type Config } from "./config";
import type { Hub } from "./hub";
import type { Alert, Collision } from "./alerts";
import type { Digest } from "./digest";
import type { LiveAgent } from "./live";
// The phone's page: one file with its script and styles inside, built from ui/phone by ui/build.ts
// (bun run build:ui; installing the dependencies builds it too).
import mobilePage from "../ui/dist/phone/index.html" with { type: "text" };
import { existsSync, which } from "./files";
// Imported as text it is a string; bun's types only know the other way of importing a page.
const MOBILE = mobilePage as unknown as string;
import SHELL from "../mobile/version.json";
import { projectName, projectRoot } from "./roots";
import { ALLOW_ONCE, DENY } from "./policygate";
import { SHOTS_DIR, captureScreen, inside, shotPath } from "./shots";
import { compiled } from "./self";
import { readJson, writeJson } from "./store";
import type { Plan, StepDraft } from "./plans";
import type { Reports } from "./report";
import type { Schedule } from "./schedules";
import type { SettingChange, SettingsView } from "./settings";
import { describeTrigger } from "./toolbox/extras/triggers";
import type { Task } from "./types";
import type { UsageSnapshot } from "./usage";
import { PowerError, type PhoneWake } from "./power";
import { shownWait, type Wait } from "./waits";
import type { Ask } from "./toolbox/misc";
import { PhonePictures, withPictures } from "./phone-pictures";
import { OWN_HOSTS, capturePhonePage, onLocalDrive } from "./remote-capture";
import { hidesDetails, mayNotify } from "./notify-rules";
import { PhoneVoiceGone, type PhoneVoice } from "./phone-voice";
import { HIDDEN_MARKS, phoneAnswerRefusal, phoneMayAllow, type PhoneAnswer } from "./phone-marks";
// ---- seeing and deciding: a task's changes and steps for the phone, and what the phone sees of the computer ----
import { editedFile, parseDiff, type ChangedFile } from "./phonediff";
import { redact, redactCut } from "./reportkit";
import { mayChoose } from "./freedom";
import type { Insights, Session as Conversation } from "./insights";
import type { RoutingStats } from "./stats";
import type { TaskSummary } from "./types";

const SESSIONS_PATH = join(HOME, "remote.json");
/** The recent events, kept across restarts of the service, so a phone that was away still catches up. */
const FEED_PATH = join(HOME, "phone-events.json");
const FEED_KEPT = 100;
const CODE_TTL_MS = 10 * 60_000;
/** Wrong codes one device may try in CODE_TTL_MS; then it waits, while the code stays good for everyone else. */
const CODE_ATTEMPTS = 5;
/** Wrong codes from all devices together before the code is withdrawn: many devices of the tailnet guessing at once. */
const CODE_ATTEMPTS_IN_ALL = 50;
const MAX_PHONES = 8;
const COOKIE = "switchyard_session";
/**
 * The header every /api/ call carries the pairing's second key in. The page keeps the key in its
 * localStorage, which belongs to its own origin, port included; the Android app keeps it itself.
 */
const KEY_HEADER = "x-switchyard-key";
/**
 * What a page loads by its address, which carries no header: a task's report, opened as a page of
 * its own. Only its single page: it holds its pictures in itself and may load nothing (REPORT_POLICY).
 * Its other files (report.json, each part) are read by the page with the key, as every call is.
 */
const byAddress = (url: URL): boolean => /^\/api\/tasks\/[\w-]+\/report\/file$/.test(url.pathname) && url.searchParams.get("name") === "report.html";
/** No look-alike characters: the code is read off one screen and typed on another. */
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

const inCgnat = (address: string) => {
  const [a, b] = address.split(".").map(Number);
  return a === 100 && b! >= 64 && b! <= 127;
};

/** Tailscale's command line, where an installation puts it. */
function tailscaleCli(): string | undefined {
  const installed = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter(Boolean).map((root) => join(root!, "Tailscale", "tailscale.exe"));
  return installed.find((path) => existsSync(path)) ?? which("tailscale") ?? undefined;
}

/**
 * This machine's address on the tailnet, and only if it really is Tailscale's. Carrier-grade NAT,
 * phone hotspots and other VPNs hand out addresses in the same range (100.64.0.0/10), and serving
 * the page on one of those would put it on someone else's network. An address counts when it sits
 * on the network adapter Tailscale installs, or when Tailscale's own command line names it.
 * `reason` says why there is none.
 */
export function findTailscale(interfaces = networkInterfaces(), cli: () => string[] = cliAddresses): { address?: string; reason?: string } {
  const candidates = Object.entries(interfaces).flatMap(([name, list]) => (list ?? []).filter((net) => net.family === "IPv4" && inCgnat(net.address)).map((net) => ({ name, address: net.address })));
  if (!candidates.length) return { reason: "Tailscale is not connected on this computer, so there is no private address to serve the page on." };
  const named = candidates.find((candidate) => /tailscale/i.test(candidate.name));
  if (named) return { address: named.address };
  const own = cli();
  const confirmed = candidates.find((candidate) => own.includes(candidate.address));
  if (confirmed) return { address: confirmed.address };
  return { reason: `This computer has an address in Tailscale's range (${candidates[0]!.address}, on "${candidates[0]!.name}"), but it does not belong to Tailscale, so the phone page is not served on it. Connect Tailscale.` };
}

function cliAddresses(): string[] {
  const cli = tailscaleCli();
  if (!cli) return [];
  try {
    const out = Bun.spawnSync([cli, "ip", "-4"], { stdout: "pipe", stderr: "ignore", windowsHide: true, timeout: 5000 });
    return out.stdout.toString().split(/\s+/).filter((part) => /^\d+\.\d+\.\d+\.\d+$/.test(part));
  } catch {
    return [];
  }
}

/**
 * Whether an address may carry the phone's page: one of Tailscale's own (100.64.0.0/10) or this
 * computer alone (127.x, for tests). Never a LAN or public address, whatever the environment says.
 */
export function privateAddress(address: string): boolean {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255) || !/^[\d.]+$/.test(address)) return false;
  return parts[0] === 127 || (parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127);
}

let own = { at: 0, addresses: new Set<string>() };
/**
 * True when a request comes from this computer itself: its loopback, the address the page is
 * served on, or any other address of its own. A phone never does; a program running here that took
 * the phone's cookie would. A page served on loopback (only in tests) has nothing else to be.
 */
export function fromThisComputer(from: string, served: string, interfaces?: ReturnType<typeof networkInterfaces>): boolean {
  const address = from.replace(/^::ffff:/i, "").toLowerCase();
  if (/^127\./.test(served)) return false;
  if (!address || address === "::1" || /^127\./.test(address) || address === served) return true;
  if (interfaces || Date.now() - own.at > 15_000) {
    const found = new Set(Object.values(interfaces ?? networkInterfaces()).flatMap((list) => (list ?? []).map((net) => net.address.replace(/^::ffff:/i, "").toLowerCase())));
    if (interfaces) return found.has(address);
    own = { at: Date.now(), addresses: found };
  }
  return own.addresses.has(address);
}

/**
 * True when a request cannot be from a phone: it comes from this computer itself (fromThisComputer),
 * or from an address outside the tailnet's own (100.64.0.0/10). A program in a guest of this
 * computer (WSL2, Hyper-V) reaches the page from an address of the guest's, which is not among this
 * computer's own but is no phone either. Served on loopback (only in tests), anything goes.
 */
export function notAPhone(from: string, served: string, interfaces?: ReturnType<typeof networkInterfaces>): boolean {
  if (/^127\./.test(served)) return false;
  const address = from.replace(/^::ffff:/i, "");
  const parts = address.split(".").map(Number);
  const tailnet = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(address) && parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127 && parts.every((part) => part <= 255);
  return !tailnet || fromThisComputer(from, served, interfaces);
}

let tailnet = { at: 0, found: {} as { address?: string; reason?: string } };
/** This machine's Tailscale address, looked up at most every fifteen seconds. */
export function tailscaleAddress(): string | undefined {
  return tailscaleState().address;
}
export function tailscaleState(): { address?: string; reason?: string } {
  if (Date.now() - tailnet.at > 15_000) tailnet = { at: Date.now(), found: process.env.SWITCHYARD_TAILNET_ADDRESS ? (privateAddress(process.env.SWITCHYARD_TAILNET_ADDRESS) ? { address: process.env.SWITCHYARD_TAILNET_ADDRESS } : { reason: "SWITCHYARD_TAILNET_ADDRESS is not a Tailscale address, so the phone's page is not served." }) : findTailscale() };
  return tailnet.found;
}

/** How long this machine's MagicDNS name is believed before Tailscale is asked again. */
const NAME_MS = 10 * 60_000;
let magic: { at: number; name?: string; asking?: boolean } = { at: 0 };

/**
 * This machine's own MagicDNS name from `tailscale status --json`, or undefined: "mypc.tail1234.ts.net"
 * on Tailscale's own servers, or a name under the base domain a Headscale server was given
 * ("mypc.user.vpn.example.com"). Taken only under the tailnet's own MagicDNS suffix, which the same
 * answer gives (CurrentTailnet.MagicDNSSuffix): a name with any other ending could be a public one,
 * and a page served under it could reach the phone's server. Held to being one DNS name.
 */
export function readTailscaleName(output: string): string | undefined {
  try {
    const status = JSON.parse(output) as { Self?: { DNSName?: unknown }; CurrentTailnet?: { MagicDNSSuffix?: unknown } };
    const name = String(status?.Self?.DNSName ?? "").toLowerCase().replace(/\.$/, "");
    const suffix = String(status?.CurrentTailnet?.MagicDNSSuffix ?? "").toLowerCase().replace(/^\.|\.$/g, "");
    if (!suffix || !dnsLabels(suffix) || !name.endsWith(`.${suffix}`)) return undefined;
    return dnsName(name) ? name : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One DNS name of two labels or more: letters, digits and hyphens, no label starting or ending with
 * a hyphen, and a last label that is not a number (so no address). Read label by label, in its length.
 */
function dnsName(name: string): boolean {
  return name.split(".").length >= 2 && dnsLabels(name);
}

/** One label or more, each of letters, digits and hyphens, no label starting or ending with a hyphen, the last not a number. */
function dnsLabels(name: string): boolean {
  if (name.length > 253) return false;
  const labels = name.split(".");
  if (/^\d+$/.test(labels.at(-1)!)) return false;
  return labels.every((label) => /^[a-z0-9-]{1,63}$/.test(label) && !label.startsWith("-") && !label.endsWith("-"));
}

/**
 * This machine's MagicDNS name, so a phone may use it instead of the address. Kept for ten minutes;
 * `wait` asks Tailscale there and then (when the page is started), otherwise an old answer is used
 * while a new one is asked for in the background: a request must never wait on Tailscale.
 */
export function tailscaleName(wait = false): string | undefined {
  const given = process.env.SWITCHYARD_TAILNET_NAME;
  // Set by hand (and by tests): the name is under its own ending, whatever that is.
  if (given !== undefined) return given ? readTailscaleName(JSON.stringify({ Self: { DNSName: given }, CurrentTailnet: { MagicDNSSuffix: given.replace(/^[^.]*\./, "") } })) : undefined;
  if (Date.now() - magic.at < NAME_MS || magic.asking) return magic.name;
  const cli = tailscaleCli();
  if (!cli) {
    magic = { at: Date.now() };
    return undefined;
  }
  const argv = [cli, "status", "--json", "--peers=false"];
  if (wait) {
    try {
      const out = Bun.spawnSync(argv, { stdout: "pipe", stderr: "ignore", windowsHide: true, timeout: 5000 });
      magic = { at: Date.now(), name: readTailscaleName(out.stdout.toString()) };
    } catch {
      magic = { at: Date.now(), name: magic.name };
    }
    return magic.name;
  }
  magic.asking = true;
  void (async () => {
    try {
      const child = Bun.spawn(argv, { stdout: "pipe", stderr: "ignore", stdin: "ignore", windowsHide: true, timeout: 5000 });
      const out = await new Response(child.stdout).text();
      await child.exited;
      magic = { at: Date.now(), name: readTailscaleName(out) ?? magic.name };
    } catch {
      magic = { at: Date.now(), name: magic.name };
    }
  })();
  return magic.name;
}

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const sameText = (a: string, b: string) => {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
};

const STYLE = `<style>
:root{--bg:#f4f4f5;--card:#fff;--line:#e2e2e7;--text:#18181b;--muted:#5d5d67;--ok:#177a41;--bad:#c9323e;--warn:#9a6400;--ink:#18181b;--on:#fff}
@media(prefers-color-scheme:dark){:root{--bg:#0e0e10;--card:#18181b;--line:#2a2a31;--text:#ececef;--muted:#a3a3ad;--ok:#4cb873;--bad:#ea6b74;--warn:#dcab4c;--ink:#ececef;--on:#141416}}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}body{margin:0 auto;background:var(--bg);color:var(--text);font:16px/1.4 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;padding:24px 16px;max-width:560px;min-height:100dvh;display:flex;flex-direction:column;justify-content:center}
h1{font-size:24px;line-height:32px;margin:0 4px}p.sub{color:var(--muted);margin:4px 4px 24px;font-size:14px;line-height:20px}
.card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:16px;animation:rise .36s cubic-bezier(.2,.8,.2,1) backwards}.t{font-weight:600;overflow-wrap:anywhere}.m{color:var(--muted);font-size:14px;line-height:20px;margin-top:4px}
.row{display:flex;gap:8px;margin-top:12px}.failed{color:var(--bad)}.failed:empty{display:none}
button{flex:1;font:inherit;font-weight:600;min-height:48px;border-radius:12px;border:1px solid var(--line);background:var(--bg);color:var(--text);transition:transform .2s,opacity .2s}button:active{transform:scale(.97);opacity:.85}button.go{background:var(--ink);color:var(--on);border-color:var(--ink)}
input{flex:1;min-width:0;font:inherit;font-size:20px;font-weight:600;text-align:center;min-height:56px;border-radius:12px;border:1px solid var(--line);background:var(--bg);color:var(--text);padding:0 12px;letter-spacing:.12em;text-transform:uppercase}input:focus{outline:none;border-color:var(--muted)}
@keyframes rise{from{opacity:0;transform:translateY(10px)}}@media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
</style>`;
const HEAD = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>Switchyard</title>${STYLE}</head>`;

const PAIR_PAGE = `${HEAD}<body><h1>Switchyard</h1><p class="sub">Pair this phone with your computer.</p>
<div class="card"><div class="t">Pairing code</div><div class="m">On your computer, open Switchyard, go to Settings, Phone, and choose Pair a phone. Type the code shown there.</div>
<div class="row"><input id="code" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX" aria-label="Pairing code"></div>
<div class="row"><button class="go" id="go">Pair</button></div><div class="m failed" id="err"></div>
<div class="m" id="again" hidden>This phone has to be paired again: Switchyard now also keeps a key on the phone itself. Make a new code on the computer.</div></div>
<p class="sub" style="text-align:center;margin-top:20px"><a href="/app.apk" style="color:inherit">Get the Android app</a> &nbsp;·&nbsp; <a id="inapp" href="#" style="color:inherit">Open in the app</a></p>
<script>
const input=document.getElementById("code"),err=document.getElementById("err");
async function pair(){err.textContent="";const r=await fetch("/api/pair",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({code:input.value,device:window.SwitchyardApp&&typeof SwitchyardApp.device==="function"?SwitchyardApp.device():undefined})}).catch(()=>null);
if(r&&r.ok){if(keep((await r.json().catch(()=>({}))).key)){location.replace("/");return}err.textContent="This browser could not keep the pairing. Turn off private browsing, then pair again.";return}err.textContent=r?(await r.json().catch(()=>({}))).error||"That did not work.":"Not reachable."}
// The pairing's second key: kept for this page's own address, and by the app for its own calls.
function keep(k){if(typeof k!=="string"||!k)return false;if(window.SwitchyardApp&&typeof SwitchyardApp.paired==="function")SwitchyardApp.paired(k);try{localStorage.setItem("switchyard_key",k);return localStorage.getItem("switchyard_key")===k}catch(e){return false}}
if(new URLSearchParams(location.search).has("again"))document.getElementById("again").hidden=false;
document.getElementById("go").onclick=pair;input.addEventListener("keydown",e=>{if(e.key==="Enter")pair()});
// Hands this computer's address, and the code if the link carried one, to the installed app, so neither has to be typed there.
const inapp=document.getElementById("inapp");if(window.SwitchyardApp)inapp.previousSibling.remove(),inapp.remove();else inapp.href="switchyard://connect?server="+encodeURIComponent(location.origin)+location.hash;
// A pairing link carries the code after the #. It may arrive while this page is already open (the app is handed the link), so both cases are handled.
function fromLink(){if(location.hash.length>1){input.value=decodeURIComponent(location.hash.slice(1));history.replaceState(null,"","/pair");pair();return true}return false}
addEventListener("hashchange",fromLink);if(!fromLink())input.focus();
</script></body></html>`;

/** Where an Android app built from source is kept for the phone to download. */
export const APK_PATH = join(HOME, "mobile", "Switchyard.apk");
/**
 * The Android app this computer can give a phone. An installed Switchyard carries it beside the
 * daemon; run from source, it is the one tools/build-mobile.ps1 left in the home folder. Either
 * way it was built from this source, so its version is the one noted in mobile/version.json.
 */
export function androidApp(beside = compiled ? dirname(process.execPath) : "", built = APK_PATH): { path: string; version: string; code: number } | undefined {
  // An installer built where there is no Android SDK carries an empty file in the app's place.
  const present = (path: string) => { try { return statSync(path).size > 0; } catch { return false; } };
  const path = [beside && join(beside, "Switchyard.apk"), built].find((candidate) => candidate && present(candidate));
  return path ? { path, version: SHELL.version, code: SHELL.code } : undefined;
}
/** The first version of the Android app that opens switchyard:// links. */
const APP_LINKS_SINCE = 1400;
const FINISHED = new Set(["done", "failed", "cancelled", "interrupted"]);
const short = (text: unknown, max: number) => String(text ?? "").slice(0, max);
const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;
// Windows can spell one folder two ways (RUNNER~1 and runneradmin); the folder's real name settles it.
const realName = (path: string) => {
  try {
    return path ? realpathSync.native(path) : path;
  } catch {
    return path;
  }
};
/**
 * The key a folder is compared by, kept for half a minute: a phone asks for its state every few
 * seconds, and each answer compares every task's folder, which would ask the disk each time.
 */
const PATH_KEY_MS = 30_000;
const pathKeys = new Map<string, { at: number; key: string }>();
const pathKey = (path: string) => {
  const now = Date.now();
  const kept = pathKeys.get(path);
  if (kept && now - kept.at < PATH_KEY_MS) return kept.key;
  const key = realName(path).replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
  if (pathKeys.size >= 2000) pathKeys.clear();
  pathKeys.set(path, { at: now, key });
  return key;
};
class Conflict extends Error {}
/** What an option of a permission request does, as the phone's rules see it: anything not plainly a no or a single yes counts as standing. */
const answerOf = (kind: string | undefined): PhoneAnswer => (kind?.startsWith("reject") ? "deny" : kind === "allow_once" ? "once" : "standing");

// ---- seeing and deciding ----
/** How many lines of one file's changes go to the phone at once; the page says so and asks for the next ones. */
const DIFF_PAGE = 2000;
/** A diff longer than this is cut before it is read into files; the page says so. */
const DIFF_CHARS = 4_000_000;
/** How many entries of a task's conversation, and how many tasks of the list, go to the phone at once. */
const LOG_PAGE = 60;
const TASK_PAGE = 30;
const TASK_STATES = ["active", "waiting", "done", "failed", "stopped"];
/** How a stop of every agent pressed on a phone begins its reason: a phone lifts only such a stop. */
const PHONE_STOP = "From the phone";
/** A task's changes as the phone reads them: from its isolated copy (git), from the diff its report kept, or from the edits its agent reported. */
interface ChangeSet { source: "copy" | "report" | "edits" | "none"; files: ChangedFile[]; cut?: boolean; /** Tells one list of files from the next, so a file asked for by its place is never another file by then. */ stamp: string }
/** How long a phone waits before it may have the limits read, or newer versions looked for, once more. */
const AGAIN_MS = 60_000;
/** A whole number that is not negative, from the address; undefined when it was not given. Anything else is refused. */
function wholeNumber(query: URLSearchParams, name: string): number | undefined {
  const given = query.get(name);
  if (given === null) return undefined;
  const n = Number(given);
  if (given.trim() === "" || !Number.isInteger(n) || n < 0) throw new Error(`"${name}" has to be a whole number.`);
  return n;
}
// ---- end of seeing and deciding ----

/** What the phone is shown besides the tasks. Supplied by the daemon. */
export interface RemoteSources {
  live: () => LiveAgent[];
  usage: () => UsageSnapshot[];
  alerts: () => Alert[];
  digest: (date?: string) => Promise<Digest>;
  /** Continues a session started elsewhere that a usage limit stopped, as a Switchyard task. */
  resumeOutside?: (liveId: string) => Task;
  /** Continues a session started elsewhere (in Zed or a terminal) with a message, as a Switchyard task. */
  continueOutside?: (liveId: string, message: string) => Task;
  /** The project's name as the user knows it. */
  label?: (root: string, folder?: string) => string;
  plans?: () => Plan[];
  planAction?: (id: string, action: "apply" | "discard" | "stop") => Promise<unknown>;
  schedules?: () => Schedule[];
  runSchedule?: (id: string) => Task;
  setSchedule?: (id: string, enabled: boolean) => void;
  /** Asks an agent to break a goal into steps. Takes as long as the agent needs to read the project. */
  draftPlan?: (goal: string, cwd: string, agent?: string) => Promise<StepDraft[]>;
  startPlan?: (input: { goal: string; cwd: string; steps: StepDraft[] }) => Promise<Plan>;
  addSchedule?: (schedule: Record<string, unknown>) => Schedule;
  removeSchedule?: (id: string) => void;
  collisions?: () => Collision[];
  // ---- coordination (src/coord.ts): who works on each project, their claims and messages ----
  coord?: () => { mode?: string; projects: { root: string; name: string; peers: { id: string; tool: string; title: string; state?: string; activity?: string; files?: string[]; isolated?: boolean; lastAt?: number; claims: { id: string; shown: string; reason?: string; until: number }[] }[]; conflicts: { file: string; agents: string[]; titles: string[]; kind: string }[]; messages: { at: number; fromName: string; toName: string; text: string; system?: boolean }[] }[] };
  coordPost?: (to: string, message: string, project: string) => unknown;
  coordClear?: (id: string) => boolean;
  // ---- end coordination ----
  // ---- toolchain (src/toolchain.ts): the phone's compact Versions card ----
  toolchain?: () => { auto: boolean; checkedAt?: number; tools: { id: string; label: string; current?: string; latest?: string; state: string; detail?: string }[] };
  /** Not used: updates are started at the computer (/api/toolchain/update says so). Kept while the daemon still passes it. */
  updateAll?: () => Promise<unknown>;
  // ---- end toolchain ----
  /** Agents the user asked to be told about. */
  watches?: () => string[];
  setWatch?: (id: string, on: boolean) => void;
  /** Sends a test notification the way real ones go. */
  /** Sends a test notification; true when it reached the phone's app or ntfy took it. */
  notifyTest?: () => Promise<boolean>;
  /** Past conversations with agents that match the words given. */
  sessions?: (query: string) => { id: string; provider: string; title: string; project: string; turns: number; lastAt: number; match?: string }[];
  /** Sleep and wake (src/power.ts): what the phone keeps to wake this computer, and putting it to sleep. */
  power?: {
    wake: () => Promise<PhoneWake>;
    /** Throws a PowerError marked `refused` when work would be cut off and `force` is not set. */
    sleep: (options: { delaySeconds?: unknown; force?: unknown }) => { at: number };
  };
  // ---- stopping and dismissing agents Switchyard did not start ----
  /** Ends a session started elsewhere (a sub-agent: its session), after making sure the process is that session's own. */
  stopOutside?: (id: string) => Promise<{ stopped: true; id: string; session: string }>;
  /** Ends one command a session started elsewhere is running. */
  stopWait?: (id: string, waitId: string) => Promise<{ stopped: number }>;
  /** Takes a waiting session off the map until it is busy again, or puts it back. */
  dismissOutside?: (id: string, on: boolean) => unknown;
  /** What one of Switchyard's tasks is waiting on. */
  taskWaits?: (id: string) => Wait[];
  // ---- policy: a question about a tool a task wants to use (src/policygate.ts), shaped like a permission request ----
  toolAsk?: (taskId: string) => Task["pendingPermission"];
  answerToolAsk?: (askId: string, option: string) => void;
  // ---- end policy ----
  /** The settings a phone sees, after the changes it asks for, when it asks for any. */
  settings?: (changes?: SettingChange[], by?: string) => SettingsView;
  /** Finished tasks' reports (src/report.ts): the phone reads them and may ask for one to be made again. */
  reports?: Pick<Reports, "read" | "file" | "regenerate" | "sessions">;
  // ---- giving and steering work ----
  /** What agents have asked the user and still wait for (src/toolbox/misc.ts, class Asks). */
  asks?: () => Ask[];
  answerAsk?: (id: string, answer: string) => unknown;
  /** Runs a plan's failed or unmerged step again. */
  retryStep?: (planId: string, stepId: string) => Promise<unknown>;
  /** Changes a schedule. What the scheduler keeps track of, and what starts it when that is an event, stay as they are. */
  changeSchedule?: (id: string, fields: Partial<Schedule>) => void;
  /** The voice assistant, for what is typed to her on the phone (src/phone-voice.ts holds her to what a phone may do). */
  voice?: () => Pick<PhoneVoice, "view" | "command" | "confirm">;
  // ---- end of giving and steering work ----
  // ---- seeing and deciding ----
  /** The stop of every agent (the kill switch): whether it is pressed, and pressing or lifting it. */
  frozen?: () => { since: number; reason: string } | undefined;
  freeze?: (on: boolean, reason: string) => void;
  /** Reads every agent's limits again. */
  refreshUsage?: () => Promise<unknown>;
  /** Where the tokens went in the last days, by day and by project. */
  insights?: () => Pick<Insights, "days" | "projects"> & { scanning?: boolean; scannedAt?: number };
  /** How each agent did with each kind of work (src/stats.ts). */
  stats?: () => Pick<RoutingStats, "cells" | "sample">;
  /** One earlier conversation, with what the user typed in it. */
  session?: (id: string) => Pick<Conversation, "id" | "provider" | "project" | "startedAt" | "lastAt" | "prompts" | "tokens" | "delegated"> | undefined;
  /** Looks for newer versions of the agents' software. */
  checkVersions?: () => Promise<unknown>;
  /** What agents keep open on the computer: their browsers and the servers they started. */
  computer?: () => { browsers: { label: string; lastAction?: string }[]; servers: { name: string; url: string }[] };
  // ---- end of seeing and deciding ----
}

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
/** When a schedule runs, in words. */
const rhythm = (s: Schedule) => (s.trigger ? describeTrigger(s.trigger) : s.every === "hours" ? `Every ${s.hours === 1 ? "hour" : `${s.hours} hours`}`
  : `${s.every === "day" ? "Every day" : s.every === "weekdays" ? "Monday to Friday" : `Every ${DAYS[s.weekday]}`} at ${s.time}`);
const DAY_MS = 86_400_000;
const RHYTHMS = ["day", "weekdays", "week", "hours"] as const;
/** Where a step a plan depends on stands in the list: the planner names them "s1", "s2"…, and -1 is none. */
const stepIndex = (step: unknown) => (typeof step === "number" ? step : /^s(\d+)$/.test(String(step)) ? Number(String(step).slice(1)) - 1 : -1);
/** A file as the last two parts of its path: enough to recognise it, without the folders above. */
const fileName = (path: string) => path.split(/[\\/]/).filter(Boolean).slice(-2).join("/");

/** The repository a task belongs to. */
const taskRoot = (task: { projectRoot?: string; worktree?: { repo: string }; cwd: string }) => projectRoot(task.projectRoot ?? task.worktree?.repo ?? task.cwd);

const ACTIVE = new Set(["queued", "scheduled", "running", "needs_approval", "paused"]);
/**
 * The headers a page of ours is sent with. Its policy names the page's own script and style blocks
 * by their hashes, so nothing else runs: not a script that found its way into the page, not one
 * from anywhere else. (Style attributes stay allowed: the page sets widths and colours with them,
 * and a style cannot run code.)
 */
export function pageHeaders(html: string): Record<string, string> {
  const hashes = (tag: string) => [...html.matchAll(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, "g"))].map((found) => `'sha256-${createHash("sha256").update(found[1]!).digest("base64")}'`);
  const scripts = hashes("script");
  const styles = hashes("style");
  const policy = [
    "default-src 'none'",
    `script-src ${scripts.length ? scripts.join(" ") : "'none'"}`,
    `style-src ${styles.length ? styles.join(" ") : "'none'"}`,
    "style-src-attr 'unsafe-inline'",
    "connect-src 'self'",
    "img-src 'self' data: blob:",
    "form-action 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
  return { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-frame-options": "DENY", "x-content-type-options": "nosniff", "content-security-policy": policy };
}
/**
 * The policy a report's files are served with. A report holds what agents wrote, so it is a document
 * and nothing more: no script, no form that sends anything anywhere, no base that turns its links
 * elsewhere, never inside another page. The sandbox (with nothing allowed) gives it an origin of its
 * own as well, so even a way around the rest could not act as the phone's page. Its links still work:
 * following one is the page's own navigation, which a sandbox leaves alone.
 */
export const REPORT_POLICY = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'; sandbox";
const MOBILE_HEADERS = pageHeaders(MOBILE);
const PAIR_HEADERS = pageHeaders(PAIR_PAGE);
const DAY = 86_400_000;
/** A phone's last use is written down at most this often, not on every request. */
const SEEN_EVERY_MS = 10 * 60_000;
/** How old a phone's cookie may get before it is given again with a fresh lifetime. */
const COOKIE_RENEW_MS = DAY;

/** A short name for a phone, from what its browser says about itself. */
export function deviceName(userAgent: string, app?: boolean): string {
  const ua = userAgent || "";
  const model = ua.match(/Android [\d.]+; ([^;)]+?)(?: Build|\))/)?.[1]?.trim();
  const system = /iPhone|iPad/.test(ua) ? "iPhone" : /Android/.test(ua) ? "Android" : /Windows/.test(ua) ? "Windows" : /Mac OS/.test(ua) ? "Mac" : "Phone";
  const browser = app ? "Switchyard app" : /EdgA?\//.test(ua) ? "Edge" : /SamsungBrowser/.test(ua) ? "Samsung Internet" : /Firefox|FxiOS/.test(ua) ? "Firefox" : /CriOS|Chrome/.test(ua) ? "Chrome" : /Safari/.test(ua) ? "Safari" : "browser";
  return `${model && model !== "K" ? model : system} · ${browser}`.slice(0, 60);
}

/** The first version of the Android app that shows notifications itself, through /api/events. */
export const NATIVE_NOTIFICATIONS_SINCE = 1500;
/** How long a missed event is still worth a notification when a phone reconnects. */
const CATCH_UP_MS = 2 * 3_600_000;
/** A stream that says nothing for this long is sent a comment, so the phone can tell a quiet computer from a lost one. */
const BEAT_MS = 45_000;
/** Small changes (an agent's latest step) reach the phone's widgets at most this often; anything that needs the user goes at once. */
const QUIET_CHANGE_MS = 30_000;
/**
 * The most a phone's event stream is sent while the phone gives no sign that it is there (a request
 * of its own). Bun takes whatever a response stream is given at once and keeps it itself until the
 * phone reads it, so the stream's desiredSize and the server's idle time never say that a phone
 * stopped reading (measured on Bun 1.3.14: a reader that never read had 75 MB kept for it within
 * 20 s, with desiredSize at its highest throughout). A phone whose app Android froze would have
 * hours of glances kept for it. Past this much the stream is ended and its connection cut; a phone
 * that is still there reconnects at once and catches up from the feed.
 */
export const STREAM_UNREAD_BYTES = 1_000_000;
/** How long an ended stream's connection may stay quiet before it is cut, which frees what Bun kept for it. */
const CUT_SECONDS = 2;

/** Something worth a notification on the phone. Kept briefly, so a phone that was away can catch up. */
export interface PhoneEvent {
  /** Increases with every event, across restarts (it starts from the clock). */
  seq: number;
  at: number;
  kind: "approval" | "finished" | "failed" | "loop" | "plan" | "alert" | "app" | "test";
  title: string;
  body: string;
  taskId?: string;
  /**
   * The permission request an approval is for, so the phone can answer exactly that one. Sent only
   * when the request's words are shown whole (askWords): an app before 0.22.2 offers Allow for any
   * approval that carries it, without showing what will run.
   */
  askId?: string;
  /** The request's id whatever its length, for Deny and to tell one request's notification from another's. */
  request?: string;
  /** What will run: the command, the file, the tool's arguments, as the desktop shows them (askWords). */
  command?: string;
  /** True when the title and `command` are the request's own words, uncut and short enough to read in a notification. */
  whole?: boolean;
  /** The task's own title, for an approval, whose title names the agent. */
  task?: string;
  planId?: string;
  alert?: Alert["kind"];
  /** Delivered through ntfy as well (from before 0.20.1, when it was not noted for which phones). */
  pushed?: boolean;
  /** The phones ntfy carried it for: they had not said they showed it. Those skip it when they catch up. */
  pushedTo?: string[];
}

/** What the phone's widgets and its status notification show: everything at a glance, small and ready to draw. */
export interface Glance {
  at: number;
  counts: { working: number; needsYou: number; asks: number; queued: number; doneToday: number; failedToday: number; review: number; live: number };
  /** Everything waiting for the user, most urgent first. */
  /**
   * `hidden`: its words are left out (Settings, Notifications, Hide what it is about, on the phone).
   * A permission request then comes without its id, and the widgets offer no Allow for it: nobody
   * should allow what they cannot read.
   */
  /**
   * For a permission request (type "ask"): `detail` is its task's title, `command` what will run,
   * `request` its id, `whole` as in PhoneEvent, and `askId` only when `whole` (as in PhoneEvent).
   */
  /**
   * `free`, for work stopped by a limit (type "limit" or "session"): continuing it lets its agent act
   * without asking (permissions "allow"), so the phone asks to be unlocked before it does.
   */
  needs: { type: "ask" | "review" | "limit" | "plan" | "collision" | "session"; id: string; title: string; detail: string; agent?: string; project?: string; askId?: string; request?: string; command?: string; whole?: boolean; at?: number; hidden?: boolean; free?: boolean }[];
  working: { id: string; source: "task" | "live"; title: string; agent: string; project: string; activity?: string; status: string; startedAt?: number; tokens?: number; isolated?: boolean }[];
  recent: { id: string; title: string; agent: string; project: string; status: string; endedAt?: number; review: boolean; check?: string }[];
  usage: { provider: string; label: string; status: string; windows: { label: string; used: number; resetsAt?: number; exhaustsAt?: number }[] }[];
  plans: { id: string; goal: string; state: string; project: string; done: number; total: number; running: number }[];
  schedules: { id: string; name: string; when: string; project: string; enabled: boolean; nextRunAt?: number; lastRunAt?: number }[];
  today: { sessions: number; tasks: number; commits: number; tokens: number; projects: { name: string; tasks: number; commits: number; tokens: number; sessions: number }[] };
  alerts: { title: string; body: string; at: number; kind: string }[];
  /** True when titles and results are left out, by the same rule as the phone's notifications. */
  hidden?: boolean;
  /** True when a permission request is told on the phone now, by the computer's rules for notifications. */
  askAlerts?: boolean;
}

/** The most of a permission request's title the phone's notifications and widgets carry. */
const ASK_TITLE_MAX = 200;
/** The most of what a request will run that they carry, in characters and in lines. */
const ASK_COMMAND_MAX = 600;
const ASK_LINES_MAX = 12;

/**
 * A permission request's words as the phone's notifications and widgets get them: the title, and
 * what will run (`command`), redacted as a task's steps are for the phone. `whole` says both are
 * the request's own words, uncut and short enough to be read in full in a notification; only then
 * may the phone offer Allow outside its page. A detail the agent's own side already cut (it ends
 * in "…") or that leaves out some of the request's arguments (`complete` false, permissionDetail
 * in src/hub.ts), one with a secret taken out, one too long, or one with characters that change
 * how it reads (HIDDEN_MARKS), is not whole: the page shows the rest.
 */
export function askWords(title: string, detail: string | undefined, complete?: boolean): { title: string; command?: string; whole: boolean } {
  const text = detail?.trim() ?? "";
  const clean = text ? redact(text) : "";
  const whole = complete !== false && !HIDDEN_MARKS.test(title) && !HIDDEN_MARKS.test(text)
    && title.length <= ASK_TITLE_MAX && clean === text && !text.endsWith("…") && text.length <= ASK_COMMAND_MAX && text.split("\n").length <= ASK_LINES_MAX;
  return { title: short(title, ASK_TITLE_MAX), command: clean ? short(clean, ASK_COMMAND_MAX) : undefined, whole };
}

/**
 * The parts of an approval event that name the request: its title as the body, what will run, and
 * its id. The id that older apps answer Allow with (`askId`) only when the words are whole.
 */
export function approvalWords(id: string | undefined, title: string, detail: string | undefined, complete?: boolean): Pick<PhoneEvent, "body" | "askId" | "request" | "command" | "whole"> {
  const words = askWords(title, detail, complete);
  return { body: words.title, request: id, askId: id && words.whole ? id : undefined, command: words.command, whole: words.whole };
}

/** A few named character references a link may be spelled with, besides numbered ones. */
const NAMED: Record<string, string> = { amp: "&", colon: ":", sol: "/", period: ".", quot: '"', apos: "'", lt: "<", gt: ">", tab: "\t", newline: "\n", nbsp: " ", num: "#", quest: "?", commat: "@", lsqb: "[", rsqb: "]" };
const unescaped = (value: string) => value
  .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => String.fromCodePoint(Math.min(parseInt(hex, 16), 0x10ffff)))
  .replace(/&#(\d+);?/g, (_, dec: string) => String.fromCodePoint(Math.min(Number(dec), 0x10ffff)))
  .replace(/&([a-z]+);/gi, (found, name: string) => NAMED[name.toLowerCase()] ?? found);

/** True when a link, as a browser reads it, leads to one of these hosts (any port, http or https), or might. */
function leadsTo(value: string, hosts: Set<string>): boolean {
  const spaced = unescaped(value);
  // A browser takes tabs and line breaks out of an address before it reads it, written as they are
  // or as character references (&#10;, &Tab;): an address split by one is read here both ways.
  const text = `${spaced} ${spaced.replace(/[\t\n\r]/g, "")}`;
  // Every spelling a browser accepts is read as it would read it: a number for an address, a host in capitals.
  for (const part of text.split(/[\s,]+/)) {
    try {
      const url = new URL(part, "http://report.invalid/");
      if (hosts.has(url.hostname.toLowerCase().replace(/\.$/, ""))) return true;
    } catch {
      // not an address
    }
  }
  // And whatever names one of them in a way not read above is taken away all the same.
  const lower = text.toLowerCase();
  return [...hosts].some((host) => lower.includes(host));
}

/**
 * A report's page as it is served to the phone, without links to this computer's own Tailscale
 * address on another port. The phone's pairing cookie is not tied to a port, so a page another
 * program serves on this address (an agent's dev server, a tool listening on every address) would
 * receive it when the phone followed such a link from the report. The link's text stays, as text;
 * a refresh that would go there is left out.
 */
export function withoutOwnLinks(html: string, hosts: string[]): string {
  const own = new Set(hosts.filter(Boolean).map((host) => host.toLowerCase().replace(/\.$/, "")));
  if (!own.size) return html;
  return html
    .replace(/<meta\b[^>]*>/gi, (tag) => (/http-equiv\s*=\s*["']?\s*refresh/i.test(unescaped(tag)) && leadsTo(tag, own) ? "" : tag))
    .replace(/([\s/"'])(href|src|srcset|action|formaction|ping|poster|data|background|cite|xlink:href|to|from|values)(\s*=\s*)("[^"]*"|'[^']*'|[^\s"'=<>`]+)/gi, (whole, space: string, _name, _eq, value: string) => {
      const inner = value.startsWith('"') || value.startsWith("'") ? value.slice(1, -1) : value;
      return leadsTo(inner, own) ? space : whole;
    });
}

export { onLocalDrive };

/** The words for a path that is not on this computer's own drives. */
const NOT_LOCAL = "From the phone only folders on this computer's own drives can be used.";

/**
 * Why a page the phone names may not be photographed for a task, or "" when it may. A picture
 * leaves the computer, so the phone names only what is the task's own: a page on this computer
 * (localhost), the project's preview address, or a file inside the task's folder, judged by where
 * it really is, so a link or a junction in the folder cannot lead out of it. Anything else the
 * computer can reach (another machine on the network, a page signed in elsewhere) is not for a phone.
 */
export function phoneCaptureRefused(target: string, cwd: string, preview?: string): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) && !/^[a-z]:[\\/]/i.test(target)) {
    let url: URL;
    try {
      url = new URL(target);
    } catch {
      return "That address cannot be read.";
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return "Give a web address (http or https), or a file inside the task's folder.";
    if (OWN_HOSTS.has(url.hostname.toLowerCase())) return "";
    try {
      if (preview && /^https?:\/\//i.test(preview) && new URL(preview).origin === url.origin) return "";
    } catch {
      // a preview that is not an address is a file, and names no other page
    }
    return "From the phone only pages on this computer (localhost) or the project's preview address can be photographed.";
  }
  // A name inside the task's folder, or a full path on a local drive; never a network or device path.
  if (/^[\\/][\\/?]/.test(target) || (/^[a-z]:/i.test(target) && !onLocalDrive(target))) return "That file is not in the task's folder.";
  const file = resolve(cwd, target);
  if (!onLocalDrive(file) || !onLocalDrive(cwd)) return "That file is not in the task's folder.";
  let real: string, folder: string;
  try {
    real = realpathSync.native(file);
    folder = realpathSync.native(cwd);
  } catch {
    return "That file is not in the task's folder.";
  }
  const a = real.toLowerCase(), b = folder.toLowerCase().replace(/[\\/]+$/, "");
  return a === b || a.startsWith(`${b}\\`) || a.startsWith(`${b}/`) ? "" : "That file is not in the task's folder.";
}

/** What each kind of thing waiting is called when its words are hidden. */
const HIDDEN_NEED: Record<Glance["needs"][number]["type"], string> = {
  ask: "An agent needs your approval", review: "Work is ready to review", limit: "A task stopped at its limit", plan: "A plan needs a look", collision: "Two agents in one file", session: "A session stopped at its limit",
};
const OPEN_TO_SEE = "Open Switchyard to see it.";

/**
 * The glance without what it is about: for a home screen others can see. Titles, activities, what
 * an agent asks, plans' goals, schedules' names and alerts go; counts, agents and projects stay.
 */
export function hideGlance(glance: Glance): Glance {
  return {
    ...glance,
    hidden: true,
    needs: glance.needs.map((need) => ({ ...need, title: HIDDEN_NEED[need.type], detail: OPEN_TO_SEE, askId: undefined, request: undefined, command: undefined, whole: undefined, hidden: true })),
    working: glance.working.map((work) => ({ ...work, title: "A task", activity: undefined })),
    recent: glance.recent.map((done) => ({ ...done, title: "A task", check: undefined })),
    plans: glance.plans.map((plan) => ({ ...plan, goal: "A plan" })),
    schedules: glance.schedules.map((schedule) => ({ ...schedule, name: "A schedule" })),
    alerts: glance.alerts.map((alert) => ({ ...alert, title: "Something needs a look", body: OPEN_TO_SEE })),
  };
}

interface Stream {
  hash: string;
  /** The paired phone listening (its id in the list of phones). */
  phone?: string;
  /** Bytes sent since the phone last made a request of its own (STREAM_UNREAD_BYTES). */
  unread?: number;
  send: (text: string) => void;
  close: () => void;
}

interface Session {
  /** Names the device in the list on the computer; not secret. */
  id?: string;
  hash: string;
  createdAt: number;
  /** When it last used the page. A phone unused for `device_days` has to be paired again. */
  lastSeen?: number;
  name?: string;
  /** The version code of the Android app this phone uses, when it uses the app and not a browser. */
  app?: number;
  /** The newest app version this phone was sent a notification about. */
  told?: number;
  /** When its cookie was last given a lifetime (Max-Age), at pairing and on each renewal. */
  cookieAt?: number;
  /** A hash of the second key the phone's page or app sends with each call (KEY_HEADER). A pairing from before 0.23.2 has none and is paired again. */
  key?: string;
  /** A hash of the name the Android app gave itself when pairing: pairing the same phone again replaces this pairing. */
  device?: string;
  /** The app came from Google Play, which updates it: it is never told of the computer's copy. */
  store?: boolean;
  /**
   * The tailnet address it last came from. Tailscale gives each device one address, so a browser
   * pairing and an app pairing coming from the same address are the same phone.
   */
  address?: string;
}

export class Remote {
  private server?: ReturnType<typeof Bun.serve>;
  private sessions: Session[] = [];
  private pairing?: { code: string; expiresAt: number; attempts: number };
  /** Wrong pairing codes per address of the tailnet, so one device cannot use up the code for the phone it was made for. */
  private guesses = new Map<string, { count: number; since: number }>();
  /** Plans being drafted for a phone. Drafting outlasts what a phone keeps a request open for, so the phone asks again until it is ready. */
  private drafts = new Map<string, { goal: string; cwd: string; at: number; steps?: StepDraft[]; error?: string }>();
  /** Address of the page, or the reason it is not being served. */
  status: { url?: string; reason?: string } = { reason: "Turned off." };
  /** Recent events, for a phone that reconnects after missing some. */
  private feed: PhoneEvent[] = [];
  private seq = Date.now();
  /** Phones listening right now through /api/events. */
  private streams = new Set<Stream>();
  /** Which phones said they showed each event, and the senders waiting to hear that from all of them. */
  private seen = new Map<number, Set<string>>();
  private waiting = new Map<number, () => void>();
  /** Writes the feed to disk a moment after it changed. */
  private feedTimer?: ReturnType<typeof setTimeout>;
  /** When the write waiting in feedTimer happens. */
  private feedDue = 0;
  /** What the listening phones were last sent, to send again only when it changed. */
  private sent = { full: "", urgent: "", at: 0 };
  /** The day's totals, which take a while to read (git logs), so they are kept for a minute. */
  private day?: { at: number; totals: Glance["today"] };
  private reading = false;
  /** The settings the page was last started with. */
  private config?: Config;
  /** The address it is served on, to notice when Tailscale gives the computer another. */
  private served?: string;
  /** A picture of the screen being taken, one at a time: whoever asks meanwhile gets the same file (undefined when it failed). */
  private screening?: Promise<string | undefined>;
  /** Takes the picture; a test puts a stand-in here. */
  private capture: (out: string) => Promise<boolean> = captureScreen;
  // ---- seeing and deciding ----
  /** The changes of the tasks last looked at, kept briefly: a phone asks for one file after another. */
  private changeSets = new Map<string, { key: string; at: number; set: ChangeSet }>();
  /** When the limits were last read again for a phone, so a phone cannot have them read without pause. */
  private usageReadAt = 0;
  /** The same, for looking for newer versions. */
  private versionsCheckedAt = 0;
  // ---- end of seeing and deciding ----

  constructor(
    private hub: Hub,
    private sources: RemoteSources = { live: () => [], usage: () => [], alerts: () => [], digest: async () => ({ date: "", projects: [], totals: { sessions: 0, tasks: 0, commits: 0, tokens: 0 } }) },
  ) {
    const stored = readJson<{ sessions?: Session[] }>(SESSIONS_PATH, {});
    this.sessions = Array.isArray(stored.sessions) ? stored.sessions.filter((s) => typeof s?.hash === "string") : [];
    // Pairings from before phones were listed get a name and an id of their own.
    for (const session of this.sessions) {
      session.id ??= randomBytes(6).toString("hex");
      session.lastSeen ??= session.createdAt;
      session.name ??= session.app ? "Android · Switchyard app" : "Phone";
    }
    // What happened before a restart, for a phone that reconnects after it: only what is still worth a notification.
    const kept = readJson<{ feed?: PhoneEvent[] }>(FEED_PATH, {});
    this.feed = (Array.isArray(kept.feed) ? kept.feed : [])
      .filter((event) => Number.isFinite(event?.seq) && Number.isFinite(event?.at) && typeof event.title === "string" && Date.now() - event.at < CATCH_UP_MS)
      .slice(-FEED_KEPT);
    // Numbers go on rising across restarts, so a phone's "after" still means what it meant.
    this.seq = Math.max(this.seq, ...this.feed.map((event) => event.seq));
  }

  /**
   * Writes the feed to disk within `ms`, once, however often it changed meanwhile. A write already
   * due sooner is kept: starting the wait again with every event would put the write off for as
   * long as events kept coming, and a steady stream of them would never reach the disk.
   */
  private saveFeedSoon(ms = 2000): void {
    const due = Date.now() + ms;
    if (this.feedTimer && this.feedDue <= due) return;
    if (this.feedTimer) clearTimeout(this.feedTimer);
    this.feedDue = due;
    this.feedTimer = setTimeout(() => this.saveFeed(), ms);
    (this.feedTimer as { unref?: () => void }).unref?.();
  }

  private saveFeed(): void {
    if (this.feedTimer) clearTimeout(this.feedTimer);
    this.feedTimer = undefined;
    this.feedDue = 0;
    // It holds titles of tasks: for this user only, like the pairings.
    writeJson(FEED_PATH, { feed: this.feed.slice(-FEED_KEPT) }, { mode: 0o600 });
  }

  private save(): void {
    writeJson(SESSIONS_PATH, { sessions: this.sessions }, { mode: 0o600 });
  }

  /** How long an unused phone stays paired. */
  private get lifetimeMs(): number {
    return (this.config?.remote.device_days ?? 30) * DAY;
  }

  /** Forgets phones that have not been used for too long. */
  private expire(): void {
    const before = this.sessions.length;
    this.sessions = this.sessions.filter((session) => Date.now() - (session.lastSeen ?? session.createdAt) < this.lifetimeMs);
    if (this.sessions.length !== before) {
      this.save();
      this.closeStrangers();
    }
  }

  /** The paired phones, for the list on the computer. */
  devices(): { id: string; name: string; createdAt: number; lastSeen: number; app: boolean; expiresAt: number }[] {
    this.expire();
    return this.sessions.map((session) => ({
      id: session.id!, name: session.name ?? "Phone", createdAt: session.createdAt, lastSeen: session.lastSeen ?? session.createdAt,
      app: Boolean(session.app), expiresAt: (session.lastSeen ?? session.createdAt) + this.lifetimeMs,
    }));
  }

  /** Forgets one phone, chosen on the computer. */
  forgetDevice(id: string): void {
    const before = this.sessions.length;
    this.sessions = this.sessions.filter((session) => session.id !== id);
    if (this.sessions.length === before) throw new Error("That phone is not paired any more.");
    this.save();
    this.closeStrangers();
  }

  /** Ends every open connection of a phone that is no longer paired: forgetting it takes effect at once. */
  private closeStrangers(): void {
    for (const stream of [...this.streams]) if (!this.sessions.some((session) => sameText(session.hash, stream.hash))) stream.close();
  }

  /**
   * True when every paired phone uses an Android app that opens switchyard:// links. A notification
   * then opens the app; otherwise it opens the page's address, which any browser can show.
   */
  get opensApp(): boolean {
    return this.sessions.length > 0 && this.sessions.every((session) => (session.app ?? 0) >= APP_LINKS_SINCE);
  }

  /** A paired phone says it uses the Android app, which version, and whether it came from Google Play. Remembered with its pairing. */
  usesApp(token: string, code: unknown, store?: unknown): void {
    const session = this.sessions.find((candidate) => candidate.hash === hash(token));
    const fromStore = store === true || undefined;
    if (!session || typeof code !== "number" || !Number.isInteger(code) || code <= 0 || code >= 10_000_000 || (session.app === code && session.store === fromStore)) return;
    session.app = code;
    session.store = fromStore;
    if (session.name && !session.name.includes("Switchyard app")) session.name = `${session.name.split(" · ")[0]} · Switchyard app`;
    this.save();
  }

  /**
   * The Android app this computer carries, when a paired phone runs an older one and has not been
   * told yet. Asking counts as telling: the caller sends the notification.
   */
  appNews(offered: { version: string; code: number } | undefined = androidApp()): { version: string; code: number } | undefined {
    if (!offered) return undefined;
    const behind = this.sessions.filter((session) => session.app && !session.store && session.app < offered.code && (session.told ?? 0) < offered.code);
    if (!behind.length) return undefined;
    for (const session of behind) session.told = offered.code;
    this.save();
    return { version: offered.version, code: offered.code };
  }

  /** How many phones are paired. */
  get paired(): number {
    this.expire();
    return this.sessions.length;
  }

  /** True while a phone's app is connected and shows notifications itself; ntfy would only repeat them. */
  get listening(): boolean {
    return this.streams.size > 0;
  }

  /**
   * The phones that have to say themselves that they showed an event before ntfy is spared. A
   * pairing made in a browser, on a phone that also has the app paired (the same tailnet address),
   * is left out: the app on that phone shows it, and ntfy would only show it a second time there.
   */
  private answering(): Session[] {
    const notifies = (session: Session) => (session.app ?? 0) >= NATIVE_NOTIFICATIONS_SINCE;
    const apps = new Set(this.sessions.filter((session) => notifies(session) && session.address).map((session) => session.address));
    return this.sessions.filter((session) => notifies(session) || !session.address || !apps.has(session.address));
  }

  /** True when every phone that has to answer said it showed this event. */
  private seenByAll(seq: number): boolean {
    const seen = this.seen.get(seq);
    const asked = this.answering();
    return asked.length > 0 && asked.every((session) => seen?.has(session.id!));
  }

  /**
   * Notes that ntfy carried an event, and for which phones: those that had not said they showed it.
   * Only they skip it when they catch up; a phone it was not sent for still gets it from the feed.
   */
  pushed(seq: number): void {
    const event = this.feed.find((one) => one.seq === seq);
    if (!event) return;
    const seen = this.seen.get(seq);
    event.pushedTo = this.answering().filter((session) => !seen?.has(session.id!)).map((session) => session.id!);
    this.saveFeedSoon();
  }

  /**
   * Resolves true once the app of every paired phone says it showed the event, or false after `ms`
   * without that word from each: a connection can die without either side noticing for minutes, and
   * then ntfy has to step in. One phone's word does not count for another: a phone that is not
   * listening at all, or uses only the browser, gets it through ntfy, unless that browser is on a
   * phone whose app is paired too (answering).
   */
  delivered(seq: number, ms: number): Promise<boolean> {
    this.expire();
    if (this.seenByAll(seq)) return Promise.resolve(true);
    const fallBack = () => {
      // The sender may now mark it as pushed; the feed on disk should say so too.
      this.saveFeedSoon(15_000);
      return false;
    };
    const listening = new Set([...this.streams].map((stream) => stream.phone));
    const asked = this.answering();
    if (!asked.length || asked.some((session) => !listening.has(session.id))) return Promise.resolve(fallBack());
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiting.delete(seq);
        resolve(fallBack());
      }, ms);
      this.waiting.set(seq, () => {
        if (!this.seenByAll(seq)) return;
        clearTimeout(timer);
        this.waiting.delete(seq);
        resolve(true);
      });
    });
  }

  /** A phone's app says it showed this event. */
  private ack(seq: number, phone?: string): void {
    if (!phone || !Number.isFinite(seq) || !this.feed.some((event) => event.seq === seq)) return;
    const seen = this.seen.get(seq) ?? new Set<string>();
    seen.add(phone);
    this.seen.set(seq, seen);
    if (this.seen.size > 200) this.seen = new Map([...this.seen].slice(-100));
    this.waiting.get(seq)?.();
  }

  /** Hands an event to every listening phone and keeps it for one that is away. */
  announce(event: Omit<PhoneEvent, "seq" | "at">): PhoneEvent {
    // A request whose shown words leave out some of its arguments is never allowed outside the page,
    // whatever the sender worked out from the words alone.
    const asked = event.kind === "approval" && event.taskId && event.request ? this.hub.get(event.taskId)?.pendingPermission : undefined;
    if (asked && asked.id === event.request && asked.complete === false) event = { ...event, askId: undefined, whole: false };
    const made: PhoneEvent = { ...event, title: short(event.title, 200), body: short(event.body, 1000), seq: ++this.seq, at: Date.now() };
    this.feed = [...this.feed, made].slice(-FEED_KEPT);
    this.saveFeedSoon();
    this.broadcast("notify", made);
    // Whatever caused the event usually changed what the widgets show too.
    this.changed(true);
    return made;
  }

  private broadcast(name: string, data: unknown): void {
    const text = `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const stream of this.streams) stream.send(text);
  }

  /**
   * Sends the listening phones a new glance when it changed. What needs the user, and what starts
   * or stops, goes at once; an agent's latest step at most every half minute, to spare the battery.
   */
  changed(soon = false): void {
    if (!this.streams.size) return;
    const glance = this.glance();
    const { at, ...content } = glance;
    const full = JSON.stringify(content);
    const urgent = JSON.stringify([content.counts, content.needs.map((n) => n.type + n.id + (n.request ?? "")), content.working.map((w) => w.id + w.status), content.recent.map((r) => r.id + r.status + r.review), content.plans, content.schedules.map((s) => s.id + s.enabled + s.nextRunAt)]);
    if (full === this.sent.full) return;
    if (urgent === this.sent.urgent && !soon && Date.now() - this.sent.at < QUIET_CHANGE_MS) return;
    this.sent = { full, urgent, at: Date.now() };
    this.broadcast("glance", glance);
  }

  /** The day's totals, as last read; reads them again in the background when they are old. */
  private today(): Glance["today"] {
    if ((!this.day || Date.now() - this.day.at > 60_000) && !this.reading) {
      this.reading = true;
      this.sources.digest().then((digest) => {
        const projects = [...digest.projects].sort((a, b) => b.tokens - a.tokens || b.tasks.length - a.tasks.length).slice(0, 6)
          .map((p) => ({ name: p.name, tasks: p.tasks.length, commits: p.commits.length, tokens: p.tokens, sessions: p.sessions.length }));
        this.day = { at: Date.now(), totals: { ...digest.totals, projects } };
      }, () => {}).finally(() => { this.reading = false; });
    }
    return this.day?.totals ?? { sessions: 0, tasks: 0, commits: 0, tokens: 0, projects: [] };
  }

  /** Everything the phone's widgets show, in one small answer. */
  glance(): Glance {
    const now = Date.now();
    const midnight = new Date(now).setHours(0, 0, 0, 0);
    const config = this.hub.getConfig?.();
    const label = (id: string) => config?.agents?.[id]?.label ?? (id ? id[0]!.toUpperCase() + id.slice(1) : "Agent");
    const listed = this.hub.list();
    const tasks = listed.map((task) => this.withAsk(task)).sort((a, b) => b.createdAt - a.createdAt);
    const everyone = this.sources.live();
    const live = everyone.filter((agent) => !agent.taskId);
    const plans = (this.sources.plans?.() ?? []).filter((p) => p.state !== "discarded" && (p.state !== "applied" || now - p.createdAt < DAY_MS)).sort((a, b) => b.createdAt - a.createdAt);
    const collisions = this.sources.collisions?.() ?? [];

    const needs: Glance["needs"] = [];
    // Every open request, each by its own id: a task's agent and one of Switchyard's tools can both be waiting in one task.
    for (const t of [...listed].sort((a, b) => b.createdAt - a.createdAt)) {
      for (const asked of this.requestsOf(t)) {
        const words = askWords(asked.title, asked.detail, asked.complete);
        needs.push({
          type: "ask", id: t.id, request: asked.id, askId: words.whole ? asked.id : undefined, title: words.title, command: words.command, whole: words.whole,
          detail: short(t.title, 160), agent: label(t.agent), project: this.nameOf(taskRoot(t), t.cwd),
        });
      }
    }
    for (const t of tasks) {
      if (t.limitHit && FINISHED.has(t.status) && t.sessionId) needs.push({ type: "limit", id: t.id, title: short(t.title, 160), detail: `${label(t.agent)} ran out of its limit. Continue it when you are ready.`, agent: label(t.agent), project: this.nameOf(taskRoot(t), t.cwd), at: t.endedAt, free: (t.permissions ?? config?.agents?.[t.agent]?.permissions) === "allow" || undefined });
      else if (t.worktree?.state === "active" && !t.worktree.pending && FINISHED.has(t.status)) needs.push({ type: "review", id: t.id, title: short(t.title, 160), detail: t.status === "done" ? "Finished in its own copy. Review and apply it." : `Stopped (${t.status}) in its own copy. Review or discard it.`, agent: label(t.agent), project: this.nameOf(taskRoot(t), t.cwd), at: t.endedAt });
    }
    for (const p of plans) {
      if (p.state === "ready" || p.state === "blocked") needs.push({ type: "plan", id: p.id, title: short(p.goal, 160), detail: p.state === "ready" ? "All steps are merged. Review and apply the plan." : p.note ? short(p.note, 200) : "A step needs you.", project: this.nameOf(projectRoot(p.projectRoot)) });
    }
    for (const a of live) {
      if (a.state === "limited" && a.kind === "session") needs.push({ type: "session", id: a.id, title: short(a.title, 160), detail: a.note ? short(a.note, 200) : "Stopped by a usage limit.", agent: label(a.provider), project: a.projectName ?? this.nameOf(a.project || a.cwd, a.cwd), at: a.lastAt, free: config?.agents?.[a.provider]?.permissions === "allow" || undefined });
    }
    for (const c of collisions) needs.push({ type: "collision", id: c.file, title: `Two agents in ${fileName(c.file)}`, detail: c.titles.slice(0, 3).join(" and ") });

    const working: Glance["working"] = [
      ...tasks.filter((t) => ACTIVE.has(t.status)).map((t) => ({
        id: t.id, source: "task" as const, title: short(t.title, 160), agent: label(t.agent), project: this.nameOf(taskRoot(t), t.cwd), status: t.status,
        activity: t.pendingPermission ? `Asks: ${short(t.pendingPermission.title, 120)}` : t.phase === "checking" ? "Running the project's check" : t.phase === "remembering" ? "Saving what it learned" : t.status === "queued" ? "Waiting for a free slot" : t.status === "scheduled" ? short(t.scheduledReason ?? "Scheduled", 120) : short(this.lastStep(t), 120),
        startedAt: t.startedAt ?? t.createdAt, tokens: t.usage?.totalTokens, isolated: Boolean(t.worktree),
      })),
      ...live.filter((a) => a.state === "working" || a.state === "stalled").map((a) => ({
        id: a.id, source: "live" as const, title: short(a.title, 160), agent: label(a.provider) + (a.kind === "subagent" ? " · sub-agent" : ""), project: a.projectName ?? this.nameOf(a.project || a.cwd, a.cwd),
        status: a.state, activity: a.activity ? short(a.activity, 120) : undefined, startedAt: a.startedAt, tokens: a.tokens,
      })),
    ].slice(0, 12);

    const ended = tasks.filter((t) => FINISHED.has(t.status) && !t.reviewOf).sort((a, b) => (b.endedAt ?? b.createdAt) - (a.endedAt ?? a.createdAt));
    const recent: Glance["recent"] = ended.slice(0, 10).map((t) => ({
      id: t.id, title: short(t.title, 160), agent: label(t.agent), project: this.nameOf(taskRoot(t), t.cwd), status: t.status, endedAt: t.endedAt,
      review: t.worktree?.state === "active" && !t.worktree.pending, check: t.check?.status,
    }));
    const endedToday = ended.filter((t) => (t.endedAt ?? 0) >= midnight);

    const whole: Glance = {
      at: now,
      counts: {
        working: working.length,
        needsYou: needs.length,
        asks: needs.filter((n) => n.type === "ask").length,
        queued: tasks.filter((t) => t.status === "queued" || t.status === "scheduled").length,
        doneToday: endedToday.filter((t) => t.status === "done").length,
        failedToday: endedToday.filter((t) => t.status === "failed").length,
        review: needs.filter((n) => n.type === "review").length,
        live: live.filter((a) => a.kind === "session" && a.state !== "done").length,
      },
      needs: needs.slice(0, 12),
      working,
      recent,
      usage: this.sources.usage().filter((u) => u.status !== "absent").map((u) => ({
        provider: u.provider, label: label(u.provider), status: u.status,
        windows: u.windows.map((w) => ({ label: w.label, used: w.used, resetsAt: w.resetsAt, exhaustsAt: w.exhaustsAt })),
      })),
      plans: plans.slice(0, 8).map((p) => ({
        id: p.id, goal: short(p.goal, 200), state: p.state, project: this.nameOf(projectRoot(p.projectRoot)),
        done: p.steps.filter((s) => s.state === "done").length, total: p.steps.length, running: p.steps.filter((s) => s.state === "running").length,
      })),
      schedules: [...(this.sources.schedules?.() ?? [])].sort((a, b) => Number(b.enabled) - Number(a.enabled) || (a.nextRunAt || Infinity) - (b.nextRunAt || Infinity)).slice(0, 8).map((s) => ({
        id: s.id, name: short(s.name, 120), when: rhythm(s), project: this.nameOf(projectRoot(s.cwd), s.cwd), enabled: s.enabled, nextRunAt: s.enabled ? s.nextRunAt || undefined : undefined, lastRunAt: s.lastRunAt,
      })),
      today: this.today(),
      alerts: this.sources.alerts().slice(-6).reverse().map((a) => ({ title: short(a.title, 160), body: short(a.body, 300), at: a.at, kind: a.kind })),
      // Whether a request is told on the phone now (Settings, Notifications): the app shows one it
      // has no notification for from the glance only then, never in quiet hours or with them off.
      askAlerts: config ? mayNotify(config, "approval", "phone") : true,
    };
    // The widgets and the status notification are on the phone's home screen: the phone's rule for hiding details holds there too.
    return config && hidesDetails(config, "phone") ? hideGlance(whole) : whole;
  }

  /** The last thing a task did, in a few words. */
  private lastStep(task: { id: string; status: string }): string {
    const log = this.hub.get(task.id)?.log ?? [];
    for (let i = log.length - 1; i >= 0; i--) {
      const entry = log[i]!;
      if (entry.type === "tool" || entry.type === "info") return redact(entry.text.split("\n")[0]!);
    }
    return task.status === "running" ? "Working" : "";
  }

  /** The permission requests and questions still waiting for an answer, by their ids. */
  private openRequests(): Set<string> {
    const open = new Set<string>();
    for (const task of this.hub.list()) for (const asked of this.requestsOf(task)) open.add(asked.id);
    for (const ask of this.sources.asks?.() ?? []) open.add(ask.id);
    return open;
  }

  /**
   * Opens an event stream for a paired phone: the glance now, missed events since `after`, then
   * everything as it happens. `cut` ends its connection soon, once the stream was ended because the
   * phone stopped reading.
   */
  private listen(token: string, after: number, phone?: string, cut?: () => void): Response {
    const encoder = new TextEncoder();
    let stream: Stream | undefined;
    let beat: ReturnType<typeof setInterval> | undefined;
    /** Set once what is sent on opening has gone: the limit counts from there. */
    let opened = false;
    const end = () => {
      if (beat) clearInterval(beat);
      if (stream) this.streams.delete(stream);
    };
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const close = () => {
          end();
          try {
            controller.close();
          } catch {
            // already closed
          }
        };
        const send = (text: string) => {
          if (!stream || !this.streams.has(stream)) return;
          const bytes = encoder.encode(text);
          if (opened && (stream.unread ?? 0) + bytes.byteLength > STREAM_UNREAD_BYTES) {
            close();
            cut?.();
            return;
          }
          stream.unread = (stream.unread ?? 0) + bytes.byteLength;
          try {
            controller.enqueue(bytes);
          } catch {
            end();
          }
        };
        stream = { hash: hash(token), phone, unread: 0, send, close };
        this.streams.add(stream);
        send(`retry: 5000\nevent: hello\ndata: ${JSON.stringify({ seq: this.seq, glance: this.glance() })}\n\n`);
        // Events missed while away, except those ntfy delivered to this phone, none that are stale by
        // now, and no request that was answered meanwhile: the glance just sent no longer has it, and
        // a notification for it would stay with nothing to answer.
        if (after > 0) {
          const open = this.openRequests();
          for (const event of this.feed) {
            if (event.seq <= after || Date.now() - event.at >= CATCH_UP_MS) continue;
            if (event.pushedTo ? Boolean(phone && event.pushedTo.includes(phone)) : event.pushed) continue;
            const request = event.request ?? event.askId;
            if (event.kind === "approval" && request && !open.has(request)) continue;
            send(`event: notify\ndata: ${JSON.stringify(event)}\n\n`);
          }
        }
        // Says the missed events are all here: the app then answers them in one go and tidies what it shows.
        send(`event: caught-up\ndata: ${JSON.stringify({ seq: this.seq })}\n\n`);
        opened = true;
        beat = setInterval(() => send(`: ${Date.now()}\n\n`), BEAT_MS);
      },
      cancel: end,
    });
    return new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" } });
  }

  /** A request from the phone with this token: what its streams were sent so far has been read, or soon will be. */
  private heardFrom(token: string | undefined): void {
    if (!token || !this.streams.size) return;
    const digest = hash(token);
    for (const stream of this.streams) if (sameText(stream.hash, digest)) stream.unread = 0;
  }

  /** How many phones (and pages) are listening right now. */
  get listeners(): number {
    return this.streams.size;
  }

  /** Makes a new pairing code, replacing any earlier one. */
  pair(): { code: string; url: string; expiresAt: number } {
    if (!this.status.url) throw new Error(this.status.reason ?? "The phone page is not running.");
    const raw = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
    const code = `${raw.slice(0, 4)}-${raw.slice(4)}`;
    this.pairing = { code, expiresAt: Date.now() + CODE_TTL_MS, attempts: 0 };
    // A new code is made at the computer, on purpose: whoever mistyped the last one may try again.
    this.guesses.clear();
    return { code, url: `${this.status.url}/pair#${code}`, expiresAt: this.pairing.expiresAt };
  }

  /** Forgets every paired phone. */
  unpair(): void {
    for (const stream of [...this.streams]) stream.close();
    this.sessions = [];
    this.pairing = undefined;
    this.save();
  }

  /**
   * Exchanges a pairing code for a session token, or says why not. `from` is the address asking:
   * wrong codes are counted per address, so a device of the tailnet guessing does not use up the code
   * for the phone it was made for. `device` (the Android app's own name for itself) and `replaces`
   * (the token the asking browser or app still holds) say the same phone paired before: that pairing
   * is replaced, not kept beside the new one.
   */
  redeem(given: string, name = "Phone", options: { from?: string; device?: unknown; replaces?: string } = {}): { token: string; key: string } | { error: string } {
    const pairing = this.pairing;
    if (!pairing || Date.now() > pairing.expiresAt) return { error: "There is no valid pairing code. Make a new one in Switchyard on your computer." };
    const from = options.from ?? "";
    const now = Date.now();
    let mine = this.guesses.get(from);
    if (mine && now - mine.since > CODE_TTL_MS) {
      this.guesses.delete(from);
      mine = undefined;
    }
    if (mine && mine.count >= CODE_ATTEMPTS) return { error: "Too many wrong codes from this device. Wait ten minutes, or make a new code on the computer." };
    const normal = (text: string) => text.toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!sameText(normal(String(given ?? "")), normal(pairing.code))) {
      // A handful of guesses per device, and a few dozen in all, then the code is gone: eight characters must not be searchable.
      this.guesses.set(from, { count: (mine?.count ?? 0) + 1, since: mine?.since ?? now });
      if (this.guesses.size > 500) this.guesses = new Map([...this.guesses].slice(-250));
      if (++pairing.attempts >= CODE_ATTEMPTS_IN_ALL) this.pairing = undefined;
      return { error: "That code is not right." };
    }
    this.pairing = undefined;
    this.guesses.clear();
    const token = randomBytes(32).toString("base64url");
    const key = randomBytes(32).toString("base64url");
    const device = typeof options.device === "string" && /^[0-9a-f]{16,64}$/.test(options.device) ? hash(`device:${options.device}`) : undefined;
    const old = options.replaces ? hash(options.replaces) : undefined;
    this.sessions = [
      ...this.sessions.filter((session) => !(device && session.device === device) && !(old && sameText(session.hash, old))),
      { id: randomBytes(6).toString("hex"), hash: hash(token), key: hash(`key:${key}`), createdAt: now, lastSeen: now, cookieAt: now, name: name.slice(0, 60), device },
    ].slice(-MAX_PHONES);
    this.save();
    // The pairing this one replaced, and the oldest phone if a ninth pushed it out, stop hearing what happens at once.
    this.closeStrangers();
    return { token, key };
  }

  /** Projects a task may be started in from the phone: the ones the computer already works in, never a path the phone names. */
  projects(): { name: string; path: string }[] {
    const seen = new Map<string, { name: string; path: string }>();
    const add = (path: string | undefined, name?: string) => {
      if (path && !seen.has(pathKey(path))) seen.set(pathKey(path), { name: name || this.nameOf(path), path });
    };
    for (const profile of this.hub.getProjects()) add(profile.path, profile.name);
    for (const task of [...this.hub.list()].sort((a, b) => b.createdAt - a.createdAt)) add(taskRoot(task));
    for (const agent of this.sources.live()) if (agent.kind === "session") add(agent.project);
    return [...seen.values()].slice(0, 30);
  }

  /** Folders the user opened to the phone in Settings, that exist. */
  roots(): { name: string; path: string }[] {
    return (this.config?.remote.roots ?? []).filter((root) => {
      try {
        return statSync(root).isDirectory();
      } catch {
        return false;
      }
    }).map((root) => ({ name: folderName(root), path: resolve(root) }));
  }

  /**
   * A phone starts work only in projects the computer already knows, or in a folder below one the
   * user opened to it, whatever folder it names.
   */
  /** Whether the computer already lets this agent act unasked ("auto": every agent it may pick). */
  private mayAllow(agent: string): boolean {
    if (!this.config) return false;
    const agents = this.config.agents;
    if (agent === "auto") return Object.values(agents).every((one) => !one.enabled || one.permissions === "allow");
    return agents[agent]?.permissions === "allow";
  }

  private knownProject(cwd: unknown): { path: string; name: string } {
    const asked = String(cwd ?? "");
    // Judged by its spelling first: comparing it with the projects below already asks the disk.
    if (!onLocalDrive(asked)) throw new Error(typeof cwd === "string" && cwd ? NOT_LOCAL : "Choose one of the projects in the list.");
    const project = this.projects().find((candidate) => pathKey(candidate.path) === pathKey(asked));
    if (project) return project;
    if (asked && this.roots().some((root) => inside(asked, root.path))) {
      try {
        if (statSync(asked).isDirectory()) return { path: realName(asked), name: this.nameOf(projectRoot(asked), asked) };
      } catch {
        // gone
      }
    }
    throw new Error("Choose one of the projects in the list.");
  }

  /** Pictures phones have sent, until a task or a message takes them. */
  private readonly pictures = new PhonePictures();

  /** Shows the pictures sent with a task or a message among the task's own. The agent has their paths already. */
  private attach(taskId: string, paths: string[]): void {
    for (const path of paths) {
      try {
        this.hub.attachImage(taskId, path, "Sent from the phone", "file", [this.pictures.dir]);
      } catch {
        // the task has as many pictures as it holds; the agent can still open this one
      }
    }
  }

  /** Whether a phone may start work in this folder: the same check its own new task goes through. */
  mayWorkIn(cwd: string): boolean {
    try {
      return Boolean(this.knownProject(cwd));
    } catch {
      return false;
    }
  }

  /** The folders inside `path` (a root, or a folder below one), for choosing where a task works. */
  private browse(path: string): { path: string; name: string; parent?: string; repo: boolean; folders: { name: string; path: string; repo: boolean }[] } {
    // Judged by its spelling before anything asks the disk.
    if (path && !onLocalDrive(path)) throw new Error(NOT_LOCAL);
    const roots = this.roots();
    if (!roots.length) throw new Error("No folders are open to the phone. On the computer, add them in Settings, Phone.");
    const target = path ? resolve(path) : "";
    if (!target) return { path: "", name: "Folders", repo: false, folders: roots.map((root) => ({ ...root, repo: existsSync(join(root.path, ".git")) })) };
    const root = roots.find((candidate) => inside(target, candidate.path));
    if (!root) throw new Error("That folder is not open to the phone.");
    let entries: import("node:fs").Dirent[] = [];
    try {
      entries = readdirSync(target, { withFileTypes: true });
    } catch (err) {
      throw new Error(`That folder cannot be read: ${(err as Error).message}`);
    }
    const folders = entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules")
      .map((entry) => ({ name: entry.name, path: join(target, entry.name), repo: existsSync(join(target, entry.name, ".git")) }))
      .sort((a, b) => a.name.localeCompare(b.name)).slice(0, 300);
    const parent = pathKey(target) === pathKey(root.path) ? "" : dirname(target);
    return { path: target, name: folderName(target), parent, repo: existsSync(join(target, ".git")), folders };
  }

  /** The names this computer's phone page answers to: its Tailscale address and its MagicDNS name. */
  private ownHosts(): string[] {
    let served = "";
    try {
      served = this.status.url ? new URL(this.status.url).hostname : "";
    } catch {
      // not served
    }
    return [served, tailscaleState().address ?? "", tailscaleName() ?? ""].filter(Boolean);
  }

  /** What the phone shows of a task's report: the summary and the pictures, small enough to send with the task. */
  private reportFor(id: string): { report: Record<string, unknown> | null } | undefined {
    const read = this.sources.reports?.read(id);
    if (!read) return undefined;
    const r = read.report;
    if (!r) return { report: read.canMake ? { state: "none" } : null };
    return {
      report: {
        state: r.state, headline: r.headline, summary: short(r.summary?.text, 4000), tryIt: (r.summary?.tryIt ?? []).slice(0, 6), by: r.summary?.by,
        totals: r.totals, files: r.files.slice(0, 30).map((f) => ({ path: f.path, added: f.added, removed: f.removed, change: f.change })),
        check: r.check, tests: r.tests.slice(-8), commits: r.commits.slice(0, 8), error: r.error, updatedAt: r.updatedAt,
        images: r.images.map((image) => ({ name: image.name, caption: image.caption, source: image.source })),
        failed: r.parts.filter((part) => part.state === "failed").map((part) => `${part.title}: ${part.note ?? "failed"}`),
        // What the report's kind of work calls for: the links first (live ones on top), the places changed, where it runs.
        // A link to another port of this computer's own address is left out: the phone's cookie would go there (withoutOwnLinks).
        title: r.title, work: r.work?.kind, links: (r.links ?? []).filter((link) => !leadsTo(link.url, new Set(this.ownHosts()))).slice(0, 10), cause: short(r.cause, 600), open: (r.open ?? []).slice(0, 6),
        locations: (r.locations ?? []).slice(0, 30), deploy: r.deploy, shots: r.shots, finalMessage: short(r.finalMessage, 6000),
        helpers: (r.helpers ?? []).slice(0, 10), origin: r.origin ? { provider: r.origin.provider, project: r.origin.project, liveId: r.origin.liveId } : undefined,
        agent: r.agent, durationMs: r.durationMs, tokens: r.tokens, cost: r.cost, taskStatus: r.taskStatus,
      },
    };
  }

  // ---- seeing and deciding ----
  /**
   * What a task changed, as files with their lines. Found from the task alone: its isolated copy
   * while that is open, else the diff its report kept, else the edits its agent reported. The phone
   * never names a path; it names a file by its place in this list.
   */
  private async changesOf(id: string): Promise<ChangeSet> {
    const t = this.hub.get(id);
    if (!t) throw new Error("That task is no longer in the list.");
    const key = [t.status, t.turns, t.endedAt ?? 0, t.worktree?.state ?? "", t.changes.length, t.filesChanged.length].join(":");
    const kept = this.changeSets.get(id);
    if (kept && kept.key === key && Date.now() - kept.at < 20_000) return kept.set;
    const fromDiff = (source: ChangeSet["source"], diff: string): Omit<ChangeSet, "stamp"> => {
      const files = parseDiff(diff.slice(0, DIFF_CHARS));
      const tooLong = diff.length > DIFF_CHARS;
      // Where it was cut, the file ends in the middle.
      if (tooLong && files.length) files.at(-1)!.truncated = true;
      return { source, files, cut: tooLong || undefined };
    };
    let found: Omit<ChangeSet, "stamp"> | undefined;
    if (t.worktree?.state === "active" && !t.worktree.pending) found = fromDiff("copy", await this.hub.diff(id));
    else if (FINISHED.has(t.status)) {
      // The name is this code's own, never the phone's; the report serves only files it lists itself.
      const diff = this.sources.reports?.file(id, "changes.diff");
      if (diff && diff.size > 0) found = fromDiff("report", await Bun.file(diff.path).text());
    }
    if (!found?.files.length && t.changes.length) found = { source: "edits", files: t.changes.slice(0, 200).map((change) => editedFile(change, this.insideTask(t.cwd, change.path))), cut: t.changes.length > 200 || undefined };
    found ??= { source: "none", files: [] };
    const set: ChangeSet = { ...found, stamp: hash(found.files.map((file) => `${file.path}|${file.change}|${file.added}|${file.removed}`).join("\n")).slice(0, 16) };
    // A few tasks at most: each set can hold a large diff.
    for (const old of [...this.changeSets.keys()].slice(0, Math.max(0, this.changeSets.size - 3))) this.changeSets.delete(old);
    this.changeSets.set(id, { key, at: Date.now(), set });
    return set;
  }

  /** A path as the task knows it: below its folder without the folder, anywhere else only its last two parts. */
  private insideTask(cwd: string, path: string): string {
    const plain = (text: string) => text.replace(/\\/g, "/").replace(/\/+$/, "");
    const base = `${plain(cwd)}/`, full = plain(path);
    return full.toLowerCase().startsWith(base.toLowerCase()) ? full.slice(base.length) : fileName(path);
  }

  /** A task's conversation, its newest entries last. What a step was called with and what came back are not here: they are asked for one step at a time. */
  private conversation(t: Task, last: number): unknown {
    const entries = t.log.slice(-last);
    return {
      total: t.log.length, status: t.status, phase: t.phase, startedAt: t.startedAt, endedAt: t.endedAt, toolCalls: t.toolCalls, usage: t.usage,
      entries: entries.map((entry) => ({
        t: entry.t, type: entry.type, status: entry.status, from: entry.from, kind: entry.kind, endedAt: entry.endedAt, step: entry.toolId ? short(entry.toolId, 200) : undefined,
        opens: Boolean(entry.toolId && (entry.args || entry.result || entry.detail)) || undefined,
        // An agent may echo a token it read; the phone gets every entry as the desktop's reports do, redacted.
        text: redactCut(entry.text, entry.type === "tool" ? 300 : entry.type === "thought" ? 1500 : 6000), long: entry.type !== "tool" && entry.text.length > 6000 ? true : undefined,
      })),
    };
  }

  /** Every task the computer still lists, newest first, narrowed by words, state, project and agent, a page at a time. */
  private taskList(query: URLSearchParams): unknown {
    const words = short(query.get("q"), 200).toLowerCase().split(/\s+/).filter(Boolean);
    const state = short(query.get("state"), 20);
    if (state && !TASK_STATES.includes(state)) throw new Error("That is not one of the states the list can be narrowed to.");
    const project = short(query.get("project"), 200);
    const agent = short(query.get("agent"), 60);
    const from = wholeNumber(query, "from") ?? 0;
    const waits = (t: TaskSummary) => t.worktree?.state === "active" && !t.worktree.pending && FINISHED.has(t.status);
    const inState = (t: TaskSummary) => !state || (state === "active" ? ACTIVE.has(t.status) : state === "waiting" ? waits(t) : state === "stopped" ? t.status === "cancelled" || t.status === "interrupted" : t.status === state);
    const all = this.hub.list().map((t) => ({ t, name: this.nameOf(taskRoot(t), t.cwd) })).sort((a, b) => b.t.createdAt - a.t.createdAt);
    const matched = all.filter(({ t, name }) => inState(t) && (!project || name === project) && (!agent || t.agent === agent)
      && (!words.length || ((text) => words.every((word) => text.includes(word)))(`${t.title}\n${t.prompt}\n${t.agent}\n${t.kind ?? ""}\n${name}`.toLowerCase())));
    return {
      total: matched.length, from, cap: TASK_PAGE, more: matched.length > from + TASK_PAGE,
      // What the list can be narrowed to: the projects and agents that have tasks at all.
      projects: [...new Set(all.map((one) => one.name))].sort((a, b) => a.localeCompare(b)).slice(0, 60), agents: [...new Set(all.map((one) => one.t.agent))].sort(),
      tasks: matched.slice(from, from + TASK_PAGE).map(({ t, name }) => ({
        id: t.id, title: short(t.title, 200), status: t.status, agent: t.agent, kind: t.kind, active: ACTIVE.has(t.status), project: name, manager: t.manager,
        createdAt: t.createdAt, startedAt: t.startedAt, endedAt: t.endedAt, limitHit: t.limitHit, canResume: Boolean(t.limitHit) && FINISHED.has(t.status) && Boolean(t.sessionId),
        pending: waits(t), paused: t.status === "paused", ask: t.pendingPermission?.title, tokens: t.usage?.totalTokens, cost: t.usage?.cost, isolated: Boolean(t.worktree),
        files: t.worktree?.filesChanged ?? t.filesChanged.length, check: t.check?.status, review: Boolean(t.reviewOf), committed: Boolean(t.committed),
      })),
    };
  }

  /** The tasks that were given the same work to compare, each with what a choice between them rests on. */
  private rivals(compareId: string): unknown[] {
    return this.hub.list().filter((other) => other.compareId === compareId).sort((a, b) => a.createdAt - b.createdAt).slice(0, 8).map((other) => ({
      id: other.id, agent: other.agent, model: other.settings?.model, status: other.status, active: ACTIVE.has(other.status), startedAt: other.startedAt, endedAt: other.endedAt, check: other.check?.status,
      tokens: other.usage?.totalTokens, cost: other.usage?.cost, toolCalls: other.toolCalls, files: other.worktree?.files?.length ?? other.filesChanged.length, summary: other.worktree?.summary, copy: other.worktree?.state,
      output: redactCut(this.hub.get(other.id)?.output, 700) || undefined, decide: other.worktree?.state === "active" && !other.worktree.pending && FINISHED.has(other.status),
    }));
  }

  /** What Switchyard's own tasks used in the last seven days, for each agent. */
  private delegated(): { agent: string; tasks: number; tokens: number; cost?: number }[] {
    const since = Date.now() - 7 * DAY_MS;
    const sums = new Map<string, { agent: string; tasks: number; tokens: number; cost?: number }>();
    for (const t of this.hub.list()) {
      if (t.createdAt < since) continue;
      const sum = sums.get(t.agent) ?? { agent: t.agent, tasks: 0, tokens: 0 };
      sum.tasks++;
      sum.tokens += t.usage?.totalTokens ?? 0;
      if (t.usage?.cost) sum.cost = (sum.cost ?? 0) + t.usage.cost;
      sums.set(t.agent, sum);
    }
    return [...sums.values()].sort((a, b) => b.tasks - a.tasks);
  }

  /** What the phone is shown of the computer besides the tasks: whether the agents are stopped, how each agent answers requests, the projects, what agents keep open. Read only. */
  private computer(): unknown {
    const config = this.hub.getConfig();
    const frozen = this.sources.frozen?.();
    return {
      frozen: frozen ? { since: frozen.since, reason: short(frozen.reason, 200), byPhone: frozen.reason.startsWith(PHONE_STOP) } : null,
      canFreeze: Boolean(this.sources.freeze && this.sources.frozen),
      defaultAgent: config.default_agent, helper: config.utility_agent, atOnce: config.max_concurrent, waitForReset: config.wait_for_reset, continueAfterLimit: config.auto_resume, tellOutside: config.notify_outside,
      push: Boolean(config.notify_url), screen: config.remote.screen === true, days: config.remote.device_days,
      agents: this.hub.agents().map((agent) => ({
        id: agent.id, label: agent.label, enabled: agent.enabled, available: agent.available, unavailable: agent.unavailableReason ? short(agent.unavailableReason, 200) : undefined, permissions: agent.permissions, kinds: agent.kinds.slice(0, 12),
        // Only the options a person chooses between; whatever else the config holds for an agent stays on the computer.
        defaults: Object.fromEntries(Object.entries(agent.defaults).filter(([key, value]) => ["model", "effort", "reasoning_effort", "mode"].includes(key) && typeof value === "string").map(([key, value]) => [key, short(value, 80)])),
        desktop: config.desktop?.agents?.[agent.id] ?? config.desktop?.mode,
      })),
      projects: this.hub.getProjects().slice(0, 60).map((profile) => ({ name: short(profile.name, 120), check: short(profile.check, 200) || undefined, agent: profile.agent || undefined, isolate: profile.isolate || undefined, preview: Boolean(profile.preview) || undefined })),
      folders: this.roots().map((root) => root.name),
      open: this.sources.computer ? ((open) => ({ browsers: open.browsers.slice(0, 12).map((b) => ({ label: short(b.label, 120), lastAction: b.lastAction ? short(b.lastAction, 160) : undefined })), servers: open.servers.slice(0, 12).map((s) => ({ name: short(s.name, 120), url: short(s.url, 200) })) }))(this.sources.computer()) : null,
    };
  }
  // ---- end of seeing and deciding ----

  /** `phone` is the id of the paired phone asking, for what each phone keeps apart from the others. */
  async api(url: URL, post: boolean, body: any, device = "A phone", phone?: string): Promise<unknown> {
    const path = url.pathname;
    if (path === "/api/state" && !post) {
      const everyone = this.sources.live();
      const live = everyone.filter((agent) => !agent.taskId);
      // The card a task hangs under: the session that delegated it, or that session's own task when Switchyard started it.
      const startedBy = (id?: string) => {
        const agent = id ? everyone.find((one) => one.id === id) ?? everyone.find((one) => one.id === id.split("/")[0]) : undefined;
        return agent ? (agent.taskId ? `task:${agent.taskId}` : agent.id) : undefined;
      };
      const tasks = this.hub.list().sort((a, b) => b.createdAt - a.createdAt).slice(0, 40).map((task) => this.withAsk(task)).map((t) => ({
        id: t.id, title: t.title, status: t.status, agent: t.agent, kind: t.kind, active: ACTIVE.has(t.status),
        project: this.nameOf(taskRoot(t), t.cwd), parentId: t.parentId, manager: t.manager, from: startedBy(t.managerSession), limitHit: t.limitHit,
        canResume: Boolean(t.limitHit) && FINISHED.has(t.status) && Boolean(t.sessionId), createdAt: t.createdAt, endedAt: t.endedAt, runAt: t.runAt,
        activity: t.phase === "checking" ? "Running the project's check" : t.phase === "remembering" ? "Saving what it learned" : t.status === "queued" ? "Waiting for a free slot" : t.status === "scheduled" ? t.scheduledReason ?? "Scheduled" : undefined,
        pending: t.worktree?.state === "active" && !t.worktree.pending && FINISHED.has(t.status),
        ask: t.pendingPermission?.title, askId: t.pendingPermission?.id, askDetail: t.pendingPermission?.detail,
        // Whether the page may offer Allow: the request is shown whole (phoneMayAllow); the route checks it again.
        askWhole: t.pendingPermission ? phoneMayAllow(t.pendingPermission) : undefined,
        askOptions: t.pendingPermission?.options.map((o) => ({ id: o.optionId, name: o.name, kind: o.kind })),
        paused: t.status === "paused", images: t.images?.length ?? 0, review: t.pipeline ? t.pipeline.state : undefined,
        startedAt: t.startedAt, lastAt: this.hub.get(t.id)?.log.at(-1)?.t, tokens: t.usage?.totalTokens, isolated: Boolean(t.worktree), planId: t.planId,
        files: t.filesChanged.slice(-6).map(fileName),
        // What it is waiting on: a command, the project's check, the reviewer.
        waits: ACTIVE.has(t.status) ? this.sources.taskWaits?.(t.id) : undefined,
      }));
      const agents = this.hub.agents().filter((agent) => agent.enabled);
      const app = androidApp();
      return {
        // The Android app this computer carries. A phone whose own app is older is offered it.
        app: app ? { version: app.version, code: app.code } : null,
        tasks,
        live: live.map((agent) => ({
          id: agent.id, provider: agent.provider, kind: agent.kind, parentId: agent.parentId, title: agent.title, state: agent.state,
          activity: agent.activity, note: agent.note, startedAt: agent.startedAt, files: (agent.files ?? []).slice(-6).map(fileName), project: agent.projectName ?? this.nameOf(agent.project || agent.cwd, agent.cwd), source: agent.source, tokens: agent.tokens, lastAt: agent.lastAt,
          waitingFor: agent.state === "waiting" && live.some((other) => other.parentId === agent.id && other.state === "working"),
          // A conversation that is not working right now can be carried on from here, in the same session.
          canContinue: agent.kind === "session" && agent.state !== "working" && (agent.provider === "claude" || agent.provider === "codex"),
          // What it is waiting on, and whether it (or, for a sub-agent, its session) can be stopped from here.
          waits: agent.waits?.map((wait) => shownWait({ ...wait, detail: wait.detail ? short(wait.detail, 600) : undefined })),
          canStop: agent.provider === "claude" ? Boolean(agent.pid) : agent.source === "terminal",
          canDismiss: agent.kind === "session" && (agent.state === "waiting" || agent.state === "limited"),
          // seeing and deciding: what it was last asked, on which model and branch
          asked: agent.prompt ? short(agent.prompt, 600) : undefined, model: agent.model, branch: agent.branch,
        })),
        usage: this.sources.usage().map((u) => ({ provider: u.provider, status: u.status, plan: u.plan, note: short(u.note, 200) || undefined, fetchedAt: u.fetchedAt, windows: u.windows.map((w) => ({ label: w.label, used: w.used, resetsAt: w.resetsAt, exhaustsAt: w.exhaustsAt, windowMs: w.windowMs })) })),
        alerts: this.sources.alerts(),
        // Two agents in one file: which file, and who (a task as "task:<id>", anyone else by its own id).
        collisions: (this.sources.collisions?.() ?? []).map((c) => ({ file: fileName(c.file), agents: c.agents })),
        // Coordination, compact: per project, the claims of each agent, who reaches for the same file, the last messages.
        coord: (this.sources.coord?.().projects ?? []).map((p) => ({
          root: p.root, name: p.name,
          claims: p.peers.flatMap((peer) => peer.claims.map((c) => ({ id: c.id, agent: peer.id, title: short(peer.title, 120), shown: short(c.shown, 200), reason: c.reason ? short(c.reason, 200) : undefined, until: c.until }))),
          conflicts: p.conflicts.map((c) => ({ file: fileName(c.file), agents: c.agents, titles: c.titles.map((t) => short(t, 120)), kind: c.kind })),
          peers: p.peers.map((peer) => ({ id: peer.id, title: short(peer.title, 120) })),
          messages: p.messages.slice(-8).map((m) => ({ at: m.at, from: short(m.fromName, 120), to: short(m.toName, 120), text: short(m.text, 600), system: m.system || undefined })),
        })),
        watches: this.sources.watches?.() ?? [],
        agents: agents.map((agent) => ({
          id: agent.id, label: agent.label, available: agent.available, unavailable: agent.unavailableReason, permissions: agent.permissions, kinds: agent.kinds,
          limit: agent.limit, defaults: agent.defaults,
          // Model, effort and mode, as the agent offered them the last time it ran.
          choices: agent.choices.filter((choice) => ["model", "effort", "reasoning_effort", "mode"].includes(choice.id)),
        })),
        asks: this.openAsks(),
        voice: ((v) => v && { name: v.name, enabled: v.enabled, pending: v.pending?.question })(this.sources.voice?.().view(phone)),
        folders: this.roots().length > 0,
        // What a new task starts with, and when a limit's bar changes colour (Settings).
        defaults: readTasks(this.config?.tasks),
        marks: { warn: readNotifications(this.config?.notifications).warn_percent / 100, alarm: readNotifications(this.config?.notifications).alarm_percent / 100 },
        screen: this.config?.remote.screen === true,
        kinds: [...new Set(agents.flatMap((agent) => agent.kinds))].sort(),
        projects: this.projects(),
        // Plans that still matter: not discarded, and applied ones only for a day.
        plans: (this.sources.plans?.() ?? []).filter((p) => p.state !== "discarded" && (p.state !== "applied" || Date.now() - p.createdAt < DAY_MS))
          .sort((a, b) => b.createdAt - a.createdAt).slice(0, 10).map((p) => ({
            id: p.id, goal: short(p.goal, 300), state: p.state, note: p.note, project: this.nameOf(projectRoot(p.projectRoot)),
            merged: p.steps.filter((s) => s.state === "done").length,
            steps: p.steps.map((s) => ({ title: short(s.title, 120), state: s.state, note: s.note ? short(s.note, 200) : undefined, taskId: s.taskId, after: (s.dependsOn ?? []).map((id) => p.steps.findIndex((other) => other.id === id)).filter((index) => index >= 0) })),
          })),
        schedules: (this.sources.schedules?.() ?? []).map((s) => ({
          id: s.id, name: s.name, enabled: s.enabled, when: rhythm(s), project: this.nameOf(projectRoot(s.cwd), s.cwd),
          nextRunAt: s.nextRunAt || undefined, lastRunAt: s.lastRunAt, lastNote: s.lastNote,
          // Its last task, while that is still kept, and whether an event starts it instead of the clock.
          lastTaskId: s.lastTaskId && this.hub.get(s.lastTaskId) ? s.lastTaskId : undefined, event: Boolean(s.trigger) || undefined,
        })),
        // toolchain: installed and newest versions of the agents' software, read only (updates are started at the computer)
        versions: ((snapshot) => snapshot && { auto: snapshot.auto, checkedAt: snapshot.checkedAt, tools: snapshot.tools.filter((t) => t.state !== "not-installed").map((t) => ({ id: t.id, label: t.label, current: t.current, latest: t.latest, state: t.state, detail: t.state === "waiting" || t.state === "failed" ? short(t.detail, 200) : undefined })) })(this.sources.toolchain?.()),
        // ---- seeing and deciding ----
        frozen: ((stop) => (stop ? { since: stop.since, reason: short(stop.reason, 200), byPhone: stop.reason.startsWith(PHONE_STOP) } : undefined))(this.sources.frozen?.()),
        // ---- end of seeing and deciding ----
      };
    }
    // ---- seeing and deciding ----
    // Each is for a paired phone only, like everything here, and takes only the named fields it checks.
    if (path === "/api/tasks" && !post) return this.taskList(url.searchParams);
    const look = path.match(/^\/api\/tasks\/([\w-]+)\/(changes|log|step)$/);
    if (look && !post) {
      const [, id, what] = look as unknown as [string, string, "changes" | "log" | "step"];
      const t = this.hub.get(id);
      if (!t) throw new Error("That task is no longer in the list.");
      if (what === "log") return this.conversation(t, Math.min(Math.max(wholeNumber(url.searchParams, "last") ?? LOG_PAGE, 1), 500));
      if (what === "step") {
        // Commands and what they print can hold a key; those are hidden before they leave the computer,
        // and before the text is cut, so no half of a key is left too short to be known for one.
        const step = short(url.searchParams.get("id"), 200);
        const entry = step ? t.log.findLast((one) => one.toolId !== undefined && short(one.toolId, 200) === step) : undefined;
        if (!entry) throw new Error("That step is no longer kept.");
        const cut = (text: string | undefined, max: number) => (text ? redactCut(text, max) : text);
        return { text: redactCut(entry.text, 2000), status: entry.status, kind: entry.kind, t: entry.t, endedAt: entry.endedAt, command: cut(entry.detail, 8000), args: cut(entry.args, 8000), result: cut(entry.result, 20_000) };
      }
      const file = wholeNumber(url.searchParams, "file");
      const from = wholeNumber(url.searchParams, "from") ?? 0;
      const set = await this.changesOf(id);
      if (file === undefined) return { source: set.source, stamp: set.stamp, cut: set.cut, files: set.files.slice(0, 500).map(({ lines, ...facts }) => ({ ...facts, lines: lines.length })), total: set.files.length };
      const stamp = short(url.searchParams.get("stamp"), 40);
      if (stamp && stamp !== set.stamp) throw new Conflict("The changes are not the same any more. The list was read again.");
      const one = set.files[file];
      if (!one) throw new Error("That file is not among the changes.");
      const { lines, ...facts } = one;
      return { ...facts, stamp: set.stamp, start: from, total: lines.length, cap: DIFF_PAGE, lines: lines.slice(from, from + DIFF_PAGE) };
    }
    // Ends a review loop after the step it is on; the work done so far stays.
    const loop = path.match(/^\/api\/tasks\/([\w-]+)\/stop-loop$/);
    if (loop && post) {
      if (!this.hub.get(loop[1]!)) throw new Error("That task is no longer in the list.");
      return { state: this.hub.stopPipeline(loop[1]!).pipeline?.state };
    }
    if (path === "/api/computer" && !post) return this.computer();
    // Everyone working on each project, what they hold and what they told each other; the state has only the last few messages.
    if (path === "/api/coord" && !post) {
      const view = this.sources.coord?.();
      return {
        mode: view?.mode, projects: (view?.projects ?? []).map((p) => ({
          root: p.root, name: p.name,
          claims: p.peers.flatMap((peer) => peer.claims.map((c) => ({ id: c.id, agent: peer.id, title: short(peer.title, 120), shown: short(c.shown, 200), reason: c.reason ? short(c.reason, 200) : undefined, until: c.until }))),
          conflicts: p.conflicts.map((c) => ({ file: fileName(c.file), agents: c.agents, titles: c.titles.map((t) => short(t, 120)), kind: c.kind })),
          peers: p.peers.map((peer) => ({ id: peer.id, title: short(peer.title, 120), tool: peer.tool, state: peer.state, activity: peer.activity ? short(peer.activity, 200) : undefined, files: (peer.files ?? []).slice(-6).map((file) => short(file, 200)), isolated: peer.isolated || undefined, lastAt: peer.lastAt })),
          messages: p.messages.slice(-60).map((m) => ({ at: m.at, from: short(m.fromName, 120), to: short(m.toName, 120), text: short(m.text, 2000), system: m.system || undefined })),
        })),
      };
    }
    if (path === "/api/freeze" && post) {
      if (!this.sources.freeze || !this.sources.frozen) throw new Error("Not available.");
      if (typeof body.on !== "boolean") throw new Error("Say whether the agents should stop.");
      const now = this.sources.frozen();
      if (body.on) {
        // Pressing it again would replace the reason, and with it who may lift it.
        if (now) throw new Conflict("All agents are already stopped.");
        const why = short(body.reason, 120).trim();
        this.sources.freeze(true, why ? `${PHONE_STOP}: ${why}` : PHONE_STOP);
      } else {
        if (!now) throw new Conflict("The agents are not stopped.");
        // Whoever stopped them at the computer had a reason to; a phone may be in anyone's hands.
        if (!now.reason.startsWith(PHONE_STOP)) throw new Conflict("This stop was made on the computer. Let the agents go on there.");
        this.sources.freeze(false, "");
      }
      return { frozen: Boolean(this.sources.frozen()) };
    }
    if (path === "/api/usage/refresh" && post) {
      if (!this.sources.refreshUsage) throw new Error("Not available.");
      if (Date.now() - this.usageReadAt < AGAIN_MS) throw new Conflict("The limits were read less than a minute ago.");
      this.usageReadAt = Date.now();
      await this.sources.refreshUsage();
      return { ok: true };
    }
    if (path === "/api/insights" && !post) {
      const read = this.sources.insights?.();
      const stats = this.sources.stats?.();
      return {
        scanning: read?.scanning || undefined, scannedAt: read?.scannedAt || undefined,
        // Folders stay on the computer; a project's name is enough here.
        days: (read?.days ?? []).slice(-30), projects: (read?.projects ?? []).slice(0, 20).map((project) => ({ name: short(project.name, 120), claude: project.claude, codex: project.codex, lastActive: project.lastActive })),
        delegated: this.delegated(), stats: stats ? { sample: stats.sample, cells: stats.cells.slice(0, 80) } : undefined,
      };
    }
    if (path === "/api/toolchain/check" && post) {
      if (!this.sources.checkVersions) throw new Error("Not available.");
      if (Date.now() - this.versionsCheckedAt < AGAIN_MS) throw new Conflict("Newer versions were looked for less than a minute ago.");
      this.versionsCheckedAt = Date.now();
      await this.sources.checkVersions();
      return { ok: true };
    }
    if (path === "/api/session" && !post) {
      // In the address as a value, not a part of the path: a conversation's id holds a colon or a slash.
      const found = this.sources.session?.(short(url.searchParams.get("id"), 300));
      if (!found) throw new Error("That conversation is no longer in the history.");
      return { id: found.id, provider: found.provider, project: found.project, startedAt: found.startedAt, lastAt: found.lastAt, tokens: found.tokens, delegated: found.delegated, turns: found.prompts.length, prompts: found.prompts.slice(-200).map((prompt) => ({ t: prompt.t, text: short(prompt.text, 4000) })) };
    }
    // ---- end of seeing and deciding ----
    // ---- coordination ----
    if (path === "/api/coord/post" && post) {
      if (!this.sources.coordPost) throw new Error("Not available.");
      return this.sources.coordPost(short(body.to, 300) || "all", short(body.message, 2000), short(body.project, 1000));
    }
    if (path === "/api/coord/clear" && post) {
      if (!this.sources.coordClear?.(short(body.id, 100))) throw new Error("That claim is no longer there.");
      return { ok: true };
    }
    // ---- end coordination ----
    // Installing new versions of the agents' tools is started at the computer, as keeping them current
    // is switched on there (Settings: the phone may only switch that off).
    if (path === "/api/toolchain/update" && post) throw new Error("Updates are started at the computer.");
    // Settings a phone may read and change (src/settings.ts decides which, and to what).
    if (path === "/api/settings" && this.sources.settings) return post ? this.sources.settings(body.changes ?? [], device) : this.sources.settings();
    if (path === "/api/digest" && !post) return this.sources.digest(url.searchParams.get("date") ?? undefined);
    // Reports of sessions started outside Switchyard (src/turnlog.ts), newest first.
    if (path === "/api/reports/sessions" && !post) return { reports: this.sources.reports?.sessions({ liveId: url.searchParams.get("live") ?? undefined, since: Number(url.searchParams.get("since")) || undefined, limit: 30 }) ?? [] };
    if (path === "/api/glance" && !post) return this.glance();
    if (path === "/api/events/ack" && post) {
      // The app answers the events it caught up on in one go; an older one sends them one by one.
      const seqs: unknown[] = Array.isArray(body.seqs) ? body.seqs.slice(0, FEED_KEPT) : [body.seq];
      for (const seq of seqs) this.ack(Number(seq), phone);
      return { ok: true };
    }
    if (path === "/api/notify-test" && post) {
      if (!this.sources.notifyTest) throw new Error("Not available.");
      if (!(await this.sources.notifyTest())) throw new Error("The test notification reached neither this phone's app nor ntfy. Check the connection above.");
      return { ok: true, native: this.listening };
    }
    if (path === "/api/tasks" && post) {
      const project = this.knownProject(body.cwd);
      const asked = short(body.prompt, 20_000).trim();
      if (!asked) throw new Error("Write what should be done.");
      // The same task in other projects as well, each checked like the first.
      const also = (Array.isArray(body.also) ? body.also.slice(0, 8) : []).map((cwd: unknown) => this.knownProject(cwd).path).filter((path: string, index: number, all: string[]) => pathKey(path) !== pathKey(project.path) && all.findIndex((other) => pathKey(other) === pathKey(path)) === index);
      const pictures = this.pictures.take(body.pictures);
      const prompt = withPictures(asked, pictures);
      const agent = typeof body.agent === "string" ? body.agent : "auto";
      // Only model, effort and mode can be set from the phone, and only to values the agent offers.
      const offered = this.hub.agents().find((candidate) => candidate.id === agent)?.choices ?? [];
      const options: Record<string, string> = {};
      for (const [key, value] of Object.entries(body.options && typeof body.options === "object" ? body.options : {})) {
        if (typeof value === "string" && offered.some((choice) => choice.id === key && choice.values.some((v) => v.value === value))) options[key] = value;
      }
      // A phone takes freedom back, it never grants it (the same rule as its settings): "don't ask" and a
      // mode that acts unasked only for an agent already set at the computer to approve by itself.
      const rival = typeof body.rival === "string" && body.rival && body.rival !== agent ? body.rival : undefined;
      for (const id of [agent, ...(rival ? [rival] : [])]) {
        if (this.mayAllow(id)) continue;
        if (body.permissions === "allow") throw new Error("From the phone a task can only be made to ask more. To let it act without asking, set that on the computer.");
        // The same allowlist as for everything else that is not the app (src/freedom.ts).
        if (id === agent && Object.entries(options).some(([key, value]) => !mayChoose(key, value))) throw new Error("That setting lets the agent do more without asking. It can only be chosen on the computer.");
      }
      const runAt = Number(body.runAt);
      const base = {
        prompt, title: short(body.title, 120).trim() || undefined, cwd: project.path, manager: "you", kind: typeof body.kind === "string" && body.kind ? body.kind : undefined,
        permissions: body.permissions === "ask" || body.permissions === "allow" ? body.permissions : undefined,
        capture: body.capture === true || undefined, screenOnFinish: body.screen === true && this.config?.remote.screen === true ? true : undefined,
        runAt: Number.isFinite(runAt) && runAt > Date.now() ? runAt : undefined,
      } as const;
      // The same task for two agents, side by side in copies of their own.
      if (rival) {
        if (agent === "auto") throw new Error("To compare, choose the first agent yourself.");
        const group = `g${Date.now().toString(36)}`;
        const first = this.hub.create({ ...base, agent, options: Object.keys(options).length ? options : undefined, isolate: true, compareId: group });
        const second = this.hub.create({ ...base, agent: rival, isolate: true, compareId: group });
        for (const task of [first, second]) this.attach(task.id, pictures);
        return { id: first.id, ids: [first.id, second.id] };
      }
      const reviewer = typeof body.reviewer === "string" && body.reviewer ? body.reviewer : undefined;
      const request = {
        ...base, agent, options: Object.keys(options).length ? options : undefined, isolate: body.isolate === true || undefined,
        pipeline: reviewer ? { reviewer, maxRounds: Math.min(Math.max(Number(body.rounds) || 2, 1), 5) } : undefined,
        batchId: also.length ? `b${Date.now().toString(36)}` : undefined,
      };
      const task = this.hub.create(request);
      this.attach(task.id, pictures);
      if (!also.length) return { id: task.id, status: task.status };
      const ids = [task.id];
      for (const cwd of also) {
        const next = this.hub.create({ ...request, cwd });
        this.attach(next.id, pictures);
        ids.push(next.id);
      }
      return { id: task.id, status: task.status, ids };
    }
    if (path === "/api/folders" && !post) return this.browse(short(url.searchParams.get("path"), 1000));
    const picture = path.match(/^\/api\/tasks\/([\w-]+)\/(?:images\/([\w.-]+)|shot\/(before|after))$/);
    if (picture && !post) {
      // Answered with the picture itself, so the page can show it with an <img>.
      const [, id, file, which] = picture as unknown as [string, string, string | undefined, string | undefined];
      if (!this.hub.get(id)) throw new Error("That task is no longer in the list.");
      const found = file ? this.hub.imageFile(id, file) : { path: shotPath(id, which as "before" | "after"), type: "image/png" };
      if (!found || !existsSync(found.path)) throw new Error("No such picture.");
      return new Response(Bun.file(found.path), { headers: { "content-type": found.type, "cache-control": "private, max-age=86400", "x-content-type-options": "nosniff" } });
    }
    if (path === "/api/screen" && !post) {
      if (this.config?.remote.screen !== true) throw new Error("Seeing the screen from the phone is turned off. Turn it on on the computer: Settings, Phone.");
      this.screening ??= (async () => {
        // What a task's picture of the screen and an agent's screen_capture go through first: the
        // stop switch, and the guard against password and other private windows (daemon.ts).
        await this.hub.screenGate();
        const out = join(SHOTS_DIR, `screen-${Date.now().toString(36)}.jpg`);
        return (await this.capture(out)) && existsSync(out) ? out : undefined;
      })().finally(() => (this.screening = undefined));
      const taken = await this.screening;
      if (!taken) throw new Error("The screen could not be captured. It can only be seen while someone is signed in and the computer is not locked.");
      return new Response(Bun.file(taken), { headers: { "content-type": "image/jpeg", "cache-control": "no-store", "x-content-type-options": "nosniff" } });
    }
    // ---- task reports (src/report.ts) ----
    const reportRoute = path.match(/^\/api\/tasks\/([\w-]+)\/report(?:\/(file|regenerate))?$/);
    if (reportRoute) {
      const [, id, what] = reportRoute as unknown as [string, string, string | undefined];
      const reports = this.sources.reports;
      if (!reports) throw new Error("Reports are not available.");
      if (!what && !post) return this.reportFor(id) ?? { report: null };
      if (what === "regenerate" && post) {
        reports.regenerate(id);
        return this.reportFor(id) ?? { report: null };
      }
      if (what === "file" && !post) {
        const found = reports.file(id, short(url.searchParams.get("name"), 200));
        if (!found) throw new Error("That part of the report does not exist.");
        // A report's HTML holds what agents wrote; it is shown as a document that cannot run anything,
        // and without links to other ports of this computer's address (withoutOwnLinks).
        if (/^text\/html/i.test(found.type)) {
          const page = withoutOwnLinks(await Bun.file(found.path).text(), this.ownHosts());
          return new Response(page, { headers: { "content-type": found.type, "cache-control": "private, max-age=300", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "content-security-policy": REPORT_POLICY } });
        }
        return new Response(Bun.file(found.path), { headers: { "content-type": found.type, "cache-control": "private, max-age=300", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "content-security-policy": REPORT_POLICY } });
      }
      throw new Error("not found");
    }
    // ---- end of task reports ----
    const one = path.match(/^\/api\/tasks\/([\w-]+)$/);
    if (one && !post) {
      const found = this.hub.get(one[1]!);
      if (!found) throw new Error("That task is no longer in the list.");
      const t = this.withAsk(found);
      const working = t.status === "running" || t.status === "needs_approval";
      const open = !t.worktree || t.worktree.state === "active";
      const label = (id: string) => this.hub.agents().find((agent) => agent.id === id)?.label ?? id;
      return {
        id: t.id, title: t.title, status: t.status, agent: t.agent, kind: t.kind, project: this.nameOf(taskRoot(t), t.cwd), manager: t.manager,
        limitHit: t.limitHit, canResume: Boolean(t.limitHit) && FINISHED.has(t.status) && Boolean(t.sessionId), scheduledReason: t.scheduledReason, runAt: t.runAt,
        createdAt: t.createdAt, startedAt: t.startedAt, endedAt: t.endedAt, turns: t.turns, toolCalls: t.toolCalls, phase: t.phase,
        // What an agent answered and did may hold a secret it read: redacted, as a task's steps are.
        prompt: short(t.prompt, 8000), output: redactCut(t.output, 20_000), error: redact(t.error),
        // The whole conversation, newest last: what was said to it, what it answered, what it did.
        log: t.log.slice(-80).map((entry) => ({ type: entry.type, t: entry.t, status: entry.status, from: entry.from, text: redactCut(entry.text, entry.type === "text" || entry.type === "user" ? 4000 : 300) })),
        model: t.settings?.model, effort: t.settings?.effort ?? t.settings?.reasoning_effort, mode: t.settings?.mode,
        usage: t.usage, files: t.filesChanged.slice(0, 60).map(fileName), changes: t.changes.length,
        permissions: t.permissions ?? this.hub.getConfig().agents[t.agent]?.permissions ?? "allow",
        // Started outside the app: the phone may make it ask, never let it act unasked (Hub.setPermissions).
        outside: t.outside,
        pendingPermission: t.pendingPermission ? { id: t.pendingPermission.id, title: t.pendingPermission.title, detail: t.pendingPermission.detail, complete: phoneMayAllow(t.pendingPermission), options: t.pendingPermission.options.map((o) => ({ id: o.optionId, name: o.name, kind: o.kind })) } : undefined,
        images: (t.images ?? []).map((image) => ({ file: image.file, caption: image.caption, source: image.source, at: image.at })),
        shots: t.shots,
        worktree: t.worktree && !t.worktree.pending ? { state: t.worktree.state, summary: t.worktree.summary, files: t.worktree.files?.length } : undefined,
        check: t.check && t.check.status !== "running" ? { status: t.check.status, command: t.check.command, output: redactCut(t.check.output, 4000) } : undefined,
        pipeline: t.pipeline ? { state: t.pipeline.state, reviewer: label(t.pipeline.reviewer), round: t.pipeline.round, maxRounds: t.pipeline.maxRounds, note: t.pipeline.note } : undefined,
        committed: t.committed,
        reviewOf: t.reviewOf, parentId: t.parentId,
        children: this.hub.list().filter((other) => other.parentId === t.id || other.reviewOf === t.id).map((other) => ({ id: other.id, title: other.title, status: other.status, agent: other.agent, review: other.reviewOf === t.id })),
        compare: t.compareId ? this.hub.list().filter((other) => other.compareId === t.compareId && other.id !== t.id).map((other) => ({ id: other.id, agent: other.agent, status: other.status })) : [],
        canMessage: FINISHED.has(t.status) && Boolean(t.sessionId) && open,
        canInterrupt: working,
        canPause: ["scheduled", "queued", "running", "needs_approval"].includes(t.status),
        canUnpause: t.status === "paused",
        canStop: ACTIVE.has(t.status),
        canRerun: FINISHED.has(t.status),
        canReview: t.status === "done" && (!t.worktree || t.worktree.state !== "discarded"),
        canCommit: FINISHED.has(t.status) && t.worktree?.state !== "active" && t.worktree?.state !== "discarded" && !t.committed && (t.filesChanged.length > 0 || Boolean(t.worktree?.files?.length)),
        canCapture: open,
        // What it is waiting on right now: a command, the project's check, its reviewer.
        waits: ACTIVE.has(t.status) ? this.sources.taskWaits?.(t.id)?.map((wait) => ({ ...wait, detail: wait.detail ? short(wait.detail, 600) : undefined })) : undefined,
        report: this.reportFor(t.id)?.report ?? null,
        // ---- seeing and deciding ----
        routeReason: short(t.routeReason, 400) || undefined, planSteps: t.plan?.slice(0, 40).map((step) => ({ text: short(step.content, 300), status: step.status })),
        reviewId: t.pipeline?.reviewId, isolated: Boolean(t.worktree), rivals: t.compareId ? this.rivals(t.compareId) : undefined,
        reviewed: ((other) => other && { id: other.id, title: short(other.title, 200), agent: other.agent, canMessage: FINISHED.has(other.status) && Boolean(other.sessionId) && (!other.worktree || other.worktree.state === "active") })(t.reviewOf ? this.hub.get(t.reviewOf) : undefined),
        plan: t.planId ? { id: t.planId } : undefined, canDecide: t.worktree?.state === "active" && !t.worktree.pending && FINISHED.has(t.status),
        // ---- end of seeing and deciding ----
      };
    }
    if (path === "/api/live/resume" && post) {
      if (!this.sources.resumeOutside) throw new Error("Not available.");
      return { id: this.sources.resumeOutside(String(body.id ?? "")).id };
    }
    if (path === "/api/live/continue" && post) {
      if (!this.sources.continueOutside) throw new Error("Not available.");
      const message = short(body.message, 20_000).trim();
      if (!message) throw new Error("Write what it should do next.");
      return { id: this.sources.continueOutside(String(body.id ?? ""), message).id };
    }
    // ---- stopping and dismissing agents Switchyard did not start ----
    if (path === "/api/live/stop" && post) {
      if (!this.sources.stopOutside) throw new Error("Not available.");
      return this.sources.stopOutside(short(body.id, 300));
    }
    if (path === "/api/live/stop-wait" && post) {
      if (!this.sources.stopWait) throw new Error("Not available.");
      return this.sources.stopWait(short(body.id, 300), short(body.waitId, 300));
    }
    if ((path === "/api/live/dismiss" || path === "/api/live/undismiss") && post) {
      if (!this.sources.dismissOutside) throw new Error("Not available.");
      return this.sources.dismissOutside(short(body.id, 300), path === "/api/live/dismiss");
    }
    if (path === "/api/watch" && post) {
      if (!this.sources.setWatch) throw new Error("Not available.");
      this.sources.setWatch(String(body.id ?? ""), body.on !== false);
      return { ok: true };
    }
    if (path === "/api/stop-all" && post) return { stopped: await this.hub.cancelAll() };
    // ---- Sleep and wake (src/power.ts) ----
    // The app keeps what /api/power answers, so it can wake the computer once it is asleep and this
    // page cannot be reached. It holds the relay's secret: only a paired phone ever gets here.
    if (path === "/api/power" && !post) {
      if (!this.sources.power) throw new Error("Not available.");
      return this.sources.power.wake();
    }
    if (path === "/api/power/sleep" && post) {
      if (!this.sources.power) throw new Error("Not available.");
      try {
        return this.sources.power.sleep({ delaySeconds: body.delaySeconds, force: body.force === true });
      } catch (err) {
        // Work would be cut off: the page asks whether to go ahead anyway.
        if (err instanceof PowerError && err.refused) throw new Conflict(err.message);
        throw err;
      }
    }
    // ---- end of sleep and wake ----
    if (path === "/api/sessions" && !post) return { sessions: (this.sources.sessions?.(short(url.searchParams.get("q"), 200)) ?? []).slice(0, 30) };
    const planDo = path.match(/^\/api\/plans\/([\w-]+)\/(apply|discard|stop)$/);
    if (planDo && post) {
      if (!this.sources.planAction) throw new Error("Not available.");
      await this.sources.planAction(planDo[1]!, planDo[2] as "apply" | "discard" | "stop");
      return { ok: true };
    }
    // A plan is drafted by an agent that first reads the project, then shown for approval, then started.
    if (path === "/api/plans/draft" && post) {
      if (!this.sources.draftPlan) throw new Error("Not available.");
      const project = this.knownProject(body.cwd);
      const goal = short(body.goal, 8000).trim();
      if (!goal) throw new Error("Describe what you want built.");
      for (const [key, draft] of this.drafts) if (Date.now() - draft.at > 60 * 60_000 || this.drafts.size > 8) this.drafts.delete(key);
      const id = `d${randomBytes(6).toString("hex")}`;
      const draft: { goal: string; cwd: string; at: number; steps?: StepDraft[]; error?: string } = { goal, cwd: project.path, at: Date.now() };
      this.drafts.set(id, draft);
      void this.sources.draftPlan(goal, project.path, this.knownAgent(body.agent)).then((steps) => { draft.steps = steps; }, (err) => { draft.error = err instanceof Error ? err.message : String(err); });
      return { id };
    }
    const drafted = path.match(/^\/api\/plans\/draft\/([\w-]+)$/);
    if (drafted && !post) {
      const draft = this.drafts.get(drafted[1]!);
      if (!draft) throw new Error("That draft is gone. Ask for the plan again.");
      return {
        state: draft.error ? "failed" : draft.steps ? "ready" : "working", error: draft.error, project: this.nameOf(projectRoot(draft.cwd), draft.cwd),
        steps: draft.steps?.map((step) => ({ title: short(step.title, 120), prompt: short(step.prompt, 20_000), kind: step.kind, agent: step.agent, after: step.dependsOn.map(stepIndex).filter((index) => index >= 0) })),
      };
    }
    if (path === "/api/plans" && post) {
      const draft = this.drafts.get(String(body.draft ?? ""));
      if (!draft?.steps || !this.sources.startPlan) throw new Error("That draft is gone. Ask for the plan again.");
      // The goal and the folder stay the draft's. The steps may come back changed by the user, each field checked.
      const plan = await this.sources.startPlan({ goal: draft.goal, cwd: draft.cwd, steps: body.edited === undefined ? draft.steps : this.editedSteps(body.edited) });
      this.drafts.delete(String(body.draft));
      return { id: plan.id };
    }
    if (path === "/api/schedules" && post) {
      if (!this.sources.addSchedule) throw new Error("Not available.");
      const project = this.knownProject(body.cwd);
      // Only what a schedule is made of is taken from the phone: never an id, and never what the scheduler keeps track of itself.
      // The agent and the kind of work are checked as when a schedule is changed: one set up here, or none.
      const made = this.sources.addSchedule({
        name: short(body.name, 80), prompt: short(body.prompt, 20_000), cwd: project.path, agent: this.knownAgent(body.agent) ?? "auto",
        kind: this.knownKind(body.kind), every: body.every, time: body.time, weekday: body.weekday, hours: body.hours, enabled: true, isolate: body.isolate === true,
      });
      return { id: made.id };
    }
    const scheduleDo = path.match(/^\/api\/schedules\/([\w-]+)\/(run|pause|resume|delete)$/);
    if (scheduleDo && post) {
      const [, id, verb] = scheduleDo as unknown as [string, string, string];
      const known = this.sources.schedules?.().find((s) => s.id === id);
      if (!known) throw new Error("That schedule no longer exists.");
      // Running it, letting it run again, or deleting it is work in its folder, judged as changing it is:
      // only in a folder the phone may use. Pausing one anywhere only takes work away.
      if (verb !== "pause" && !this.mayWorkIn(known.cwd)) throw new Error("That schedule works in a folder that is not open to the phone. Change it on the computer.");
      if (verb === "delete") {
        if (!this.sources.removeSchedule) throw new Error("Not available.");
        this.sources.removeSchedule(id);
        return { ok: true };
      }
      if (verb === "run") return { id: this.sources.runSchedule!(id).id };
      this.sources.setSchedule!(id, verb === "resume");
      return { ok: true };
    }
    // ---- giving and steering work ----
    // The answer to a question an agent asked: one of its choices, or the user's own words where it takes them.
    if (path === "/api/asks/answer" && post) {
      if (!this.sources.answerAsk || !this.sources.asks) throw new Error("Not available.");
      if (typeof body.id !== "string" || typeof body.answer !== "string") throw new Error("Give the question and its answer.");
      const answer = short(body.answer, 4000).trim();
      if (!answer) throw new Error("Write an answer first.");
      const open = this.sources.asks().find((ask) => ask.id === body.id);
      if (!open) throw new Conflict("That question was already answered.");
      if (!open.freeText && !open.options.includes(answer)) throw new Conflict("That answer is not offered any more.");
      const refused = this.askRefusal(open, answer);
      if (refused) throw new Conflict(refused);
      this.sources.answerAsk(open.id, answer);
      return { ok: true };
    }
    // One piece of a picture to send with a task or a message. Answers with an id, never with where it is kept.
    if (path === "/api/pictures" && post) return this.pictures.add({ id: body.id, data: body.data, last: body.last });
    // A message with pictures: their paths go into its text, and they are shown with the task.
    const withPics = path.match(/^\/api\/tasks\/([\w-]+)\/(?:message|interrupt|unpause)$/);
    if (withPics && post && body.pictures !== undefined) {
      const paths = this.pictures.take(body.pictures);
      if (typeof body.text !== "string" || !body.text.trim()) throw new Error("Write what the pictures are for.");
      if (!this.hub.get(withPics[1]!)) throw new Error("That task is no longer in the list.");
      body = { ...body, text: withPictures(short(body.text, 19_000).trim(), paths), pictures: undefined };
      const answer = await this.api(url, post, body);
      this.attach(withPics[1]!, paths);
      return answer;
    }
    // A plan's steps in full: the list the phone keeps has only their titles.
    const planRead = path.match(/^\/api\/plans\/([\w-]+)$/);
    if (planRead && !post) {
      const plan = this.sources.plans?.().find((p) => p.id === planRead[1]);
      if (!plan) throw new Error("That plan is no longer in the list.");
      return { steps: plan.steps.map((step) => ({ title: short(step.title, 120), prompt: short(step.prompt, 20_000), kind: step.kind, agent: step.agent })) };
    }
    const planRetry = path.match(/^\/api\/plans\/([\w-]+)\/retry$/);
    if (planRetry && post) {
      if (!this.sources.retryStep) throw new Error("Not available.");
      const plan = this.sources.plans?.().find((p) => p.id === planRetry[1]);
      const step = Number.isInteger(body.step) ? plan?.steps[body.step] : undefined;
      if (!plan || !step) throw new Error("That step no longer exists.");
      await this.sources.retryStep(plan.id, step.id);
      return { ok: true };
    }
    const scheduleOne = path.match(/^\/api\/schedules\/([\w-]+)$/);
    if (scheduleOne) {
      const known = this.sources.schedules?.().find((s) => s.id === scheduleOne[1]);
      if (!known) throw new Error("That schedule no longer exists.");
      // What starts it is told in words only: a web request's address holds a secret.
      if (!post) return { id: known.id, name: known.name, prompt: known.prompt, cwd: known.cwd, project: this.nameOf(projectRoot(known.cwd), known.cwd), agent: known.agent, kind: known.kind, isolate: known.isolate, every: known.every, time: known.time, weekday: known.weekday, hours: known.hours, trigger: known.trigger ? describeTrigger(known.trigger) : undefined, mine: this.mayWorkIn(known.cwd) };
      if (!this.sources.changeSchedule) throw new Error("Not available.");
      // Its folder must be one the phone may use even when it is not changed: other words for a schedule are other work in that folder.
      const project = this.knownProject(body.cwd ?? known.cwd);
      const prompt = typeof body.prompt === "string" ? body.prompt.trim().slice(0, 20_000) : "";
      if (!prompt) throw new Error("Write what should be done.");
      const fields: Partial<Schedule> = {
        name: typeof body.name === "string" ? body.name.trim().slice(0, 80) : known.name, prompt, cwd: project.path, isolate: body.isolate === true,
        agent: body.agent === known.agent ? known.agent : this.knownAgent(body.agent) ?? "auto", kind: body.kind === known.kind ? known.kind : this.knownKind(body.kind),
      };
      if (!known.trigger) {
        if (!RHYTHMS.includes(body.every)) throw new Error("Choose how often it runs.");
        if (body.every !== "hours" && !(typeof body.time === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(body.time))) throw new Error("Choose a time of day.");
        if (body.every === "week" && !(Number.isInteger(body.weekday) && body.weekday >= 0 && body.weekday <= 6)) throw new Error("Choose a day of the week.");
        if (body.every === "hours" && !(Number.isInteger(body.hours) && body.hours >= 1 && body.hours <= 168)) throw new Error("Between 1 and 168 hours.");
        Object.assign(fields, { every: body.every, ...(body.every === "hours" ? { hours: body.hours } : { time: body.time }), ...(body.every === "week" ? { weekday: body.weekday } : {}) });
      }
      this.sources.changeSchedule(known.id, fields);
      return { id: known.id };
    }
    // The assistant, typed to and read: nothing is said aloud on the computer. The answer to a command comes with a later GET.
    if (path === "/api/voice" && !post) {
      if (!this.sources.voice) throw new Error("Not available.");
      return this.sources.voice().view(phone);
    }
    if (path === "/api/voice/command" && post) {
      if (!this.sources.voice) throw new Error("Not available.");
      if (typeof body.text !== "string") throw new Error("Write what you want to ask.");
      const text = short(body.text, 2000).trim();
      if (!text) throw new Error("Write what you want to ask.");
      const { settled, ...view } = this.sources.voice().command(text, undefined, phone);
      void settled.catch(() => {});
      return view;
    }
    if (path === "/api/voice/confirm" && post) {
      if (!this.sources.voice) throw new Error("Not available.");
      if (typeof body.yes !== "boolean") throw new Error("Answer yes or no.");
      try {
        return await this.sources.voice().confirm(body.yes, undefined, phone);
      } catch (err) {
        if (err instanceof PhoneVoiceGone) throw new Conflict(err.message);
        throw err;
      }
    }
    // ---- end of giving and steering work ----
    const commitInfo = path.match(/^\/api\/tasks\/([\w-]+)\/commit$/);
    // The phone is told whether the branch is one it may not commit onto, so the remote is asked too.
    if (commitInfo && !post) return this.hub.commitInfo(commitInfo[1]!, { askRemote: true });
    const action = path.match(/^\/api\/tasks\/([\w-]+)\/(permission|cancel|message|apply|discard|resume|start|pause|unpause|kill|interrupt|permissions|rerun|review|capture|commit|commit-message)$/);
    if (action && post) {
      const [, id, verb] = action as unknown as [string, string, string];
      if (verb === "rerun") {
        // Run again from the phone, a task asks first unless the computer lets that agent act by itself:
        // "allow" set at the desk must not pass to another agent, or to new instructions.
        const agent = typeof body.agent === "string" && body.agent.trim() ? body.agent.trim() : this.hub.get(id)?.agent ?? "";
        return { id: this.hub.rerun(id, { agent: typeof body.agent === "string" ? body.agent : undefined, prompt: typeof body.prompt === "string" ? short(body.prompt, 20_000) : undefined, ask: !this.mayAllow(agent) }).id };
      }
      if (verb === "review") {
        const t = this.hub.get(id);
        if (!t) throw new Error("That task is no longer in the list.");
        const review = this.hub.create({ reviewOf: id, agent: typeof body.agent === "string" ? body.agent : "auto", kind: "review", manager: "you", cwd: t.cwd, note: short(body.note, 2000) || undefined, permissions: body.permissions === "ask" ? "ask" : undefined });
        return { id: review.id };
      }
      if (verb === "capture") {
        // What is on the screen may have nothing to do with the task; it leaves the computer only when that is switched on.
        if (body.kind === "screen" && this.config?.remote.screen !== true) throw new Error("Pictures of the screen are turned off for the phone (Settings, Phone).");
        const target = typeof body.target === "string" && body.target.trim() ? short(body.target, 2000).trim() : undefined;
        if (body.kind === "screen") return { file: (await this.hub.captureFor(id, "screen")).file };
        const t = this.hub.get(id);
        if (!t) throw new Error("That task is no longer in the list.");
        const preview = this.hub.profile(t.projectRoot ?? t.worktree?.repo ?? t.cwd)?.preview;
        if (target) {
          const why = phoneCaptureRefused(target, t.cwd, preview);
          if (why) throw new Error(why);
        }
        // What the page loads in turn is held to the same rule as the address the phone named (src/remote-capture.ts).
        const shoot = async (address: string, out: string) => {
          const taken = await capturePhonePage(address, out, { preview, folder: t.cwd });
          if (!taken.ok && taken.refused.length) throw new Error(taken.why ?? "The page reaches outside the task's own pages and files.");
          return taken.ok;
        };
        const image = await this.hub.captureFor(id, "page", target, undefined, shoot);
        return { file: image.file };
      }
      if (verb === "commit-message") return { message: await this.hub.commitMessage(id) };
      if (verb === "commit") {
        // Pushing the branch that is checked out and asking to merge it into itself helps nobody; the desktop asks for a branch too.
        if (body.pullRequest === true && !(typeof body.newBranch === "string" && body.newBranch.trim())) throw new Error("A pull request needs a new branch. Name one first.");
        // From the phone nothing is committed onto the main branch, and a new branch is made without switching the computer to it (src/gitops.ts).
        const t = await this.hub.commitTask(id, { message: short(body.message, 5000), newBranch: typeof body.newBranch === "string" && body.newBranch.trim() ? body.newBranch.trim() : undefined, push: body.push === true, pullRequest: body.pullRequest === true, fromPhone: true });
        return { committed: t.committed };
      }
      if (verb === "cancel") await this.hub.cancel(id);
      else if (verb === "kill") this.hub.kill(id);
      else if (verb === "pause") this.hub.pause(id);
      else if (verb === "unpause") this.hub.unpause(id, typeof body.text === "string" ? short(body.text, 20_000) : undefined);
      else if (verb === "interrupt") this.hub.interrupt(id, short(body.text, 20_000));
      else if (verb === "permissions") {
        if (body.mode === "allow" && !this.mayAllow(this.hub.get(id)?.agent ?? "")) throw new Error("From the phone a task can only be made to ask more. To let it act without asking, set that on the computer.");
        this.hub.setPermissions(id, body.mode, true);
      }
      else if (verb === "message") this.hub.send(id, short(body.text, 20_000));
      else if (verb === "apply") await this.hub.apply(id);
      else if (verb === "discard") await this.hub.discard(id);
      else if (verb === "resume") this.hub.resume(id);
      else if (verb === "start") this.hub.startNow(id);
      else {
        // The answer must name the question it was given for: the agent's own, or a tool's waiting in the same task.
        const task = this.hub.get(id);
        const pending = task && typeof body?.ask === "string" ? this.requestsOf(task).find((asked) => asked.id === body.ask) : undefined;
        if (!pending) throw new Conflict("That request was already answered.");
        const own = task?.pendingPermission?.id === pending.id ? pending : undefined;
        // A particular answer ("allow always", say), or simply allow or deny.
        const chosen = typeof body.option === "string" ? pending.options.find((o) => o.optionId === body.option) : undefined;
        if (typeof body.option === "string" && !chosen) throw new Conflict("That answer is not offered any more.");
        // A plain Allow is "allow once", and nothing wider: a plan's approval lists "allow, and stop asking"
        // before "allow once", and a tap from the phone, the widget or a notification must not switch an
        // agent to auto mode. A request that offers no way to allow just once is answered at the computer.
        // So is a plain Deny: it never becomes "deny always", a standing answer too, which a tap on a
        // notification must not give. The page can still offer that answer by its name (`option`).
        const answer = chosen?.optionId ?? pending.options.find((o) => o.kind === (body.allow === true ? "allow_once" : "reject_once"))?.optionId;
        if (!answer && body.allow === true) throw new Error("This can only be allowed at the computer: it offers no way to allow it just once.");
        if (!answer) throw new Error("This can only be denied at the computer: it offers no way to deny it just once.");
        // The phone's rules for an answer (phoneAnswerRefusal), whatever the page or the app offered.
        const refused = this.taskAnswerRefusal(task!, pending, answer);
        if (refused) throw new Conflict(refused);
        if (own) this.hub.resolvePermission(id, answer, pending.id);
        else if (answer) this.sources.answerToolAsk?.(pending.id, answer); // policy
      }
      return { ok: true };
    }
    return undefined;
  }

  /**
   * Why the phone may not give this answer to a request a task waits on, or undefined. A standing
   * answer ("allow always", "use auto mode", "for this session") gives freedom: from the phone only
   * for the agent's own request, of an agent the computer already lets act by itself, and never
   * for Switchyard's tools. Nobody allows what they cannot read: a request cut short, or with
   * characters that make it read otherwise than it runs, is allowed at the computer.
   */
  private taskAnswerRefusal(task: Task, pending: NonNullable<Task["pendingPermission"]>, optionId: string): string | undefined {
    const own = task.pendingPermission?.id === pending.id;
    return phoneAnswerRefusal(pending, answerOf(pending.options.find((o) => o.optionId === optionId)?.kind), own && this.mayAllow(task.agent));
  }

  /**
   * Why the phone may not give this answer to a question an agent or a tool asked, or undefined. A
   * request to act (a tool's, a secret's: kind "permission") is allowed once or denied, never for
   * longer, and allowed only when shown whole. Any other question takes any answer it offers.
   */
  private askRefusal(open: Pick<Ask, "kind" | "question" | "detail" | "complete">, answer: string): string | undefined {
    if (open.kind !== "permission") return undefined;
    return phoneAnswerRefusal({ title: open.question, detail: open.detail, complete: open.complete }, answer === DENY ? "deny" : answer === ALLOW_ONCE ? "once" : "standing");
  }

  /**
   * Why an answer the voice assistant gives for a phone's command is not one the phone may give, or
   * undefined when it is. She answers through the daemon's own routes (POST /tasks/:id/permission,
   * POST /tools/asks/answer), which take any answer from the computer, so her calls are held here to
   * the rules of the phone's page (src/phone-voice.ts asks before each). What cannot be found is refused.
   */
  voiceAnswerRefusal(route: string, body: unknown): string | undefined {
    const asked = (body ?? {}) as Record<string, unknown>;
    const permission = route.match(/^\/tasks\/([^/]+)\/permission$/);
    if (permission) {
      const task = this.hub.get(decodeURIComponent(permission[1]!));
      const pending = task && typeof asked.askId === "string" ? this.requestsOf(task).find((one) => one.id === asked.askId) : undefined;
      if (!task || !pending) return "That request was already answered.";
      if (typeof asked.optionId !== "string" || !pending.options.some((o) => o.optionId === asked.optionId)) return "That answer is not offered any more.";
      return this.taskAnswerRefusal(task, pending, asked.optionId);
    }
    if (route === "/tools/asks/answer") {
      const open = this.sources.asks?.().find((one) => one.id === asked.id);
      if (!open) return "That question was already answered.";
      return typeof asked.answer === "string" ? this.askRefusal(open, asked.answer) : "Give the question and its answer.";
    }
    return undefined;
  }

  /** Every request a task waits on: its agent's own, and a tool's (policy) while the task is under way. */
  private requestsOf(task: { id: string; status: string; pendingPermission?: Task["pendingPermission"] }): NonNullable<Task["pendingPermission"]>[] {
    const tool = ACTIVE.has(task.status) ? this.sources.toolAsk?.(task.id) : undefined;
    return [task.pendingPermission, tool].filter((asked): asked is NonNullable<Task["pendingPermission"]> => Boolean(asked)).filter((asked, index, all) => all.findIndex((other) => other.id === asked.id) === index);
  }

  /** policy: a task whose tool waits for the user's word shows that as its open request, when it has none of its own. */
  private withAsk<T extends { id: string; status: string; pendingPermission?: Task["pendingPermission"] }>(task: T): T {
    const ask = task.pendingPermission || !ACTIVE.has(task.status) ? undefined : this.sources.toolAsk?.(task.id);
    return ask ? { ...task, pendingPermission: ask } : task;
  }

  /** The agent a phone named, when it is one that is set up here; undefined for "auto" and for none. */
  private knownAgent(id: unknown): string | undefined {
    if (id === undefined || id === null || id === "" || id === "auto") return undefined;
    const agent = this.hub.agents().find((candidate) => candidate.enabled && candidate.id === id);
    if (!agent) throw new Error("Choose one of the agents in the list.");
    return agent.id;
  }

  /** A kind of work some agent here is set up for, or "" for none in particular. */
  private knownKind(kind: unknown): string {
    if (kind === undefined || kind === null || kind === "") return "";
    if (typeof kind === "string" && this.hub.agents().some((agent) => agent.kinds.includes(kind))) return kind;
    throw new Error("Choose one of the kinds of work in the list.");
  }

  /** The steps of a drafted plan as the user changed them on the phone. A step can wait only for earlier ones. */
  private editedSteps(edited: unknown): StepDraft[] {
    if (!Array.isArray(edited) || !edited.length || edited.length > 12) throw new Error("A plan has between 1 and 12 steps.");
    return edited.map((step: any, index) => {
      const title = typeof step?.title === "string" ? step.title.trim().slice(0, 90) : "";
      const prompt = typeof step?.prompt === "string" ? step.prompt.trim().slice(0, 20_000) : "";
      if (!prompt) throw new Error(`Step ${index + 1} has no instructions.`);
      const after = Array.isArray(step.after) ? [...new Set(step.after as unknown[])] : [];
      if (after.some((n) => !Number.isInteger(n) || (n as number) < 0 || (n as number) >= index)) throw new Error(`Step ${index + 1} can only wait for an earlier step.`);
      return { title: title || `Step ${index + 1}`, prompt, kind: this.knownKind(step.kind), agent: this.knownAgent(step.agent) ?? "auto", dependsOn: after.map((n) => `s${(n as number) + 1}`) };
    });
  }

  /**
   * The questions agents wait on, for the phone. A request to use a tool that a task's own page
   * already shows with its answers (withAsk) is left out, so nothing is asked twice.
   */
  private openAsks(): { id: string; from: string; taskId?: string; question: string; detail?: string; complete?: boolean; options: string[]; freeText: boolean; at: number; kind?: Ask["kind"] }[] {
    return (this.sources.asks?.() ?? []).filter((ask) => {
      const task = ask.kind === "permission" && ask.taskId ? this.hub.get(ask.taskId) : undefined;
      return !task || this.withAsk(task).pendingPermission?.id !== ask.id;
    }).slice(-20).map((ask) => ({
      id: ask.id, from: short(ask.from, 160), taskId: ask.taskId && this.hub.get(ask.taskId) ? ask.taskId : undefined, question: short(ask.question, 600),
      // A request to use a tool goes whole (it is at most MAX_PERMISSION_DETAIL long): what is allowed is what was read.
      detail: ask.detail ? short(ask.detail, ask.kind === "permission" ? 16_000 : 2000) : undefined,
      complete: ask.kind === "permission" ? phoneMayAllow({ title: ask.question, detail: ask.detail, complete: ask.complete }) : undefined,
      options: ask.options, freeText: ask.freeText, at: ask.at, kind: ask.kind,
    }));
  }

  private nameOf(root: string, folder?: string): string {
    return this.sources.label?.(root, folder) ?? projectName(root);
  }

  /** Forgets one phone: the one holding this token. The others stay paired. */
  forget(token: string): void {
    const digest = hash(token);
    for (const stream of [...this.streams]) if (sameText(stream.hash, digest)) stream.close();
    this.sessions = this.sessions.filter((session) => !sameText(session.hash, digest));
    writeJson(SESSIONS_PATH, { sessions: this.sessions }, { mode: 0o600 });
  }

  /**
   * The phone's cookie in a request. A page on another port of this address can set a cookie of the
   * same name (cookies are not kept apart by port), and the browser may send that one first: the
   * one that is a paired phone's is the one meant, wherever it stands.
   */
  private tokenOf(req: Request): string | undefined {
    const values = (req.headers.get("cookie") ?? "").split(";").map((part) => part.trim()).filter((part) => part.startsWith(`${COOKIE}=`)).slice(0, 16).map((part) => part.slice(COOKIE.length + 1));
    return values.find((value) => {
      const digest = hash(value);
      return this.sessions.some((session) => sameText(session.hash, digest));
    }) ?? values[0];
  }

  /** What the phone with this cookie is called, for the record of who changed a setting. */
  private nameOfDevice(token: string | undefined): string {
    const digest = token ? hash(token) : "";
    return this.sessions.find((session) => session.hash === digest)?.name ?? "A phone";
  }

  /**
   * The paired phone making this request, if it is one. Its use is noted, now and then. "again" when
   * the cookie is a phone's but the request lacks the pairing's second key: a pairing made before
   * there was one, or a page that lost it. Calls to /api/ need the key (`keyed`); the page itself
   * does not, since it holds nothing of the phone's.
   */
  private known(req: Request, from?: string, keyed = false): Session | "again" | undefined {
    const token = this.tokenOf(req);
    if (!token) return undefined;
    const digest = hash(token);
    const session = this.sessions.find((candidate) => sameText(candidate.hash, digest));
    if (!session) return undefined;
    if (Date.now() - (session.lastSeen ?? session.createdAt) >= this.lifetimeMs) {
      this.expire();
      return undefined;
    }
    // The phone is never this computer: a cookie used from here was taken by something running here.
    // Nor anything else that is not another device of the tailnet (notAPhone).
    if (notAPhone(from ?? "", this.served ?? "")) return undefined;
    if (!session.key) return "again";
    if (keyed) {
      const key = req.headers.get(KEY_HEADER) ?? "";
      if (!key || !sameText(hash(`key:${key}`), session.key)) return "again";
    }
    from = from?.replace(/^::ffff:/i, "");
    const moved = Boolean(from && privateAddress(from) && session.address !== from);
    if (moved) session.address = from;
    if (moved || Date.now() - (session.lastSeen ?? 0) > SEEN_EVERY_MS) {
      session.lastSeen = Date.now();
      this.save();
    }
    return session;
  }

  /**
   * The cookie again, with its lifetime counted from now, once the one the phone holds is a day old.
   * The computer counts `device_days` from the last use, and so does the phone's cookie this way:
   * otherwise a phone in daily use would lose its pairing when the first cookie ran out.
   */
  private renewal(phone: Session, token: string, maxAge: number): Record<string, string> {
    if (Date.now() - (phone.cookieAt ?? phone.createdAt) < COOKIE_RENEW_MS) return {};
    phone.cookieAt = Date.now();
    this.save();
    return { "set-cookie": `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}` };
  }

  /** True when the page should be started again: it is not running, or Tailscale moved it to another address. */
  needsRestart(): boolean {
    const address = tailscaleAddress();
    return Boolean(address) ? !this.server || this.served !== address : Boolean(this.server);
  }

  /**
   * Takes on changed settings. The page is started again only when something it is served with
   * changed: starting it cuts off every phone that is connected, the one that asked included.
   */
  configure(config: Config): void {
    const served = ({ remote }: Config) => JSON.stringify([remote.enabled, remote.port, remote.device_days]);
    if (this.config && served(this.config) === served(config) && Boolean(this.server) === config.remote.enabled) this.config = config;
    else this.apply(config);
  }

  /** Starts, restarts or stops the page to match the config. */
  apply(config: Config): void {
    for (const stream of [...this.streams]) stream.close();
    this.config = config;
    this.server?.stop(true);
    this.server = undefined;
    this.served = undefined;
    if (!config.remote.enabled) return void (this.status = { reason: "Turned off." });
    tailnet.at = 0; // look again: the address is about to be served
    const { address, reason } = tailscaleState();
    if (!address) return void (this.status = { reason: reason ?? "Tailscale is not connected on this computer." });
    const host = `${address}:${config.remote.port}`;
    // Looked up now, while nothing waits on it: requests then compare with what was found.
    tailscaleName(true);
    const maxAge = Math.round((config.remote.device_days * DAY) / 1000);
    const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });
    try {
      this.server = Bun.serve({
        hostname: address, // never 0.0.0.0: the page is reachable from the tailnet only
        port: config.remote.port,
        // Some calls wait for an agent (a commit message) or for a capture; they get longer than the default.
        idleTimeout: 120,
        // The largest thing a phone sends is a prompt; the default (128 MB) is only room for mischief.
        maxRequestBodySize: 256 * 1024,
        fetch: async (req, server) => {
          const url = new URL(req.url);
          const post = req.method === "POST";
          // Only requests addressed to this address, or to this machine's own MagicDNS name: a page on
          // another site that rebinds its own name to this address (DNS rebinding) sends its own name
          // here, and is turned away.
          const asked = (req.headers.get("host") ?? "").toLowerCase();
          if (asked !== host) {
            const name = tailscaleName();
            if (!name || asked !== `${name}:${config.remote.port}`) return json({ error: "misdirected" }, 421);
          }
          // A request another site makes the browser send carries that site as its origin. For reading
          // too: a page elsewhere must not be able to read the phone's answers, nor load them as a script.
          const origin = req.headers.get("origin");
          const api = url.pathname.startsWith("/api/");
          if ((post || api) && origin && origin !== url.origin) return json({ error: "forbidden" }, 403);
          // Browsers also say where a request comes from: only the page itself, or nothing (typed, the app's own calls).
          // They send these headers only to a secure origin (https or the computer itself), so over the
          // tailnet's plain http this check usually has nothing to read: the origin check above and the
          // cookie's SameSite=Strict are what hold there. It stays for the day the page is served over https.
          const site = req.headers.get("sec-fetch-site");
          if (api && site && site !== "same-origin" && site !== "none") return json({ error: "forbidden" }, 403);

          if (url.pathname === "/pair" && !post) return new Response(PAIR_PAGE, { headers: PAIR_HEADERS });
          if (url.pathname === "/api/pair" && post) {
            // Only a phone pairs: a pairing made from this computer would be something running here.
            if (notAPhone(server.requestIP(req)?.address ?? "", this.served ?? "")) return json({ error: "Pair your phone, not this computer: open the link on the phone." }, 403);
            const asked = ((await req.json().catch(() => ({}))) as any) ?? {};
            const result = this.redeem(asked.code, deviceName(req.headers.get("user-agent") ?? "", /SwitchyardApp|; wv\)/.test(req.headers.get("user-agent") ?? "")), {
              from: server.requestIP(req)?.address ?? "", device: asked.device, replaces: this.tokenOf(req),
            });
            if ("error" in result) return json(result, 400);
            // The key goes to the page that paired, which keeps it for its own address only.
            return json({ ok: true, key: result.key }, 200, { "set-cookie": `${COOKIE}=${result.token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}` });
          }
          // The Android app, for installing it on the phone. It holds nothing secret, and only the tailnet can reach this.
          if (url.pathname === "/app.apk" && !post) {
            const app = androidApp();
            return app
              ? new Response(Bun.file(app.path), { headers: { "content-type": "application/vnd.android.package-archive", "content-disposition": 'attachment; filename="Switchyard.apk"', "cache-control": "no-store" } })
              : json({ error: "This computer has no Android app to offer. Install Switchyard from a release, which carries it, or build it with tools/build-mobile.ps1." }, 404);
          }
          const known = this.known(req, server.requestIP(req)?.address, api && !(byAddress(url) && !post));
          if (!known || known === "again") {
            // A pairing without the second key is made again; the pairing page says why.
            const pair = known === "again" ? "/pair?again=1" : "/pair";
            if (url.pathname === "/" && !post) return new Response(null, { status: 302, headers: { location: pair, "cache-control": "no-store" } });
            return json({ error: known === "again" ? "Pair this phone again." : "unauthorized", ...(known === "again" ? { again: true } : {}) }, 401);
          }
          const phone = known;
          // Any request of the phone's own says it is there: its streams may be sent another STREAM_UNREAD_BYTES.
          if (url.pathname !== "/api/events") this.heardFrom(this.tokenOf(req));
          // The page asks for a commit message or a capture and waits for it.
          // Stopping an agent started elsewhere first asks Windows about its processes.
          if (/\/(commit-message|capture|usage\/refresh|toolchain\/check)$|^\/api\/screen$|^\/api\/live\/stop/.test(url.pathname)) server.timeout(req, 0);
          // The page and its state are what a phone asks for whenever it is used: they carry the renewed cookie.
          if (url.pathname === "/" && !post) return new Response(MOBILE, { headers: { ...MOBILE_HEADERS, ...this.renewal(phone, this.tokenOf(req)!, maxAge) } });
          // The Android app keeps a renewed cookie from its own calls too (it says so), so a phone used
          // only through its widgets and notifications stays paired; an older app would drop it.
          const native = req.headers.get("x-switchyard-renew") === "1";
          if (url.pathname === "/api/events" && !post) {
            // A stream stays open for as long as the phone listens; the beat keeps it from looking idle.
            server.timeout(req, 0);
            const stream = this.listen(this.tokenOf(req)!, Number(url.searchParams.get("after")) || 0, phone.id, () => server.timeout(req, CUT_SECONDS));
            if (native) for (const [name, value] of Object.entries(this.renewal(phone, this.tokenOf(req)!, maxAge))) stream.headers.set(name, value);
            return stream;
          }
          if (url.pathname === "/api/unpair" && post) {
            this.forget(this.tokenOf(req)!);
            return json({ ok: true }, 200, { "set-cookie": `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0` });
          }
          try {
            const body = post ? ((await req.json().catch(() => ({}))) as any) ?? {} : {};
            if (url.pathname === "/api/client" && post) {
              this.usesApp(this.tokenOf(req) ?? "", body.app, body.store);
              return json({ ok: true });
            }
            const answer = await this.api(url, post, body, this.nameOfDevice(this.tokenOf(req)), phone.id);
            if (answer instanceof Response) return answer;
            if (answer !== undefined) return json(answer, 200, (url.pathname === "/api/state" && !post) || native ? this.renewal(phone, this.tokenOf(req)!, maxAge) : {});
          } catch (err) {
            return json({ error: (err as Error).message }, err instanceof Conflict ? 409 : 400);
          }
          return json({ error: "not found" }, 404);
        },
      });
      this.status = { url: `http://${host}` };
      this.served = address;
    } catch (err) {
      this.status = { reason: `Could not start on ${address}:${config.remote.port}: ${(err as Error).message}` };
    }
  }

  stop(): void {
    if (this.feedTimer) this.saveFeed();
    for (const stream of [...this.streams]) stream.close();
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
