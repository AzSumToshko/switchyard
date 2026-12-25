// Docker's engine: the button in the page's head that says how it is, and what the page shows
// when there is nothing to list because the engine does not run. Docker Desktop's own window is
// never needed for any of it.
import { ListState } from "../../components/basics";
import { Icon } from "../../components/icons";
import { confirmAction, openMenu, toast, type MenuEntry } from "../../components/overlay";
import { saved } from "../../lib/storage";
import { useNow } from "../../lib/store";
import { useState } from "react";
import { send, sendJob } from "./actions";
import { useDocker, type EngineView } from "./data";
import { plural, span } from "./format";
import { openLink } from "./parts";

const WORDS: Record<EngineView["state"], string> = { running: "Engine running", starting: "Starting", stopping: "Stopping", stopped: "Engine stopped", missing: "Not installed", unreachable: "No answer" };
const settings = async (change: { quiet?: boolean; autostart?: boolean; withSwitchyard?: boolean }, done: string) => { if (await send("/engine/settings", change)) toast(done); };

/** Closes Docker Desktop's window and keeps it closed; the engine and everything in it goes on. */
export async function hideDockerDesktop(): Promise<void> {
  if (!(await send("/engine/settings", { quiet: true }))) return;
  await send("/engine/window/close");
  toast("Docker Desktop stays closed from now on. Its engine runs without it.");
}

function menu(engine: EngineView, running: number, withSwitchyard: boolean): MenuEntry[] {
  const { desktop } = engine;
  const tick = (on: boolean | null) => (on ? ("check" as const) : ("none" as const));
  const stop = (label: string, path: string) => confirmAction(`${label} Docker?`, running ? `${plural(running, "running container")} will be stopped. Those that restart by themselves come back with the engine.` : "Nothing is running.", label, () => sendJob(path));
  return [
    engine.state !== "running" && desktop && { label: "Start the engine", icon: "play", run: () => sendJob("/engine/start") },
    engine.state === "running" && desktop && { label: "Restart the engine", icon: "refresh", run: () => stop("Restart", "/engine/restart") },
    engine.state === "running" && desktop && { label: "Stop the engine", icon: "power", run: () => stop("Stop", "/engine/stop") },
    desktop && "-",
    desktop && { label: "Keep Docker Desktop's window closed", icon: tick(desktop.quiet), disabled: desktop.quiet === null, run: () => (desktop.quiet ? settings({ quiet: false }, "Docker Desktop will open its window when it starts.") : hideDockerDesktop()) },
    desktop && { label: "Start the engine with Windows", icon: tick(desktop.autostart), disabled: desktop.autostart === null, run: () => settings({ autostart: !desktop.autostart }, desktop.autostart ? "The engine no longer starts with Windows." : "The engine starts with Windows.") },
    desktop && { label: "Start the engine with Switchyard", icon: tick(withSwitchyard), run: () => settings({ withSwitchyard: !withSwitchyard }, withSwitchyard ? "Switchyard no longer starts the engine." : "Switchyard starts the engine when it starts.") },
    engine.contexts.length > 1 && "-",
    ...(engine.contexts.length > 1 ? engine.contexts.map((context) => ({ label: context.name, icon: tick(context.current), hint: context.problem || context.description || context.endpoint, disabled: Boolean(context.problem), run: () => { if (!context.current) void send("/engine/context", { name: context.name }); } })) : []),
  ];
}

export function EngineButton() {
  const engine = useDocker((state) => state.engine);
  const running = useDocker((state) => state.containers.filter((row) => row.state === "running").length);
  if (!engine) return null;
  const open = async (anchor: HTMLElement) => {
    const { bridge } = await import("../../lib/bridge");
    const read = await bridge.get<{ withSwitchyard: boolean }>("/docker/engine/settings").catch(() => ({ withSwitchyard: false }));
    openMenu(anchor, menu(engine, running, read.withSwitchyard));
  };
  return (
    <button className={`dk-engine ${engine.state}`} aria-haspopup="menu" title={[engine.version && `Docker ${engine.version}`, engine.cpus && `${engine.cpus} processors, ${Math.round(engine.memory / 1e9)} GB of memory`, `Context ${engine.context}`].filter(Boolean).join("\n")} onClick={(event) => void open(event.currentTarget)}>
      {engine.state === "starting" || engine.state === "stopping" ? <span className="spinner" /> : <span className="mark" />}{WORDS[engine.state]}<Icon name="chevronDown" size={14} />
    </button>
  );
}

/** While Docker Desktop opens a window of its own: it is not needed any more, and one click ends it. */
export function DesktopOffer() {
  const desktop = useDocker((state) => (state.engine?.state === "running" ? state.engine.desktop : null));
  const [away, setAway] = useState(() => saved.get("dockerOfferAway", false));
  if (away || !desktop?.running || desktop.quiet !== false) return null;
  return (
    <div className="dk-offer" role="note">
      <Icon name="screen" /><span className="grow">This page replaces Docker Desktop's window. The engine runs without it.</span>
      <button className="small" onClick={() => void hideDockerDesktop()}>Keep it closed</button>
      <button className="quiet small" onClick={() => { saved.set("dockerOfferAway", true); setAway(true); }}>Not now</button>
    </div>
  );
}

const Elapsed = ({ since }: { since: number }) => <span className="num">{span(useNow() - since)}</span>;

/** In place of the lists while the engine does not run. */
export function EngineState({ engine }: { engine: EngineView }) {
  const jobs = useDocker((state) => state.jobs);
  const job = jobs.find((entry) => entry.kind === "engine");
  if (engine.state === "missing") return (
    <div className="dk-away"><Icon name="box" size={32} /><h2>Docker is not on this computer</h2><p>Install Docker Desktop once. After that its engine is started and used from here, and its window stays closed.</p>
      <div className="row"><button className="primary" onClick={() => openLink("https://docs.docker.com/desktop/setup/install/windows-install/")}><Icon name="open" size={14} />Get Docker</button></div></div>
  );
  if (engine.state === "starting" || engine.state === "stopping") return (
    <div className="dk-away" role="status"><span className="spinner" /><h2>{engine.state === "starting" ? "Docker is starting" : "Docker is stopping"}</h2><p>{engine.state === "starting" ? "This usually takes under a minute. Containers that restart by themselves come up with it." : "Containers are being stopped."} <Elapsed since={engine.since} /></p></div>
  );
  if (engine.state === "unreachable") return <ListState full kind="error" title={`“${engine.context}” does not answer`} text="This context is not this computer's Docker. Choose another one from the button at the top right." details={engine.problem || null} />;
  const failed = job?.state === "failed" ? job.error : engine.problem;
  return (
    <div className="dk-away"><Icon name="power" size={32} /><h2>Docker's engine is stopped</h2><p>{failed || "Your containers, images and volumes are where you left them."}</p>
      <div className="row"><button className="primary" autoFocus onClick={() => void sendJob("/engine/start")}><Icon name="play" size={14} />Start the engine</button></div>
      <p className="faint">Docker Desktop's window does not open.</p></div>
  );
}
