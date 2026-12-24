// "Show Jarvis on the screen": the switch for its own small window (ui/src/windows/jarvis), in
// the sidebar and in Settings > Voice. The app keeps the setting (app/src/jarvis_window.rs), not
// the daemon: it is about this screen, and it takes effect at once.
import { useEffect, type ReactNode } from "react";
import { IconButton, Toggle } from "../../components/basics";
import { attempt } from "../../components/overlay";
import { bridge, inApp } from "../../lib/bridge";
import { createStore, useStore } from "../../lib/store";
import type { JarvisWindowSettings } from "../../windows/jarvis/JarvisWindow";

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
  // In a plain browser there is no screen to put it on.
  if (!inApp && !location.search.includes("jarvis=")) return null;
  return <IconButton icon="open" className={`quiet${visible ? " on" : ""}`} label={visible ? "Take Jarvis off the screen" : "Show Jarvis on the screen"} aria-pressed={visible} onClick={() => change({ visible: !visible })} />;
}

export function JarvisScreenRows({ row }: { row: (title: string, text: string, control: ReactNode) => ReactNode }) {
  const { visible, rest } = useJarvisWindow();
  return (
    <>
      {row("Show Jarvis on the screen", "A small figure on top of your other windows that shows what Jarvis is doing. Drag it where you want it; clicks beside it go to the window behind. Takes effect at once.",
        <Toggle checked={visible} onChange={(value) => change({ visible: value })} label="Show Jarvis on the screen" />)}
      {visible ? row("When Jarvis is quiet", "What stays on the screen after a few seconds with nothing to do. It comes back when it hears its name.",
        <select aria-label="When Jarvis is quiet" value={rest} onChange={(event) => change({ rest: event.target.value as JarvisWindowSettings["rest"] })}>
          {[["dot", "Shrink to a dot"], ["hide", "Hide it"], ["stay", "Keep all of it"]].map(([value, text]) => <option key={value} value={value}>{text}</option>)}
        </select>) : null}
    </>
  );
}
