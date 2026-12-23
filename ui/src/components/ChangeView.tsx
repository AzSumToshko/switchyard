// One file's change as a collapsible diff, showing only the lines around each edit.
import { useMemo, useState } from "react";
import { diffWindow, lineDiff } from "../lib/diff";
import { pressKey } from "../lib/keys";
import type { FileChange } from "../lib/types";
import { Icon } from "./icons";

export function ChangeView({ change, basePath, open: startOpen = false, onOpen }: { change: FileChange; basePath?: string; open?: boolean; onOpen?: (path: string) => void }) {
  const [open, setOpen] = useState(startOpen);
  const name = basePath && change.path.startsWith(basePath) ? change.path.slice(basePath.length).replace(/^[\\/]/, "") : change.path;
  const rows = useMemo(() => (change.truncated ? [] : lineDiff(change.oldText ?? "", change.newText)), [change.truncated, change.oldText, change.newText]);
  const added = useMemo(() => rows.filter((r) => r.type === "+").length, [rows]);
  const removed = useMemo(() => rows.filter((r) => r.type === "-").length, [rows]);
  // The lines are only laid out once the file is opened: a task can change many large files.
  const shown = useMemo(() => (open && !change.truncated ? diffWindow(rows) : []), [open, change.truncated, rows]);
  const toggle = () => setOpen((value) => !value);

  return (
    <div className="change">
      <div className="change-head" role="button" tabIndex={0} title={change.path} onClick={toggle} onKeyDown={pressKey(toggle)}>
        <span><Icon name={open ? "chevronDown" : "chevronRight"} size={14} /></span>
        <span className="truncate">{name}</span>
        <span className="counts num">
          {change.oldText === null && !change.truncated ? <span className="faint">new file</span> : null}
          {added ? <span className="add">{`+${added}`}</span> : null}
          {removed ? <span className="del">{`−${removed}`}</span> : null}
          {onOpen ? <button className="small quiet" title="Open this file in the editor" onClick={(event) => { event.stopPropagation(); onOpen(change.path); }}>Open</button> : null}
        </span>
      </div>
      <div className="diff selectable" hidden={!open}>
        {!open ? null : change.truncated ? <div className="diff-gap">This file is too large to show here.</div> : (
          <>
            {shown.map((item, index) => "skipped" in item
              ? <div key={index} className="diff-gap">{`${item.skipped} unchanged ${item.skipped === 1 ? "line" : "lines"}`}</div>
              : <div key={index} className={`diff-line ${item.row.type === "+" ? "add" : item.row.type === "-" ? "del" : ""}`}><span className="no">{item.row.oldNo ?? ""}</span><span className="no">{item.row.newNo ?? ""}</span><span className="code">{`${item.row.type} ${item.row.text}`}</span></div>)}
            {!added && !removed ? <div className="diff-gap">No line changes.</div> : null}
          </>
        )}
      </div>
    </div>
  );
}
