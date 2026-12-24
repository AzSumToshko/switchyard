// "Show Catalina on the screen": the switch for her own small window (ui/src/windows/jarvis), in
// the sidebar and in her section of Settings. The app keeps the setting (app/src/jarvis_window.rs), not
// the daemon: it is about this screen, and it takes effect at once.
import { useEffect } from "react";
import { IconButton, Toggle } from "../../components/basics";
import { attempt } from "../../components/overlay";
import { bridge, inApp } from "../../lib/bridge";
import { createStore, useStore } from "../../lib/store";
import { useName } from "../../lib/voice";
import type { JarvisWindowSettings } from "../../windows/jarvis/JarvisWindow";
import { Row } from "./fields";
import { useHer } from "./voice-parts";

const jarvisWindow = createStore<JarvisWindowSettings>({ visible: false, rest: "dot" });

function useJarvisWindow(): JarvisWindowSettings {
  useEffect(() => { void bridge.invoke<JarvisWindowSettings>("jarvis_window_get").then((found) => { if (found) jarvisWindow.set(found); }).catch(() => {}); }, []);
  return useStore(jarvisWindow, (s) => s);
}

const change = (to: Partial<JarvisWindowSettings>) => void attempt(async () => {
  const next = { ...jarvisWindow.get(), ...to };
  jarvisWindow.set((await bridge.invoke<JarvisWindowSettings>("jarvis_window_set", { ...next })) ?? next);
});

export function JarvisScreenButton() {
  const { visible } = useJarvisWindow();
  const name = useName();
  // In a plain browser there is no screen to put it on.
  if (!inApp && !location.search.includes("jarvis=")) return null;
  return <IconButton icon="open" className={`quiet${visible ? " on" : ""}`} label={visible ? `Take ${name} off the screen` : `Show ${name} on the screen`} aria-pressed={visible} onClick={() => change({ visible: !visible })} />;
}

/** The two rows of her section of Settings, "On screen". */
export function JarvisScreenRows() {
  const { visible, rest } = useJarvisWindow();
  const { name } = useHer();
  return (
    <>
      <Row title={`Show ${name} on the screen`} text="A small figure that shows what she is doing. Drag her where you want her; clicks beside her go to the window behind.">
        <Toggle checked={visible} onChange={(value) => change({ visible: value })} label={`Show ${name} on the screen`} /></Row>
      <Row title="When she is quiet" text="What stays on the screen after a few seconds with nothing to do. She comes back when she hears her name.">
        <select className="her-field" aria-label="When she is quiet" disabled={!visible} value={rest} onChange={(event) => change({ rest: event.target.value as JarvisWindowSettings["rest"] })}>
          {[["dot", "Shrink to a dot"], ["hide", "Hide her"], ["stay", "Keep all of her"]].map(([value, text]) => <option key={value} value={value}>{text}</option>)}
        </select></Row>
    </>
  );
}
