// The compose files of a stack, to read and to change. Compose looks at the text a moment after
// the typing stops and the line it complains about is marked; it never stands in the way of typing.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { IconButton, ListState } from "../../../components/basics";
import { Icon } from "../../../components/icons";
import { confirmAction } from "../../../components/overlay";
import { inApp } from "../../../lib/bridge";
import { codeFont, useCode } from "../../code/state";
import type { StackRow } from "../data";
import { plural } from "../format";
import { addStack, openFolder, openInEditor, stackDo } from "./deeds";
import { discard, editorOf, goToLine, putAway, readFiles, save, useDrafts, type Draft } from "./drafts";
import { lineOf } from "./problem";

const fileName = (path: string): string => path.split(/[\\/]/).at(-1) ?? path;

function Verdict({ draft }: { draft: Draft }) {
  const { check, checking } = draft;
  if (checking || !check) return <span className="dk-st-verdict faint"><span className="spinner" />Checking</span>;
  if (!check.ok) return <span className="dk-st-verdict bad-text"><Icon name="alert" size={14} />Compose does not take it</span>;
  const remarks = check.warnings ?? [];
  if (remarks.length) return <span className="dk-st-verdict warn" title={remarks.join("\n")}><Icon name="alert" size={14} />{plural(remarks.length, "remark")}</span>;
  return <span className="dk-st-verdict faint" title={check.services.join(", ")}><Icon name="check" size={14} />No problems, {plural(check.services.length, "service")}</span>;
}

/** One line under the editor, so the text does not move when it comes and goes: the most pressing thing there is to say. */
function Foot({ stack, draft }: { stack: StackRow; draft: Draft }) {
  const { path, check } = draft;
  const view = editorOf(stack.name, path);
  if (draft.theirs !== null) return (
    <div className="dk-st-foot warn" role="status"><Icon name="alert" size={14} /><span className="grow">The file was changed by something else while you were typing. Saving yours replaces that; a copy of it is kept.</span>
      <button className="small" onClick={() => discard(stack.name, path)}>Take theirs</button><button className="small" disabled={draft.saving} onClick={() => void save(stack.name, path, { over: true, force: check?.ok === false })}>Save mine</button></div>
  );
  if (draft.problem) return <div className="dk-st-foot warn" role="status"><Icon name="alert" size={14} /><span className="grow">{draft.problem} What you typed is still here, but it cannot be saved there.</span></div>;
  if (check && !check.ok) {
    const line = view ? lineOf(check.problem, view.state.doc.toString()) : null;
    return (
      <div className="dk-st-foot bad" role="status"><Icon name="alert" size={14} /><span className="grow selectable">{draft.refused ? "Not saved. " : ""}{check.problem}</span>
        {line && view ? <button className="small" onClick={() => goToLine(view, line)}>Line {line}</button> : null}
        {draft.dirty ? <button className="small" title="Save it as it is, to go on with it later" disabled={draft.saving} onClick={() => void save(stack.name, path, { force: true })}>Save it anyway</button> : null}</div>
    );
  }
  if (draft.refused) return <div className="dk-st-foot bad" role="alert"><Icon name="alert" size={14} /><span className="grow selectable">{draft.refused}</span><IconButton icon="x" label="Put it away" className="quiet small" onClick={() => putAway(stack.name, path)} /></div>;
  if (draft.written && !draft.dirty) return (
    <div className="dk-st-foot" role="status"><Icon name="checkCircle" size={14} /><span className="grow">{stack.state === "down" ? "Saved." : "Saved. What runs is still as it was before; applying makes anew only what changed."}</span>
      <button className="small primary" disabled={Boolean(stack.job)} onClick={() => { putAway(stack.name, path); void stackDo(stack.name, "up"); }}>{stack.state === "down" ? "Bring it up" : "Apply now"}</button><button className="quiet small" onClick={() => putAway(stack.name, path)}>Later</button></div>
  );
  const remarks = check?.warnings ?? [];
  if (remarks.length) return <div className="dk-st-foot" role="status"><Icon name="alert" size={14} /><span className="grow selectable">{remarks[0]}{remarks.length > 1 ? <span className="faint"> And {remarks.length - 1} more, marked in the text.</span> : null}</span></div>;
  return null;
}

/** Holds the editor of one file, which goes on living when this is gone. */
function Editor({ stack, path }: { stack: string; path: string }) {
  const place = useRef<HTMLDivElement>(null);
  const settings = useCode((state) => state.settings);
  useLayoutEffect(() => {
    const view = editorOf(stack, path);
    if (!view) return;
    place.current!.replaceChildren(view.dom);
    // Taken off the page it has forgotten how tall its lines are, and where it was scrolled to is its own to keep.
    view.requestMeasure();
    return () => view.dom.remove();
  }, [stack, path]);
  useEffect(() => { editorOf(stack, path)?.requestMeasure(); }, [settings.fontSize, settings.lineHeight, settings.font]);
  return <div className="code dk-st-editor" ref={place} style={{ "--code-font": codeFont(settings), "--code-font-size": `${settings.fontSize}px`, "--code-line-height": String(settings.lineHeight) } as React.CSSProperties} />;
}

/** The file that was open, by stack. */
const last = new Map<string, string>();

export function Compose({ stack }: { stack: StackRow }) {
  const { name } = stack;
  const drafts = useDrafts(name);
  const [failed, setFailed] = useState("");
  const [picked, setPicked] = useState(() => last.get(name) ?? "");
  const files = stack.files.join("\n");
  useEffect(() => {
    let over = false;
    const read = () => void readFiles(name).then(() => { if (!over) setFailed(""); }, (err) => { if (!over) setFailed(String((err as Error)?.message ?? err)); });
    read();
    // Changed in another editor meanwhile: seen when the user comes back.
    window.addEventListener("focus", read);
    return () => { over = true; window.removeEventListener("focus", read); };
  }, [name, files, stack.fileMissing]);

  if (!stack.files.length) return <ListState kind="empty" title="No compose file is known" text={`The containers of ${name} do not say which file they came from. Add the file, and it is shown here.`} action={{ label: "Add its compose file", icon: "plus", run: addStack }} />;
  if (!drafts) return failed ? <ListState kind="error" title="The files could not be read" details={failed} action={{ label: "Try again", icon: "refresh", run: () => void readFiles(name).catch((err) => setFailed(String((err as Error)?.message ?? err))) }} /> : <ListState kind="loading" text="Reading the file" />;
  const draft = drafts.find((entry) => entry.path === picked) ?? drafts[0];
  if (!draft) return <ListState kind="empty" title="No compose file is known" action={{ label: "Add its compose file", icon: "plus", run: addStack }} />;
  const show = (path: string) => { last.set(name, path); setPicked(path); };
  const view = editorOf(name, draft.path);
  const blank = !view || (Boolean(draft.problem) && !draft.dirty);
  return (
    <div className="dk-st-compose" onKeyDown={(event) => { if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s" && !event.defaultPrevented) { event.preventDefault(); void save(name, draft.path); } }}>
      <div className="dk-st-bar">
        <div className="dk-st-files" role="tablist" aria-label="Compose files">
          {drafts.map((entry) => (
            <button key={entry.path} role="tab" aria-selected={entry === draft} className={entry === draft ? "on" : ""} title={entry.path} onClick={() => show(entry.path)}>
              {entry.problem ? <Icon name="alert" size={14} /> : null}{fileName(entry.path)}{entry.dirty ? <span className="dk-st-dot" title="Not saved" /> : null}
            </button>
          ))}
        </div>
        <span className="grow" />
        {blank ? null : (
          <>
            <Verdict draft={draft} />
            {draft.dirty ? <button className="quiet small" onClick={() => confirmAction("Throw away your changes?", `${fileName(draft.path)} goes back to how it is on the disk.`, "Throw away", () => discard(name, draft.path))}><Icon name="undo" size={14} />Discard</button> : null}
            <IconButton icon="braces" label="Open the file in the Code page" className="quiet small" onClick={() => openInEditor(stack, draft.path)} />
            <button className={`small ${draft.dirty ? "primary" : ""}`} disabled={!draft.dirty || draft.saving} title="Ctrl+S" onClick={() => void save(name, draft.path)}>{draft.saving ? <span className="spinner" /> : null}Save</button>
          </>
        )}
      </div>
      {blank ? (
        <div className="empty state-empty">
          <h2>{fileName(draft.path)} cannot be shown</h2>
          <p>{draft.problem || "It has not been read yet."} It was at <span className="mono selectable dk-st-where">{draft.path}</span></p>
          {inApp && stack.folder ? <div className="row"><button onClick={() => openFolder(stack.folder)}><Icon name="folder" />Open its folder</button></div> : null}
        </div>
      ) : <><Editor key={draft.path} stack={name} path={draft.path} /><Foot stack={stack} draft={draft} /></>}
    </div>
  );
}
