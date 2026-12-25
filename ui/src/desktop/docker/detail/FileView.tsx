// One file of a container or a volume: its text with the colours of its language, and the same
// text to change and save. What is not text is only named, and can be copied to this computer.
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching } from "@codemirror/language";
import { highlightSelectionMatches, search, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState } from "@codemirror/state";
import { drawSelection, EditorView, highlightActiveLine, highlightSpecialChars, keymap, lineNumbers } from "@codemirror/view";
import { useEffect, useRef, useState } from "react";
import { IconButton, ListState } from "../../../components/basics";
import { Icon } from "../../../components/icons";
import { confirmAction, toast } from "../../../components/overlay";
import { bridge } from "../../../lib/bridge";
import { isDark } from "../../../lib/themed";
import { indentFor } from "../../code/editing";
import { highlighting } from "../../code/highlight";
import { languageForPath } from "../../code/languages";
import { code, codeFont, useCode } from "../../code/state";
import { loadLanguage } from "../../code/treesitter";
import { send } from "../actions";
import type { FileText } from "../data";
import { bytes } from "../format";

const nameOf = (path: string): string => path.split("/").at(-1) || "/";
/** Text that was changed and not saved, by its file: leaving the file, the tab or the page does not lose it. */
const drafts = new Map<string, string>();
export const hasDraft = (key: string): boolean => drafts.has(key);

export function FileView({ path, ask, stamp, follow, locked, fate, close, saved, download }: {
  path: string;
  /** Where it is, as the daemon takes it: {container} or {volume}. */
  ask: Record<string, string>;
  /** Changes when the folder was read again: so is the file, unless it is being changed. */
  stamp: number;
  /** Whether the keyboard comes along; taken once. */
  follow: { current: boolean };
  /** Why it cannot be changed; empty when it can. */
  locked: string;
  /** What becomes of a change, in a sentence. */
  fate: string;
  close: () => void;
  saved: () => void;
  download: () => void;
}) {
  const key = `${Object.values(ask)[0]}:${path}`;
  const box = useRef<HTMLElement>(null);
  useEffect(() => { if (follow.current) box.current?.focus({ preventScroll: true }); follow.current = false; }, []);
  const [file, setFile] = useState<FileText>();
  const [error, setError] = useState("");
  const [turn, setTurn] = useState(0);
  const [editing, setEditing] = useState(() => drafts.has(key));
  const [dirty, setDirty] = useState(() => drafts.has(key));
  const [wrap, setWrap] = useState(() => code.get().settings.wrap);
  const [saving, setSaving] = useState(false);
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const slots = useRef({ write: new Compartment(), wrap: new Compartment(), colours: new Compartment(), dark: new Compartment() }).current;
  const settings = useCode((state) => state.settings);

  useEffect(() => {
    if (editing) return;
    let over = false;
    bridge.get<FileText>(`/docker/files/read?${new URLSearchParams({ ...ask, path })}`).then((next) => { if (!over) { setFile(next); setError(""); } }, (err: Error) => { if (!over) setError(err.message); });
    return () => { over = true; };
  }, [key, stamp, turn]);

  const text = file && !file.binary ? file.text : undefined;
  const latest = useRef<() => void>(() => {});
  const may = (on: boolean) => [EditorState.readOnly.of(!on), EditorView.editable.of(on), on ? highlightActiveLine() : []];
  useEffect(() => {
    if (text === undefined || !host.current) return;
    // The file was read again and is what the editor has already: where it is scrolled to stays.
    if (view.current?.state.doc.toString() === text) return;
    const top = view.current?.scrollDOM.scrollTop ?? 0;
    view.current?.destroy();
    const language = languageForPath(path, text.slice(0, 200).split("\n")[0] ?? "");
    const made = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: drafts.get(key) ?? text,
        extensions: [
          keymap.of([{ key: "Mod-s", run: () => { latest.current(); return true; } }]),
          lineNumbers(), highlightSpecialChars(), history(), drawSelection(), bracketMatching(), highlightSelectionMatches({ minSelectionLength: 2 }), search({ top: true }),
          keymap.of([...defaultKeymap, ...searchKeymap, ...historyKeymap, indentWithTab]),
          slots.write.of(may(drafts.has(key))), slots.wrap.of(wrap ? EditorView.lineWrapping : []), slots.colours.of([]), slots.dark.of(EditorView.darkTheme.of(isDark())),
          EditorView.contentAttributes.of({ "aria-label": path, spellcheck: "false", autocorrect: "off", autocapitalize: "off" }),
          EditorView.updateListener.of((update) => {
            if (!update.docChanged) return;
            const now = update.state.doc.toString();
            if (now === text) drafts.delete(key); else drafts.set(key, now);
            setDirty(now !== text);
          }),
        ],
      }),
    });
    made.dispatch({ effects: slots.colours.reconfigure(indentFor(made.state.doc, language?.config)) });
    made.scrollDOM.scrollTop = top;
    view.current = made;
    // The colours arrive a moment after the text.
    if (language) void loadLanguage(language).then((loaded) => { if (loaded && view.current === made) made.dispatch({ effects: slots.colours.reconfigure([indentFor(made.state.doc, language.config), highlighting(loaded)]) }); }).catch(() => {});
  }, [text]);
  useEffect(() => () => { view.current?.destroy(); view.current = null; }, []);
  useEffect(() => { view.current?.dispatch({ effects: slots.wrap.reconfigure(wrap ? EditorView.lineWrapping : []) }); }, [wrap]);
  useEffect(() => { setTimeout(() => view.current?.dispatch({ effects: slots.dark.reconfigure(EditorView.darkTheme.of(isDark())) })); }, [settings.theme]);

  const edit = (on: boolean) => {
    setEditing(on);
    view.current?.dispatch({ effects: slots.write.reconfigure(may(on)) });
    if (on) view.current?.focus();
  };
  const cancel = () => {
    const drop = () => { drafts.delete(key); setDirty(false); if (view.current && text !== undefined) view.current.dispatch({ changes: { from: 0, to: view.current.state.doc.length, insert: text } }); edit(false); };
    if (dirty) confirmAction(`Throw away your changes to ${nameOf(path)}?`, "The file stays as it is in the container.", "Throw away", drop); else drop();
  };
  const save = () => {
    if (!editing || !dirty || saving || !view.current) return;
    confirmAction(`Overwrite ${path}?`, fate, "Overwrite", async () => {
      const now = view.current?.state.doc.toString() ?? "";
      setSaving(true);
      const done = await send("/files/write", { ...ask, path, text: now });
      setSaving(false);
      if (done === undefined) return;
      drafts.delete(key);
      setDirty(false);
      setFile((before) => (before ? { ...before, text: now, size: new TextEncoder().encode(now).length } : before));
      edit(false);
      toast(`${nameOf(path)} saved`);
      saved();
    });
  };
  latest.current = save;

  const changeable = file && !file.binary && !file.truncated && !locked;
  return (
    <section ref={box} tabIndex={-1} className="dk-file-view" aria-label={path}
      // The first Escape leaves the text, the next one the file.
      onKeyDown={(event) => { if (event.key !== "Escape" || event.defaultPrevented) return; event.stopPropagation(); if ((event.target as HTMLElement).closest(".cm-editor") && editing) event.currentTarget.querySelector<HTMLElement>("[data-close]")?.focus(); else close(); }}>
      <header>
        <IconButton icon="chevronLeft" label="Back to the folder (Esc)" className="quiet small back" data-close onClick={close} />
        <div className="what"><strong className="truncate" title={path}>{nameOf(path)}</strong><span className="faint num">{dirty ? "Not saved" : file ? bytes(file.size) : ""}</span></div>
        {editing ? <><button className="small" onClick={cancel}>Cancel</button><button className="small primary" disabled={!dirty || saving} title="Save (Ctrl+S)" onClick={save}>Save</button></> : (
          <>
            {file && !file.binary ? <button className="small" disabled={!changeable} title={locked || (file.truncated ? "Only the beginning was read, so it cannot be saved from here." : "Change this file")} onClick={() => edit(true)}><Icon name="pencil" size={14} />Edit</button> : null}
            {file && !file.binary ? <IconButton icon="wrap" label="Break long lines" aria-pressed={wrap} className={`quiet small ${wrap ? "on" : ""}`} onClick={() => setWrap(!wrap)} /> : null}
            <IconButton icon="download" label="Copy to this computer" className="quiet small" onClick={download} />
          </>
        )}
        <IconButton icon="x" label="Close the file" className="quiet small shut" onClick={close} />
      </header>
      {file?.truncated && !file.binary ? <p className="dk-file-note"><Icon name="alert" size={14} />Only the first {bytes(new Blob([file.text]).size)} of {bytes(file.size)} are shown. <button className="link" onClick={download}>Copy it to this computer</button> to have all of it.</p> : null}
      {error && !file ? <ListState kind="error" title="It could not be read" text={error} action={{ label: "Try again", icon: "refresh", run: () => { setError(""); setTurn(turn + 1); } }} />
        : !file ? <div className="skeleton"><i style={{ width: "72%" }} /><i style={{ width: "48%" }} /><i style={{ width: "60%" }} /></div>
        : file.binary ? <ListState kind="empty" title="This file is not text" text={`${bytes(file.size)}. Copy it to this computer to open it there.`} action={{ label: "Copy to this computer", icon: "download", run: download }} />
        : null}
      <div ref={host} className="code dk-code" hidden={text === undefined} style={{ "--code-font": codeFont(settings), "--code-font-size": `${Math.min(settings.fontSize, 13)}px`, "--code-line-height": settings.lineHeight } as React.CSSProperties} />
    </section>
  );
}
