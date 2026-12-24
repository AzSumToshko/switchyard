// An agent's browser, live: the page as it is now and, after "Take over", the user's own clicks,
// scrolling and keys in it.
//
// The daemon also has a stream of frames (/tools/browser/stream), but the app's way to the daemon
// (the `api` command) gives whole JSON answers and cannot carry a stream. So a picture is asked for
// again as soon as the last one is there, a little slower while the user only looks.
import { useEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent, type PointerEvent } from "react";
import { Icon } from "../../components/icons";
import { attempt, confirmAction, toast } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import type { BrowserService } from "../../../../src/toolbox/browser";
import type { LiveInput } from "../../../../src/toolbox/browser-live";
import { readComputer, usePoll } from "./data";

/** GET /tools/frame (src/daemon.ts). `page` and `user` are missing from an older daemon; then the picture can only be looked at. */
type Frame = { dataUrl: string } & Pick<NonNullable<Awaited<ReturnType<BrowserService["frame"]>>>, "url" | "title" | "width" | "height"> & Partial<Pick<NonNullable<Awaited<ReturnType<BrowserService["frame"]>>>, "page" | "user">>;
type Input = Omit<LiveInput, "key" | "tab">;

const LOOK_MS = 900, DRIVE_MS = 200;
/** The daemon gives the tab back two minutes after "take". Someone still busy in it asks again before that. */
const TAKE_AGAIN_MS = 60_000;
/** A press that moved less than this, in the window's pixels, is a click and not a drag. */
const DRAG_PX = 5;
const BUTTONS = ["left", "middle", "right"] as const;

/** Sends what the user does one after the other: each is a request of its own, and two at once could change places. */
function inputQueue(key: string, tab: string | undefined, failed: (message: string) => void) {
  const waiting: Input[] = [];
  let sending = false;
  const run = async () => {
    if (sending) return;
    sending = true;
    while (waiting.length) {
      const next = waiting.shift()!;
      try {
        await bridge.post("/tools/browser/input", { ...next, key, tab });
      } catch (err) {
        waiting.length = 0;
        failed(String((err as Error)?.message ?? err));
      }
    }
    sending = false;
  };
  return (next: Input) => {
    const last = waiting.at(-1);
    // Letters typed quickly, and the many small steps of a wheel, travel together.
    if (last?.type === "text" && next.type === "text") last.text = `${last.text ?? ""}${next.text ?? ""}`;
    else if (last?.type === "wheel" && next.type === "wheel") Object.assign(last, { x: next.x, y: next.y, dx: (last.dx ?? 0) + (next.dx ?? 0), dy: (last.dy ?? 0) + (next.dy ?? 0) });
    else waiting.push(next);
    void run();
  };
}

export function LiveBrowser({ browserKey, tab, label, close }: { browserKey: string; tab?: string; label: string; close: () => void }) {
  const [frame, setFrame] = useState<Frame | null>(null);
  const [gone, setGone] = useState(false);
  const [driving, setDriving] = useState(false);
  const picture = useRef<HTMLImageElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const release = useRef<HTMLButtonElement>(null);
  const takenAt = useRef(0);
  const from = useRef<{ x: number; y: number; id: number } | null>(null);
  const [send] = useState(() => inputQueue(browserKey, tab, (message) => toast(message, "error")));

  usePoll(async () => {
    const asked = Date.now();
    const next = await bridge.get<Frame | null>(`/tools/frame?key=${encodeURIComponent(browserKey)}${tab ? `&tab=${encodeURIComponent(tab)}` : ""}`).catch(() => null);
    if (!next?.dataUrl?.startsWith("data:image/")) return setGone(true);
    setGone(false);
    setFrame(next);
    // Nothing was done for a while and the daemon gave the tab back to the agent. A picture asked for before "take" does not know of it yet.
    if (driving && next.user === false && asked > takenAt.current + 1500) setDriving(false);
  }, driving ? DRIVE_MS : LOOK_MS, `${browserKey}|${tab ?? ""}`);

  const act = (input: Input) => {
    if (Date.now() - takenAt.current > TAKE_AGAIN_MS) {
      takenAt.current = Date.now();
      send({ type: "take" });
    }
    send(input);
  };
  const take = () => {
    takenAt.current = Date.now();
    send({ type: "take" });
    setDriving(true);
    surface.current?.focus();
  };
  const giveBack = () => { send({ type: "release" }); setDriving(false); };
  // Leaving the page, or choosing another tab, gives the agent its tab back at once.
  const held = useRef(false);
  useEffect(() => { held.current = driving; }, [driving]);
  useEffect(() => () => { if (held.current) send({ type: "release" }); }, [send]);

  /** Where on the page a point of the window is. */
  const onPage = (event: { clientX: number; clientY: number }): { x: number; y: number } | null => {
    const box = picture.current?.getBoundingClientRect();
    if (!box?.width || !box.height || !frame?.page) return null;
    const at = (value: number, start: number, size: number, page: number) => Math.round(Math.min(Math.max((value - start) / size, 0), 1) * (page - 1));
    return { x: at(event.clientX, box.left, box.width, frame.page.width), y: at(event.clientY, box.top, box.height, frame.page.height) };
  };

  // React listens to the wheel in a way that cannot keep the page behind from scrolling, so this one is put on by hand.
  const onWheel = useRef<(event: WheelEvent) => void>(() => {});
  useEffect(() => {
    onWheel.current = (event) => {
      if (!driving) return;
      event.preventDefault();
      const point = onPage(event);
      const line = event.deltaMode === 1 ? 32 : 1;
      if (point) act({ type: "wheel", ...point, dx: event.deltaX * line, dy: event.deltaY * line });
    };
  });
  useEffect(() => {
    const el = surface.current;
    const heard = (event: WheelEvent) => onWheel.current(event);
    el?.addEventListener("wheel", heard, { passive: false });
    return () => el?.removeEventListener("wheel", heard);
  }, []);

  const down = (event: PointerEvent<HTMLDivElement>) => {
    if (!driving) return;
    from.current = { x: event.clientX, y: event.clientY, id: event.pointerId };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const up = (event: PointerEvent<HTMLDivElement>) => {
    const start = from.current;
    from.current = null;
    const end = onPage(event);
    if (!driving || !start || start.id !== event.pointerId || !end) return;
    const button = BUTTONS[event.button] ?? "left";
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) < DRAG_PX) return act({ type: "click", ...end, button });
    act({ type: "down", ...onPage({ clientX: start.x, clientY: start.y })!, button });
    act({ type: "move", ...end, button });
    act({ type: "up", ...end, button });
  };
  const press = (event: KeyboardEvent) => {
    if (!driving) return;
    if (event.key === "Escape" && event.shiftKey) {
      event.preventDefault();
      return release.current?.focus();
    }
    if (["Control", "Shift", "Alt", "Meta", "AltGraph", "Dead", "Process", "Unidentified"].includes(event.key) || event.nativeEvent.isComposing) return;
    // Pasting comes as an event of its own, with the text (paste, below).
    if (event.key.toLowerCase() === "v" && (event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    event.stopPropagation();
    // AltGr writes characters on many keyboards, and is reported as Ctrl and Alt together.
    const shortcut = !event.getModifierState("AltGraph") && (event.ctrlKey || event.altKey || event.metaKey);
    if (event.key.length === 1 && !shortcut) return act({ type: "text", text: event.key });
    act({ type: "key", keys: [event.ctrlKey && "Control", event.altKey && "Alt", event.metaKey && "Meta", event.shiftKey && "Shift", event.key === " " ? "Space" : event.key].filter(Boolean).join("+") });
  };
  const paste = (event: ClipboardEvent) => {
    if (!driving) return;
    event.preventDefault();
    const text = event.clipboardData.getData("text/plain");
    if (text) act({ type: "text", text });
  };

  const stop = () => confirmAction("Close this browser?", `Its tabs, and what it is signed in to, are gone. ${label} is told the next time it uses it.`, "Close it", async () => {
    if (await attempt(() => bridge.post("/tools/browser/stop", { key: browserKey }), "Browser closed")) { close(); void readComputer(); }
  });
  return (
    <div className="computer-live table-box" role="group" aria-label={`Browser of ${label}`}>
      <div className="computer-row compact">
        <div className="text">
          <h2 className="truncate">{frame?.title || label}</h2>
          <p className="truncate selectable">{gone ? "This tab is closed, or cannot be shown right now." : frame?.url ?? "Opening…"}</p>
        </div>
        <div className="actions">
          {driving ? <button ref={release} className="small primary" onClick={giveBack}>Give it back</button>
            : <button className="small" disabled={gone || !frame?.page} title={frame && !frame.page ? "The background service is older than this window" : "The agent waits while you use the page"} onClick={take}><Icon name="user" size={14} />Take over</button>}
          <button className="small danger" onClick={stop}><Icon name="stop" size={14} />Close browser</button>
          <button className="small quiet" onClick={close}>Hide</button>
        </div>
      </div>
      <div ref={surface} className={`surface ${driving ? "driving" : ""}`} tabIndex={driving ? 0 : -1} role={driving ? "application" : undefined} aria-label={driving ? "The agent's page. Shift and Escape leaves it." : undefined}
        onPointerDown={down} onPointerUp={up} onPointerCancel={() => { from.current = null; }} onContextMenu={(event) => { if (driving) event.preventDefault(); }} onKeyDown={press} onPaste={paste}>
        {frame ? <img ref={picture} src={frame.dataUrl} width={frame.width} height={frame.height} alt={`What ${label} sees in its browser`} draggable={false} /> : <div className="waiting">{gone ? "Nothing to show" : <span className="spinner" />}</div>}
      </div>
      <p className="help">{driving ? "Your clicks and keys go to this page, and the agent waits. Shift+Esc leaves the page." : "You are only looking; the agent keeps working."}</p>
    </div>
  );
}
