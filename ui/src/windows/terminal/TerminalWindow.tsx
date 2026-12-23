// The terminal window: the bar of tabs, the pane of the terminal that is showing, and the
// questions it asks before closing something that still runs. What the tabs do is in tabs.ts.
import { useEffect, useLayoutEffect, useRef } from "react";
import { AgentMark, IconButton } from "../../components/basics";
import { Icon } from "../../components/icons";
import { OverlayHost } from "../../components/overlay";
import { useStore } from "../../lib/store";
import { attach, closeTab, fitActive, newShell, select, start, view, type Info, type Question, type TabView } from "./tabs";

function TabButton({ tab, on }: { tab: TabView; on: boolean }) {
  const { info, alive } = tab;
  return (
    <div className={`term-tab ${on ? "on" : ""} ${alive ? "" : "ended"}`} role="tab" tabIndex={0} aria-selected={on}
      title={`${info.command}\n${info.cwd}${alive ? "" : "\nEnded"}`}
      onClick={() => select(info.id)}
      onAuxClick={(event) => { if (event.button === 1) void closeTab(info.id); }}
      onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); select(info.id); } }}>
      {info.provider ? <AgentMark id={info.provider} size={14} /> : <Icon name="terminal" size={14} />}
      <span className="title">{info.title}</span>
      <span className="term-dot" title={alive ? "Running" : "Ended"} />
      <IconButton icon="x" label="Close (Ctrl+Shift+W)" tabIndex={-1} onClick={(event) => { event.stopPropagation(); void closeTab(info.id); }} />
    </div>
  );
}

/** The place a tab's terminal is drawn in. The terminal is made once, when the pane first appears, and disposed of when the tab is closed. */
function Pane({ info, showing }: { info: Info; showing: boolean }) {
  const pane = useRef<HTMLDivElement>(null);
  // Before the browser paints and before select() goes on: it focuses the terminal made here.
  // Once per tab: a tab's description never changes, and the terminal must outlive every redraw.
  useLayoutEffect(() => attach(info, pane.current!), []);
  return <div ref={pane} className="term-pane" hidden={!showing} />;
}

function Ask({ question }: { question: Question }) {
  return (
    <div className="overlay" onKeyDown={(event) => { if (event.key === "Escape") question.answer(false); }}>
      <div className="dialog confirm" role="dialog" aria-modal="true" aria-labelledby="ask-title">
        <div className="dialog-body"><h1 id="ask-title">{question.title}</h1><p className="muted">{question.text}</p></div>
        <div className="dialog-foot"><span className="grow" /><button onClick={() => question.answer(false)}>Cancel</button><button className="primary" autoFocus onClick={() => question.answer(true)}>{question.action}</button></div>
      </div>
    </div>
  );
}

export function TerminalWindow() {
  const { tabs, active, empty, questions } = useStore(view, (state) => state);
  const stage = useRef<HTMLElement>(null);

  useEffect(() => { void start(); }, []);
  useEffect(() => {
    const observer = new ResizeObserver(fitActive);
    observer.observe(stage.current!);
    return () => observer.disconnect();
  }, []);

  const current = tabs.find((tab) => tab.info.id === active);
  const title = current ? `${current.info.title} - Switchyard terminal` : "Switchyard terminal";
  useEffect(() => { document.title = title; }, [title]);

  return (
    <>
      <header className="term-bar">
        <div className="term-tabs" id="term-tabs" role="tablist" aria-label="Terminals">
          {tabs.map((tab) => <TabButton key={tab.info.id} tab={tab} on={tab.info.id === active} />)}
        </div>
        <button className="quiet icon-button small" id="term-new" title="New terminal in this tab's folder (Ctrl+Shift+T)" aria-label="New terminal" onClick={newShell}><Icon name="plus" size={14} /></button>
      </header>
      <main className="term-stage" id="term-stage" ref={stage}>
        {tabs.map((tab) => <Pane key={tab.info.id} info={tab.info} showing={tab.info.id === active} />)}
        {empty ? <div className="term-empty"><Icon name="terminal" size={20} /><p>No terminals are open. Open one from an agent or a task in Switchyard.</p></div> : null}
      </main>
      {questions.map((question) => <Ask key={question.id} question={question} />)}
      <OverlayHost />
    </>
  );
}
