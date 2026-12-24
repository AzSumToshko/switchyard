// The terminals under the editor: a bar of tabs and the pane of the one that is showing. What
// they do is in terminal.ts. The panel stays on the page while it is hidden, so a shell keeps its
// screen when the problems are looked at or the panel is closed for a while.
import { useEffect, useLayoutEffect, useRef } from "react";
import { IconButton } from "../../components/basics";
import { Icon } from "../../components/icons";
import { inApp } from "../../lib/bridge";
import { useStore } from "../../lib/store";
import type { Info } from "../../lib/term";
import { code, useCode } from "./state";
import { attachDocked, closeTerminal, dock, fitDocked, newTerminal, selectTerminal, start, type DockTab } from "./terminal";
import { currentRoot } from "./workbench";

function TabButton({ tab, on }: { tab: DockTab; on: boolean }) {
  const { info, alive } = tab;
  return (
    <div className={`dock-tab ${on ? "on" : ""} ${alive ? "" : "ended"}`} role="tab" tabIndex={0} aria-selected={on} title={`${info.cwd}${alive ? "" : "\nEnded"}`}
      onClick={() => selectTerminal(info.id)}
      onAuxClick={(event) => { if (event.button === 1) void closeTerminal(info.id); }}
      onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); selectTerminal(info.id); } }}>
      <Icon name="terminal" size={14} />
      <span className="title truncate">{info.title}</span>
      <IconButton icon="x" label="Close this terminal (Ctrl+Shift+W)" tabIndex={-1} onClick={(event) => { event.stopPropagation(); void closeTerminal(info.id); }} />
    </div>
  );
}

/** The place a terminal is drawn in. The terminal is made once, when the pane first appears, and disposed of when its tab is closed. */
function Pane({ info, showing }: { info: Info; showing: boolean }) {
  const pane = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => attachDocked(info, pane.current!), []);
  return <div ref={pane} className="dock-pane" hidden={!showing} />;
}

export function TerminalPanel() {
  const shown = useCode((s) => s.bottom === "terminal");
  const { tabs, active, notes } = useStore(dock, (state) => state);
  const stage = useRef<HTMLDivElement>(null);

  useEffect(() => { void start(); }, []);
  useEffect(() => {
    const observer = new ResizeObserver(fitDocked);
    observer.observe(stage.current!);
    return () => observer.disconnect();
  }, []);
  useEffect(() => { if (shown) fitDocked(); }, [shown, active]);

  const folder = () => tabs.find((tab) => tab.info.id === active)?.info.cwd ?? currentRoot();
  return (
    <section className="code-bottom code-term" aria-label="Terminal" hidden={!shown}>
      <div className="bottom-head">
        <strong>Terminal</strong>
        <div className="dock-tabs" role="tablist" aria-label="Terminals">
          {tabs.map((tab) => <TabButton key={tab.info.id} tab={tab} on={tab.info.id === active} />)}
        </div>
        <button className="small quiet icon-button" aria-label="New terminal" title="New terminal in this folder (Ctrl+Shift+`)" onClick={() => newTerminal(folder())}><Icon name="plus" /></button>
        <span className="grow" />
        <button className="small quiet icon-button" aria-label="Hide the terminal" title="Hide (Ctrl+`). The shells keep running." onClick={() => code.set({ bottom: null })}><Icon name="x" /></button>
      </div>
      {active !== null && notes[active] ? <div className="dock-note" role="status">{notes[active]}</div> : null}
      <div className="dock-stage" ref={stage}>
        {tabs.map((tab) => <Pane key={tab.info.id} info={tab.info} showing={tab.info.id === active} />)}
        {!inApp ? <div className="side-hint muted">The terminal is part of the desktop app. This page is open in a browser.</div>
          : !tabs.length ? <div className="side-hint muted">No terminal is open. The plus starts a shell in the open folder.</div> : null}
      </div>
    </section>
  );
}
