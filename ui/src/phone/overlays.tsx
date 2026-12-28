// What lies over the page: a question before something drastic, a list of things to do, the
// Android app's update offer, a picture shown full screen, and the short note at the bottom.
import { useEffect, useRef, useState } from "react";
import { createStore, useStore } from "../lib/store";
import { appCode, closeLayer, closeUpdatePrompt, shell, type Layer, type Ui } from "./state";

/** The note shown while the page is pulled down. It changes with every move of the finger, so it has a store of its own. */
export const pullNote = createStore<{ note: { text: string; opacity: number } | null }>({ note: null });

function Ask({ layer }: { layer: Layer & { type: "ask" } }) {
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => cancel.current?.focus(), []);
  const close = () => closeLayer(layer.key);
  return (
    <div className="ask" role="alertdialog" aria-modal="true" aria-label={layer.text} onClick={(event) => { if (event.target === event.currentTarget) close(); }}>
      <div className="card"><div className="t">{layer.text}</div>
        <div className="btns"><button ref={cancel} className="b" onClick={close}>Cancel</button><button className={"b " + (layer.tone || "no")} onClick={() => { close(); void layer.run(); }}>{layer.label}</button></div></div>
    </div>
  );
}

function Menu({ layer }: { layer: Layer & { type: "menu" } }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => box.current?.querySelector("button")?.focus(), []);
  const close = () => closeLayer(layer.key);
  return (
    <div ref={box} className="ask" role="dialog" aria-modal="true" aria-label={layer.title} onClick={(event) => { if (event.target === event.currentTarget) close(); }}>
      <div className="card menu"><div className="t one">{layer.title}</div>
        {layer.items.map((item, index) => <button key={index} className={"b " + (item.tone || "")} disabled={Boolean(item.off)} onClick={() => { close(); void item.run(); }}>{item.label}</button>)}
        <button className="b quiet" onClick={close}>Close</button></div>
    </div>
  );
}

function UpdatePrompt({ layer }: { layer: Layer & { type: "update" } }) {
  const first = useRef<HTMLButtonElement>(null);
  useEffect(() => first.current?.focus(), []);
  const offered = layer.offered;
  const close = () => closeUpdatePrompt(layer);
  return (
    <div className="ask" role="alertdialog" aria-modal="true" aria-label="App update">
      <div className="card">
        <div className="t">{appCode ? "Update available" : "This app needs replacing once"}</div>
        <div className="m" style={{ marginTop: "6px" }}>{appCode
          ? "Version " + offered.version + " of the Switchyard app is ready. Your browser downloads it; open the file when it is done and choose Update."
          : "Remove it from the phone, then open " + location.origin + "/app.apk in the browser and install version " + offered.version + ". Pair again afterwards."}</div>
        <div className="btns"><button ref={first} className="b" onClick={close}>{appCode ? "Later" : "OK"}</button>{appCode ? <button className="b go" onClick={() => { close(); shell?.getUpdate(); }}>Update now</button> : null}</div>
      </div>
    </div>
  );
}

function Viewer({ layer }: { layer: Layer & { type: "viewer" } }) {
  const [full, setFull] = useState(false);
  const { src, caption } = layer;
  return (
    <div className="viewer" role="dialog" aria-modal="true" aria-label={caption || "Picture"}>
      <div className="scroll"><img src={src} alt={caption || "Picture"} className={full ? "full" : undefined} onClick={() => setFull((value) => !value)} /></div>
      {/* The picture is a blob: address of this page, which the Android app cannot hand to another
          app: there it is shown at full size here instead. A browser opens it in a tab of its own. */}
      <div className="foot"><div className="grow">{caption || ""}</div>
        {shell ? <button className="b" onClick={() => setFull((value) => !value)}>{full ? "Fit to screen" : "Full size"}</button> : <button className="b" onClick={() => window.open(src, "_blank")}>Open</button>}
        <button className="b" onClick={() => closeLayer(layer.key)}>Close</button></div>
    </div>
  );
}

function PullNote() {
  const note = useStore(pullNote, (state) => state.note);
  return note ? <div className="pull" aria-hidden="true" style={{ opacity: String(note.opacity) }}>{note.text}</div> : null;
}

export function Overlays({ s }: { s: Ui }) {
  return (
    <>
      {s.layers.map((layer) => layer.type === "ask" ? <Ask key={layer.key} layer={layer} /> : layer.type === "menu" ? <Menu key={layer.key} layer={layer} /> : layer.type === "update" ? <UpdatePrompt key={layer.key} layer={layer} /> : <Viewer key={layer.key} layer={layer} />)}
      {s.toast ? <div key={s.toast.key} className="toast" role="status">{s.toast.text}</div> : null}
      <PullNote />
    </>
  );
}
