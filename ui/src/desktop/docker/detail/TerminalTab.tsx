// Terminals in one container: a small tab for each shell, and the one that shows. What they do is
// in terminals.ts; they go on when this part is left.
import { useEffect, useLayoutEffect, useRef } from "react";
import { IconButton, ListState } from "../../../components/basics";
import { Icon } from "../../../components/icons";
import { openDialog, openMenu, type MenuEntry } from "../../../components/overlay";
import { baseName } from "../../../lib/format";
import { useStore } from "../../../lib/store";
import { act } from "../actions";
import { setTab, type ContainerRow } from "../data";
import { codeWord } from "./about";
import { attach, closeShell, findShells, openAgain, openShell, showShell, terminals, type Shell } from "./terminals";

/** "bash", "sh 2", "bash as postgres". */
function names(shells: Shell[]): Map<number, string> {
  const seen = new Map<string, number>();
  return new Map(shells.map((shell) => {
    const name = `${shell.shell ? baseName(shell.shell) : "Terminal"}${shell.user ? ` as ${shell.user === "0" ? "root" : shell.user}` : ""}`;
    const count = (seen.get(name) ?? 0) + 1;
    seen.set(name, count);
    return [shell.key, count > 1 ? `${name} ${count}` : name];
  }));
}

function OpenDialog({ row, close }: { row: ContainerRow; close: () => void }) {
  return (
    <form onSubmit={(event) => { event.preventDefault(); const form = new FormData(event.currentTarget); close(); openShell(row.id, { user: String(form.get("user") ?? "").trim(), shell: String(form.get("shell") ?? "").trim() }); }}>
      <div className="dialog-body">
        <h1 id="dialog-title">Open a terminal in {row.name}</h1>
        <label className="field"><span className="label">As the user</span><input name="user" type="text" placeholder="The one its program runs as" autoFocus spellCheck={false} /></label>
        <label className="field"><span className="label">Program</span><input name="shell" type="text" placeholder="The best shell it has" list="dk-shells" spellCheck={false} /></label>
        <datalist id="dk-shells"><option value="bash" /><option value="sh" /><option value="ash" /><option value="python3" /><option value="node" /></datalist>
      </div>
      <div className="dialog-foot"><span className="grow" /><button type="button" onClick={close}>Cancel</button><button className="primary" type="submit">Open</button></div>
    </form>
  );
}
const choices = (row: ContainerRow): MenuEntry[] => [
  { label: "As root", icon: "key", run: () => openShell(row.id, { user: "0" }) },
  ...["bash", "ash", "sh"].map((shell) => ({ label: shell, icon: "terminal" as const, run: () => openShell(row.id, { shell }) })),
  "-", { label: "Another user or program", icon: "user", run: () => openDialog((close) => <OpenDialog row={row} close={close} />, "confirm") },
];

function Pane({ shell }: { shell: Shell }) {
  const pane = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => attach(shell.key, pane.current!), [shell.key]);
  // Keys belong to the shell, Escape too: the panel would close on it.
  return <div ref={pane} className="dk-term-pane" onKeyDown={(event) => event.stopPropagation()} />;
}

/** One that never opened has nothing to show but why. */
function Failed({ row, shell }: { row: ContainerRow; shell: Shell }) {
  const without = /no shell/i.test(shell.problem);
  const files = () => { closeShell(shell.key); setTab("container", "files"); };
  return (
    <div className="dk-term-none" role="alert">
      <ListState kind="empty" title={without ? "There is no shell in it" : "It could not be opened"} text={`${shell.problem}${without ? " Its files can be looked at all the same." : ""}`} />
      <div className="row">
        {without ? <button onClick={files}><Icon name="folder" />Show its files</button> : <button disabled={row.state !== "running"} onClick={() => { closeShell(shell.key); openShell(row.id, { shell: shell.shell, user: shell.user }); }}><Icon name="refresh" />Try again</button>}
        <button className="quiet" onClick={() => closeShell(shell.key)}>Close</button>
      </div>
    </div>
  );
}

function Ended({ row, shell }: { row: ContainerRow; shell: Shell }) {
  const runs = row.state === "running";
  if (shell.state === "failed") {
    return (
      <div className="dk-term-end" role="alert">
        <Icon name="alert" /><p>{shell.problem}</p>
        <button className="small" disabled={!runs} onClick={() => openAgain(shell.key)}>Try again</button>
        <button className="small quiet" onClick={() => closeShell(shell.key)}>Close</button>
      </div>
    );
  }
  const code = shell.exitCode;
  return (
    <div className="dk-term-end" role="status">
      <Icon name="slashCircle" /><p>{!runs ? "The shell ended with the container." : code ? `The shell ended with code ${code}${codeWord(code) && code !== 1 ? `: ${codeWord(code)}` : ""}.` : "The shell has ended."}</p>
      {runs ? <button className="small" autoFocus onClick={() => openAgain(shell.key)}>Open again</button> : <button className="small" disabled={Boolean(row.doing)} onClick={() => act([row], "start")}>Start {row.name}</button>}
      <button className="small quiet" onClick={() => closeShell(shell.key)}>Close</button>
    </div>
  );
}

export function TerminalTab({ row }: { row: ContainerRow }) {
  const list = useStore(terminals, (state) => state.list.filter((shell) => shell.container === row.id));
  const wanted = useStore(terminals, (state) => state.active[row.id]);
  const shell = list.find((entry) => entry.key === wanted) ?? list.at(-1);
  const titles = names(list);
  const runs = row.state === "running";
  useEffect(() => { void findShells(row.id); }, [row.id]);
  if (!shell) {
    return runs
      ? <div className="dk-term-none"><ListState kind="empty" title="A terminal in this container" text="It goes on while you are elsewhere, until you close it." /><div className="row"><button className="primary" onClick={() => openShell(row.id)}><Icon name="terminal" />Open a terminal</button><IconButton icon="chevronDown" className="" label="Choose the user or the shell" onClick={(event) => openMenu(event.currentTarget, choices(row))} /></div></div>
      : <div className="dk-term-none"><ListState kind="empty" title={row.state === "paused" ? "It is paused" : "It is not running"} text="A terminal needs a container that runs." /><div className="row"><button disabled={Boolean(row.doing) || row.state === "restarting"} onClick={() => act([row], row.state === "paused" ? "unpause" : "start")}><Icon name="play" />{row.state === "paused" ? "Resume" : "Start"} {row.name}</button></div></div>;
  }
  return (
    <div className="dk-term">
      <div className="dk-term-bar">
        <div className="shells" role="tablist" aria-label="Terminals">
          {list.map((entry) => (
            <div key={entry.key} className={`shell ${entry === shell ? "on" : ""} ${entry.state === "ended" || entry.state === "failed" ? "ended" : ""}`} role="tab" tabIndex={entry === shell ? 0 : -1} aria-selected={entry === shell} title={`${entry.shell || "Being opened"}${entry.state === "ended" ? "\nEnded" : ""}`}
              onClick={() => showShell(row.id, entry.key)} onAuxClick={(event) => { if (event.button === 1) closeShell(entry.key); }}
              onKeyDown={(event) => {
                if (event.target !== event.currentTarget) return;
                const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
                if (step) { event.preventDefault(); showShell(row.id, list[(list.indexOf(entry) + step + list.length) % list.length]!.key); }
                if (event.key === "Delete") { event.preventDefault(); closeShell(entry.key); }
              }}>
              {entry.state === "opening" ? <span className="spinner" /> : <Icon name="terminal" size={14} />}<span className="truncate">{titles.get(entry.key)}</span>
              <IconButton icon="x" label={`Close ${titles.get(entry.key)}`} className="quiet small" tabIndex={-1} onClick={(event) => { event.stopPropagation(); closeShell(entry.key); }} />
            </div>
          ))}
        </div>
        <IconButton icon="plus" label="Another terminal" className="quiet small" disabled={!runs} onClick={() => openShell(row.id)} />
        <IconButton icon="chevronDown" label="Choose the user or the shell" className="quiet small" disabled={!runs} onClick={(event) => openMenu(event.currentTarget, choices(row))} />
      </div>
      {shell.state === "failed" && !shell.begun ? <Failed row={row} shell={shell} /> : <Pane key={shell.key} shell={shell} />}
      {shell.state === "ended" || (shell.state === "failed" && shell.begun) ? <Ended row={row} shell={shell} /> : null}
    </div>
  );
}
