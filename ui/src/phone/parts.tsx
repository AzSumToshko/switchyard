// The pieces the phone's pages are made of: an agent's mark, a card for a task or an agent, a
// question with its answers, a picture, a switch, a text box, a page over the tabs.
import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { readToEnd, shownMarks, shownRequest } from "../../../src/phone-marks";
import { AGENT_MARKS } from "../components/marks";
import { cap } from "../lib/format";
import { picture, type LiveAgent, type Permission, type PhoneTask, type Wait } from "./api";
import { act, ask, flipExpanded, openTask, reopenTask, setCompose, setOpen, showPicture, type Ui } from "./state";
import { lasted, liveLine, taskLine, taskTone, WAIT_KIND } from "./words";
import { pressKey } from "../lib/keys";

export const ICONS = {
  now: "M13 3L5 13.5h6L10 21l8-10.5h-6z",
  map: ["M12 8.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z", "M5 20a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z", "M19 20a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z", "M10.7 8.2l-4.2 6.9", "M13.3 8.2l4.2 6.9"],
  plus: "M12 5v14M5 12h14",
  gauge: "M4 17a8 8 0 1 1 16 0M12 17l4-6",
  more: "M5 12h.01M12 12h.01M19 12h.01",
  plan: ["M9 6h11", "M9 12h11", "M9 18h11", "M4 6h.01", "M4 12h.01", "M4 18h.01"],
  bell: ["M6 16.5V11a6 6 0 0 1 12 0v5.5", "M4 16.5h16", "M10 20h4"],
  clock: ["M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z", "M12 7.5V12l3 2"],
  down: "M6 9l6 6 6-6",
  right: "M9 6l6 6-6 6",
  screen: ["M3.5 5h17v11h-17z", "M9 20h6", "M12 16v4"],
  up: "M12 19V5M6 11l6-6 6 6",
  folder: "M3 7.5c0-1 .8-1.8 1.8-1.8h4l2 2.3h8.4c1 0 1.8.8 1.8 1.8v7.4c0 1-.8 1.8-1.8 1.8H4.8c-1 0-1.8-.8-1.8-1.8z",
} satisfies Record<string, string | string[]>;

/** A drawing from its paths. The stylesheet gives it its size and stroke, by where it sits. */
export function Glyph({ paths }: { paths: string | string[] }) {
  return <svg viewBox="0 0 24 24">{([] as string[]).concat(paths).map((d, index) => <path key={index} d={d} />)}</svg>;
}

// The agents' own marks, to tell them apart at a glance (components/marks.ts).
export function Who({ id }: { id: string }) {
  const mark = AGENT_MARKS[id];
  return <span className={"who " + id} title={cap(id)}>{mark ? <Glyph paths={mark} /> : (id[0] || "?").toUpperCase()}</span>;
}

const join = (parts: (string | undefined | null | false | 0)[]): string => parts.filter(Boolean).join(" · ");

export function TaskCard({ t, extra }: { t: PhoneTask; extra?: string }) {
  return (
    <div className={"card tap" + (t.ask || (t.limitHit && !t.active) ? " attn" : "")} role="button" tabIndex={0} onClick={() => void openTask(t.id)} onKeyDown={pressKey(() => void openTask(t.id))}>
      <div className="row"><Who id={t.agent} />
        <div className="grow"><div className="t one">{t.title}</div><div className="m one">{join([extra, taskLine(t), t.pending ? "work not applied yet" : ""])}</div></div>
        <span className={"dot " + taskTone(t)} /></div>
    </div>
  );
}
export function LiveCard({ a, extra }: { a: LiveAgent; extra?: string }) {
  return (
    <div className={"card tap" + (a.state === "limited" ? " attn" : "")} role="button" tabIndex={0} onClick={() => setOpen({ kind: "live", id: a.id })} onKeyDown={pressKey(() => setOpen({ kind: "live", id: a.id }))}>
      <div className="row"><Who id={a.provider} />
        <div className="grow"><div className="t one">{a.title}</div><div className="m one">{join([extra, liveLine(a)])}</div></div>
        <span className={"dot " + a.state} /></div>
    </div>
  );
}

/**
 * What a request will run, as text, with every hidden character written out (⟨U+202E⟩) so it reads
 * in the order it runs, and each long run of blanks written as how many there are. A long one
 * shows its start, and all of it on request. `onSeen` is told once all of it has been on screen:
 * it fits, it was scrolled to its end, or it was opened whole. Allow waits for that.
 */
export function RequestText({ text, onSeen }: { text: string; onSeen?: (text: string) => void }) {
  // Opened for this text only: another request shown in the same place starts closed, and unread.
  const [openFor, setOpenFor] = useState<string | null>(null);
  const open = openFor === text;
  const setOpen = (on: boolean) => setOpenFor(on ? text : null);
  const box = useRef<HTMLPreElement>(null);
  const shown = shownRequest(text);
  const long = shown.length > 600 || shown.split("\n").length > 12;
  const check = () => { const node = box.current; if (onSeen && node && (open || readToEnd(node))) onSeen(text); };
  // After each drawing: a request that fits whole counts as seen at once.
  useEffect(check);
  return <><pre ref={box} className={"detail" + (open ? " tall" : "")} onScroll={check}>{shown}</pre>{long ? <button className="more" onClick={() => setOpen(!open)}>{open ? "Show less" : "Show all"}</button> : null}</>;
}

/** Said under a request that can be allowed here once it has been read to its end. */
export const READ_TO_END = "Scroll to the end of the request to allow it.";

/**
 * Whether a request's detail has been read to its end, and what to give RequestText to learn it.
 * A request with no detail of its own (or one the same as its title) is read once it is shown.
 * Kept by the text seen, so a new request in the same place has to be read again.
 */
export function useReadToEnd(detail: string | undefined, boxed: boolean): { read: boolean; onSeen: (text: string) => void } {
  const [seen, setSeen] = useState<string | null>(null);
  return { read: !boxed || seen === detail, onSeen: setSeen };
}

/** How long Allow waits after a request appears, or another takes its place. */
export const SETTLE_MS = 1000;

/**
 * False for a moment (SETTLE_MS) after a request first appears and after another request takes
 * its place (`id` changes): a tap meant for what was there before, or a double tap, does not
 * allow a request nobody has looked at yet, however short it is.
 */
export function useSettled(id: string | undefined): boolean {
  const [settled, setSettled] = useState<{ id: string | undefined } | null>(null);
  useEffect(() => {
    setSettled(null);
    const timer = setTimeout(() => setSettled({ id }), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [id]);
  return settled !== null && settled.id === id;
}

/** Said under a request that can be denied here, but allowed only at the computer. */
export const ALLOW_AT_COMPUTER = "Not all of this can be shown here, or it holds hidden characters. Allow it at the computer, or deny it here.";

const rank = (kind: string): number => ["allow_once", "allow_always", "reject_once", "reject_always"].indexOf(kind);
/**
 * A question an agent is waiting on, with every answer it offered ("allow once", "allow always",
 * "deny") and what exactly it wants to do: the command, the file, the address.
 */
export function Approval({ taskId, p, head }: { taskId: string; p: Permission; head?: ReactNode }) {
  const answer = (option: { id?: string; kind: string }) => void act("POST", `/tasks/${taskId}/permission`, { ask: p.id, option: option.id, allow: option.kind.startsWith("allow") }, option.kind.startsWith("allow") ? "Allowed" : "Denied").then(() => reopenTask(taskId));
  // Allow only for a request shown whole (the daemon refuses any other): Deny always stays.
  const whole = p.complete === true;
  // A standing answer ("allow always", "use auto mode") is given at the computer: a phone takes
  // freedom back, it never grants it (the daemon refuses it too).
  const options = (p.options || []).filter((o) => o.kind !== "allow_always" && (whole || !o.kind.startsWith("allow"))).sort((a, b) => rank(a.kind) - rank(b.kind));
  // Allow waits until the whole request has been on screen: padding must not hide what it runs.
  const boxed = Boolean(p.detail && p.detail !== p.title);
  const { read: seen, onSeen } = useReadToEnd(p.detail, boxed);
  // And not in the first moment after it appears or replaces another (useSettled).
  const settled = useSettled(p.id ?? p.title);
  const read = seen && settled;
  return (
    <div className="card attn">
      {head || null}
      <div className="t" style={{ marginTop: head ? "8px" : 0 }}>{shownMarks(p.title ?? "")}</div>
      {boxed && p.detail ? <RequestText text={p.detail} onSeen={onSeen} /> : null}
      {whole ? (seen || (options.length && !options.some((o) => o.kind.startsWith("allow"))) ? null : <div className="m" style={gap8}>{READ_TO_END}</div>) : <div className="m" style={gap8}>{ALLOW_AT_COMPUTER}</div>}
      {options.length
        ? <div className="opts">{options.map((o, index) => <button key={index} className={"b " + (o.kind === "allow_once" ? "go" : o.kind.startsWith("reject") ? "no" : "")} disabled={o.kind.startsWith("allow") && !read} onClick={() => answer(o)}>{o.name}</button>)}</div>
        : <div className="btns"><button className="b no" onClick={() => answer({ id: undefined, kind: "reject_once" })}>Deny</button>{whole ? <button className="b go" disabled={!read} onClick={() => answer({ id: undefined, kind: "allow_once" })}>Allow</button> : null}</div>}
    </div>
  );
}

/** A picture of a task's. It is fetched with the pairing's key (picture in ./api), which an <img> address alone would not send. */
export function PictureTile({ src, caption }: { src: string; caption: string }) {
  const [shown, setShown] = useState("");
  useEffect(() => {
    let url = "";
    let gone = false;
    picture(src).then((made) => { if (gone) URL.revokeObjectURL(made); else setShown((url = made)); }, () => {});
    return () => { gone = true; if (url) URL.revokeObjectURL(url); };
  }, [src]);
  return <button className="pic" onClick={() => shown && showPicture(shown, caption)}>{shown ? <img src={shown} alt={caption} /> : null}<span>{caption}</span></button>;
}

export function ToggleRow({ title, text, on, flip }: { title: string; text?: string | null; on: boolean; flip: () => void }) {
  return (
    <div className="toggle"><div className="grow"><div className="t">{title}</div>{text ? <div className="m">{text}</div> : null}</div>
      <button className={"switch" + (on ? " on" : "")} role="switch" aria-checked={on} aria-label={title} onClick={flip} /></div>
  );
}

/** A text box whose words survive the page being redrawn while they are typed. */
export function Composer({ s, name, placeholder }: { s: Ui; name: string; placeholder: string }) {
  return <textarea placeholder={placeholder} value={s.compose[name] || ""} aria-label={placeholder} style={{ minHeight: "88px" }} onChange={(event) => setCompose(name, event.target.value)} />;
}

/** Long text shown short, with a way to see all of it. */
export function Clip({ s, name, text }: { s: Ui; name: string; text: string }) {
  const long = text.length > 320;
  const open = Boolean(s.expanded[name]);
  return <><pre className={long && !open ? "clip" : undefined}>{text}</pre>{long ? <button className="more" onClick={() => flipExpanded(name)}>{open ? "Show less" : "Show all"}</button> : null}</>;
}

export function Fact({ label, value }: { label: string; value?: string | null }) {
  return value ? <div className="fact"><span>{label}</span><span>{value}</span></div> : null;
}

/**
 * A page over the tabs: its title, its content, and at the bottom what can be done about it.
 * Give it a key that names what it shows: the focus moves into a page when it opens, not each
 * time it is redrawn, and a page that is redrawn because its content changed keeps its place.
 */
export function Sheet({ title, actions, back, children }: { title: string; actions?: ReactNode; back?: () => void; children?: ReactNode }) {
  const first = useRef<HTMLButtonElement>(null);
  const drawn = useRef(false);
  // The old page built a page anew each time it was redrawn, and the focus its Back button got on
  // opening went with the old one. Kept: a page opened from a notification shows no focus ring.
  useEffect(() => {
    if (!drawn.current) { drawn.current = true; first.current?.focus(); }
    else if (document.activeElement === first.current) first.current?.blur();
  });
  return (
    <div className="sheet" role="dialog" aria-modal="true" aria-label={title}>
      <header><button ref={first} className="back" aria-label="Back" onClick={back || (() => setOpen(null))}>‹</button><h1 className="one">{title}</h1></header>
      <main>{children}</main>
      <div className="act">{actions}</div>
    </div>
  );
}

// ---------------- what an agent waits on ----------------

/** The commands, checks and tools an agent waits on, each with how long it has run. A command an
 *  agent outside Switchyard runs can be stopped on its own; the agent carries on and sees it fail. */
export function WaitList({ waits, agent }: { waits?: Wait[]; agent: LiveAgent | null }) {
  if (!waits || !waits.length) return null;
  const now = Date.now();
  const stoppable = (w: Wait) => agent && agent.canStop && w.detail && !["web", "tool", "wait"].includes(w.kind);
  return (
    <>
      <h2>Waiting on</h2>
      <div className="card">{waits.map((w, index) => (
        <div key={index} className="step top wait">
          <span className="tag">{WAIT_KIND[w.kind] || "Command"}</span>
          <div className="grow">
            <div className="t">{w.label}</div>
            <div className="m">{join([lasted(now - w.since), w.background ? "in the background" : ""])}</div>
            {w.detail && w.detail !== w.label ? <pre className="detail">{w.detail}</pre> : null}
            {agent && stoppable(w) ? <div className="btns"><button className="b no" onClick={() => ask("Stop this command? Only the command ends; the agent carries on and sees it fail.", "Stop command", () => act("POST", "/live/stop-wait", { id: agent.id, waitId: w.id }, "Command stopped"))}>Stop command</button></div> : null}
          </div>
        </div>
      ))}</div>
    </>
  );
}

// ---------------- pressing and holding ----------------

/**
 * A long press (or a right click) on a card opens what can be done with it; the tap that follows
 * is swallowed. Gives back what to put in the card's `ref`. It stays the same from one drawing to
 * the next, so a press that began before the page was redrawn still ends as a press.
 */
export function useHold(run: (() => void) | null): (node: HTMLElement | null) => (() => void) | void {
  const latest = useRef(run);
  latest.current = run;
  return useCallback((node: HTMLElement | null) => {
    if (!node) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let fired = false;
    const cancel = () => clearTimeout(timer);
    const start = () => { if (!latest.current) return; fired = false; cancel(); timer = setTimeout(() => { fired = true; if (navigator.vibrate) navigator.vibrate(12); latest.current?.(); }, 480); };
    const context = (event: Event) => { if (!latest.current) return; event.preventDefault(); if (!fired) { fired = true; latest.current(); } };
    const click = (event: Event) => { if (fired) { fired = false; event.stopPropagation(); event.preventDefault(); } };
    node.addEventListener("touchstart", start, { passive: true });
    node.addEventListener("touchmove", cancel, { passive: true });
    node.addEventListener("touchend", cancel);
    node.addEventListener("touchcancel", cancel);
    node.addEventListener("contextmenu", context);
    node.addEventListener("click", click, true);
    return () => {
      cancel();
      node.removeEventListener("touchstart", start);
      node.removeEventListener("touchmove", cancel);
      node.removeEventListener("touchend", cancel);
      node.removeEventListener("touchcancel", cancel);
      node.removeEventListener("contextmenu", context);
      node.removeEventListener("click", click, true);
    };
  }, []);
}

/** Inline styles the old page set on many elements, named once. */
export const gap8: CSSProperties = { marginTop: "8px" };
export { join };
