// Terminals, background processes and servers that agents keep open.
//
// This window lists them and can stop them. It never shows what is on an agent's terminal and never
// types into one (the private security record, E11): the last line the daemon also sends is left out
// here on purpose. "Open conversation" and "Shell here" ask the terminal window, which is another
// window with rights of its own (terminal-open.tsx).
import { IconButton, ListState, Ticking } from "../../components/basics";
import { Icon } from "../../components/icons";
import { attempt, confirmAction, copyText } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { baseName, formatAgo } from "../../lib/format";
import { useNow } from "../../lib/store";
import { openShellHere, terminalAction } from "../terminal-open";
import { readComputer, useComputer, useWho, type Server, type TermRow, type Who } from "./data";
import { Group, Missing, WhoLabel } from "./parts";

/** The buttons that open the terminal window: on the agent's conversation, and on a plain shell in the same folder. */
function OpenButtons({ who, cwd }: { who: Who; cwd: string }) {
  const conversation = terminalAction(who.task, who.live);
  return (
    <>
      {conversation ? <button className="small" disabled={conversation.disabled} title={conversation.hint} onClick={conversation.run}><Icon name="terminal" size={14} />Open conversation</button> : null}
      <button className="small" title={`Opens a shell of your own in ${cwd}, in the terminal window`} onClick={() => void openShellHere(cwd)}><Icon name="terminal" size={14} />Shell here</button>
    </>
  );
}

function Row({ row }: { row: TermRow }) {
  useNow(60_000);
  const who = useWho()(row.owner, row.ownerLabel);
  const running = row.state === "running";
  const terminal = row.kind === "terminal";
  const bad = !running && row.exitCode != null && row.exitCode !== 0;
  const end = async () => {
    if (await attempt(() => bridge.post("/tools/area/terminal/close", { id: row.id }), terminal ? "Terminal closed" : "Process stopped")) void readComputer();
  };
  return (
    <div className={`computer-row${running ? "" : " computer-ended"}`}>
      <div className="text">
        <h2 className="truncate">{row.name}</h2>
        <p className="mono truncate" title={row.command}>{row.command}</p>
        <p className="row"><WhoLabel who={who} /><span className="faint truncate" title={row.cwd}>{baseName(row.cwd)}</span>{row.byUser ? <span className="faint">opened by you</span> : null}</p>
      </div>
      <div className={`state status ${running ? "ok" : bad ? "bad" : "idle"}`}>{running ? <span className="num">Running <Ticking start={row.startedAt} /></span> : `${row.state === "closed" ? "Closed" : bad ? `Ended with code ${row.exitCode}` : "Ended"}${row.endedAt ? ` ${formatAgo(row.endedAt)}` : ""}`}</div>
      <div className="actions">
        <OpenButtons who={who} cwd={row.cwd} />
        {running ? <button className="small danger" onClick={() => confirmAction(terminal ? `Close ${row.name}?` : `Stop ${row.name}?`, "Everything started in it ends too. The agent sees that it is gone the next time it looks.", terminal ? "Close it" : "Stop it", end)}><Icon name="stop" size={14} />{terminal ? "Close" : "Stop"}</button> : null}
      </div>
    </div>
  );
}

function ServerRow({ server }: { server: Server }) {
  const who = useWho()(server.owner);
  return (
    <div className="computer-row">
      <div className="text">
        <h2 className="truncate">{server.name}</h2>
        <p className="mono truncate" title={server.command}>{`${server.url} · ${server.command}`}</p>
        <p className="row"><WhoLabel who={who} />{server.cwd ? <span className="faint truncate" title={server.cwd}>{baseName(server.cwd)}</span> : null}{server.keep ? <span className="faint">stays after the task</span> : null}</p>
      </div>
      <div className={`state status ${server.state === "running" ? "ok" : "warn"}`}>{server.state === "running" ? "Running" : "Starting"}</div>
      <div className="actions">
        <IconButton icon="copy" label="Copy the address" onClick={() => void copyText(server.url, "Address copied")} />
        <button className="small danger" onClick={() => confirmAction(`Stop ${server.name}?`, `${server.url} no longer answers after that.`, "Stop it", async () => {
          if (await attempt(() => bridge.post("/tools/serve/stop", { id: server.id }), "Server stopped")) void readComputer();
        })}><Icon name="stop" size={14} />Stop</button>
      </div>
    </div>
  );
}

/** What runs first, then what ended last. */
const order = (rows: TermRow[]) => [...rows].sort((a, b) => Number(b.state === "running") - Number(a.state === "running") || (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt));

export function TerminalsTab() {
  const terminals = useComputer((s) => s.terminals);
  const servers = useComputer((s) => s.servers);
  const kinds = (kind: TermRow["kind"]) => order((terminals ?? []).filter((row) => row.kind === kind));
  const [terms, procs] = [kinds("terminal"), kinds("process")];
  if (terminals && !terminals.length && !servers.length) return <ListState kind="empty" title="No terminals or processes" text="Terminals, long-running commands and servers that agents start show up here until their task ends." />;
  return (
    <>
      <Group title="Terminals" text="Terminals agents keep open. What is on them is not shown in this window. Open the conversation to carry on with it yourself.">
        {!terminals ? <Missing what="Terminals are" /> : terms.length ? <div className="table-box">{terms.map((row) => <Row key={row.id} row={row} />)}</div> : <div className="note">No agent has a terminal open.</div>}
      </Group>
      <Group title="Processes" text="Commands left running in the background: watchers, builds, tunnels.">
        {!terminals ? <Missing what="Processes are" /> : procs.length ? <div className="table-box">{procs.map((row) => <Row key={row.id} row={row} />)}</div> : <div className="note">None.</div>}
      </Group>
      <Group title="Servers" text="Web servers agents started. They answer on this computer only.">
        {servers.length ? <div className="table-box">{servers.map((server) => <ServerRow key={server.id} server={server} />)}</div> : <div className="note">None.</div>}
      </Group>
    </>
  );
}
