// The phone page's frame: the title and the connection pill, the open tab, the tabs at the
// bottom, and whatever page is open over them.
import { useEffect, useRef, type ReactNode } from "react";
import { useStore } from "../lib/store";
import { VoiceEntry, VoiceSheet } from "./Catalina";
import { MapView } from "./Map";
import { MoreView } from "./More";
import { NewView } from "./NewTask";
import { NowView } from "./Now";
import { Overlays, pullNote } from "./overlays";
import { Glyph, ICONS } from "./parts";
import { SettingsSheet, SettingsButton } from "./Settings";
import { CommitSheet, FoldersSheet, LiveSheet, PlanFormSheet, PlanSheet, SchedFormSheet, ScreenSheet, SessionSheet } from "./sheets";
import { go, load, loadMapDigest, redraw, seenKind, TITLES, typing, ui, type Tab, type Ui } from "./state";
import { ReportSheet, TaskSheet } from "./TaskSheet";
import { PlanStepSheet } from "./PlanEdit";
import { ScheduleEditSheet, ScheduleSheet } from "./Schedule";
import { UsageView } from "./Usage";
import { PromptsSheet } from "./Writing";
// ---- seeing and deciding ----
import { ChangesSheet } from "./Changes";
import { ComputerSheet } from "./Computer";
import { ReviewSheet, RivalsSheet } from "./Deciding";
import { PastSheet } from "./History";
import { OutputSheet } from "./Output";
import { AgentSheet } from "./Outside";
import { TogetherSheet } from "./Together";
// ---- end of seeing and deciding ----

const TABS: [Tab, string, keyof typeof ICONS][] = [["now", "Now", "now"], ["map", "Map", "map"], ["new", "New task", "plus"], ["usage", "Usage", "gauge"], ["more", "More", "more"]];

/** The page open over the tabs. Its key names what it shows, so another task is another page. */
function OpenSheet({ s }: { s: Ui }) {
  const open = s.open;
  if (!open) return null;
  const key = seenKind(open) + ":" + open.id;
  switch (open.kind) {
    case "coord": return <TogetherSheet key={key} s={s} id={open.id} />;
    case "report": return <ReportSheet key={key} s={s} open={open} />;
    case "live": return <LiveSheet key={key} s={s} id={open.id} />;
    case "plan": return <PlanSheet key={key} s={s} id={open.id} />;
    case "session": return <SessionSheet key={key} open={open} />;
    case "planform": return <PlanFormSheet key={key} s={s} />;
    case "schedform": return <SchedFormSheet key={key} s={s} />;
    // seeing and deciding: a pull request needs a branch of its own, so choosing one chooses the other, as on the computer.
    case "commit": return <CommitSheet key={key} open={open.pr && open.push && !open.branch ? { ...open, branch: true } : open} />;
    case "changes": return <ChangesSheet key={key} open={open} />;
    case "output": return <OutputSheet key={key} open={open} />;
    case "review": return <ReviewSheet key={key} s={s} open={open} />;
    case "rivals": return <RivalsSheet key={key} s={s} open={open} />;
    case "computer": return <ComputerSheet key={key} s={s} />;
    case "past": return <PastSheet key={key} open={open} />;
    case "agent": return <AgentSheet key={key} s={s} id={open.id} />;
    // end of seeing and deciding
    case "settings": return <SettingsSheet key={key} s={s} id={open.id} />;
    case "screen": return <ScreenSheet key={key} open={open} />;
    case "planstep": return <PlanStepSheet key={key} s={s} index={Number(open.id)} />;
    case "schedule": return <ScheduleSheet key={key} s={s} id={open.id} />;
    case "schededit": return <ScheduleEditSheet key={key} s={s} id={open.id} />;
    case "prompts": return <PromptsSheet key={key} s={s} />;
    case "voice": return <VoiceSheet key={key} s={s} />;
    case "folders": return <FoldersSheet key={key} open={open} />;
    default: return <TaskSheet key={key} s={s} open={open} />;
  }
}

/** While a page is open over the tabs, what is under it is left as it was, as the page always did. */
function Kept({ still, children }: { still: boolean; children: ReactNode }) {
  const last = useRef(children);
  if (!still) last.current = children;
  return last.current;
}

/** Pulling the page down from its top reads everything again. */
function usePull(main: { current: HTMLElement | null }) {
  useEffect(() => {
    const el = main.current!;
    let from: number | null = null;
    let pull = 0;
    const hide = () => pullNote.set({ note: null });
    // A finger in a field scrolls or selects its text, and while something is written the page is not read anew by accident.
    const start = (e: TouchEvent) => { from = el.scrollTop <= 0 && !ui.get().open && !typing(e.target) && !typing() && e.touches.length === 1 ? e.touches[0]!.clientY : null; pull = 0; };
    const move = (e: TouchEvent) => {
      if (from === null) return;
      pull = e.touches[0]!.clientY - from;
      if (pull < 12 || el.scrollTop > 0) { hide(); return; }
      pullNote.set({ note: { text: pull > 96 ? "Let go to refresh" : "Pull to refresh", opacity: Math.min(1, pull / 96) } });
    };
    const end = async () => {
      const refresh = from !== null && pull > 96 && el.scrollTop <= 0;
      from = null;
      if (!refresh) { hide(); return; }
      pullNote.set({ note: { text: "Refreshing…", opacity: 1 } });
      if (ui.get().tab === "map") loadMapDigest(true);
      await load();
      redraw();
      hide();
    };
    const cancel = () => { from = null; hide(); };
    el.addEventListener("touchstart", start, { passive: true });
    el.addEventListener("touchmove", move, { passive: true });
    el.addEventListener("touchend", end);
    el.addEventListener("touchcancel", cancel);
    return () => { el.removeEventListener("touchstart", start); el.removeEventListener("touchmove", move); el.removeEventListener("touchend", end); el.removeEventListener("touchcancel", cancel); };
  }, [main]);
}

export function App() {
  const s = useStore(ui, (state) => state);
  const main = useRef<HTMLElement>(null);
  usePull(main);
  const state = s.state;
  const tab = s.tab;
  const waiting = state ? (state.asks ?? []).length + state.tasks.filter((t) => t.ask).length + state.tasks.filter((t) => t.limitHit && !t.active).length + state.live.filter((a) => a.state === "limited" && a.kind === "session").length + state.plans.filter((p) => p.state === "ready" || p.state === "blocked").length
    + state.tasks.filter((t) => t.pending && !t.planId).length : 0; // finished work nobody has applied or discarded yet
  return (
    <>
      <header><h1 id="title">{TITLES[tab]}</h1><span className={s.pill.off ? "pill off" : "pill"} id="status">{s.pill.text}</span>{state ? <SettingsButton /> : null}</header>
      <main id="main" ref={main}>
        {state ? <Kept still={Boolean(s.open)}>
          {s.offline ? <div className="card attn" role="alert"><div className="t">Can't reach your computer</div><div className="m">What is shown may be out of date. Check that Tailscale is on and the computer is awake.</div><div className="btns"><button className="b" onClick={() => void load()}>Try again</button></div></div> : null}
          {tab === "now" ? <VoiceEntry s={s} /> : null}
          {tab === "now" ? <NowView s={s} /> : tab === "map" ? <MapView s={s} /> : tab === "new" ? <NewView s={s} /> : tab === "usage" ? <UsageView state={state} /> : <MoreView s={s} />}
        </Kept> : null}
      </main>
      <nav id="nav" role="tablist" aria-label="Sections">
        {state ? TABS.map(([id, label, glyph]) => <button key={id} className={tab === id ? "on" : ""} role="tab" aria-selected={tab === id} onClick={() => go(id)}><Glyph paths={ICONS[glyph]} />{label}{id === "now" && waiting ? <span className="badge">{waiting}</span> : null}</button>) : null}
      </nav>
      {/* Said aloud by a screen reader when the number of things waiting changes. */}
      <div className="sr" id="announce" aria-live="polite">{waiting ? waiting + (waiting === 1 ? " thing needs you" : " things need you") : ""}</div>
      {state ? <OpenSheet s={s} /> : null}
      <Overlays s={s} />
    </>
  );
}
