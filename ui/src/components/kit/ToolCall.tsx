// One step of an agent as a row: what kind it is, what it did, how long it took and how it ended;
// opened, what it was called with and what came back. Ported from affectUI's tool-call-card (MIT,
// Copyright (c) 2026 Florian Höller (adfects); ui/NOTICE.md), as rows of a list instead of cards of their
// own. Everything shown is the agent's text: React children only, coloured by splitting it.
import { memo, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { pressKey } from "../../lib/keys";
import { useNow } from "../../lib/store";
import type { LogEntry } from "../../lib/types";
import { IconButton } from "../basics";
import { Icon, type IconName } from "../icons";
import { copyText } from "../overlay";

/** The kinds the agent protocol knows. A step without one is shown by whether it ran a command. */
const KIND_ICONS: Record<string, IconName> = { read: "review", edit: "commit", delete: "trash", move: "arrowRight", search: "search", execute: "terminal", think: "spark", fetch: "globe" };

/** Below a minute a step's time is worth its tenths: 90ms, 6.1s, 2m 05s. */
function took(ms: number): string {
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  if (ms < 60_000) return `${(Math.floor(ms / 100) / 10).toFixed(1)}s`;
  const seconds = Math.floor(ms / 1000);
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(seconds / 3600)}h ${String(Math.floor(seconds / 60) % 60).padStart(2, "0")}m`;
}

/** Counts up while the step runs, in whole seconds. */
function Running({ since }: { since: number }) {
  const now = useNow();
  const ms = Math.max(0, now - since);
  return <>{ms < 60_000 ? `${Math.floor(ms / 1000)}s` : took(ms)}</>;
}

// Strings (keys when a colon follows), literals and numbers; everything else stays as it is.
const TOKEN = /("(?:[^"\\]|\\.)*")(\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;

function coloured(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(TOKEN)) {
    if (match.index > last) out.push(text.slice(last, match.index));
    const kind = match[1] ? (match[2] ? "key" : "str") : /^[tfn]/.test(match[0]) ? "lit" : "num";
    out.push(<span key={match.index} className={`t-${kind}`}>{match[1] ?? match[0]}</span>);
    if (match[2]) out.push(match[2]);
    last = match.index + match[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** JSON is laid out over lines; anything else, JSON that was cut short included, is shown as it came. */
function laidOut(text: string): { text: string; json: boolean } {
  const start = text.trimStart()[0];
  if (start === "{" || start === "[") {
    try {
      return { text: JSON.stringify(JSON.parse(text), null, 2), json: true };
    } catch { /* not JSON */ }
  }
  return { text, json: false };
}

/** Taller than this (px), a block is cut with a fade and "Show all". */
const CAP = 200;

function Block({ label, value, bad = false }: { label: string; value: string; bad?: boolean }) {
  const shown = laidOut(value);
  const pre = useRef<HTMLPreElement>(null);
  const [long, setLong] = useState(false);
  const [all, setAll] = useState(false);
  useLayoutEffect(() => { if (pre.current) setLong(pre.current.scrollHeight > CAP + 24); }, [shown.text]);
  return (
    <div className="block">
      <div className="head"><span className="grow">{label}</span><IconButton icon="copy" label={`Copy: ${label.toLowerCase()}`} className="quiet small" onClick={() => void copyText(value)} /></div>
      <pre ref={pre} className={`selectable ${long && !all ? "cut" : ""} ${bad ? "bad" : ""}`}>{shown.json ? coloured(shown.text) : shown.text}</pre>
      {long ? <button className="quiet small" aria-expanded={all} onClick={() => setAll(!all)}>{all ? "Show less" : "Show all"}</button> : null}
    </div>
  );
}

type Step = Pick<LogEntry, "text" | "status" | "detail" | "kind" | "args" | "result" | "endedAt">;

/**
 * `running` says whether the step is still going on: only the caller knows whether its task is.
 * `id` is what `toggle` is called with. Drawn again only when what it shows changes, since a
 * task's log is read anew every second.
 */
export const ToolCall = memo(function ToolCall({ id, text, status, detail, kind, args, result, at, endedAt, running, open, toggle }: Step & { id: string; at: number; running: boolean; open: boolean; toggle: (id: string) => void }) {
  const command = detail && detail.trim() !== text.trim() ? detail : undefined;
  const more = Boolean(command || args || result);
  // What is inside is drawn the first time it is opened, and stays so that closing can be seen.
  const seen = useRef(false);
  if (open && more) seen.current = true;
  const flip = () => toggle(id);
  const failed = status === "failed";
  return (
    <div className={`kit-tool ${running ? "running" : ""} ${open && more ? "open" : ""}`}>
      <div className="line" title={text} {...(more ? { role: "button", tabIndex: 0, "aria-expanded": open, onClick: flip, onKeyDown: pressKey(flip) } : {})}>
        <span className="kind"><Icon name={KIND_ICONS[kind ?? ""] ?? (detail ? "terminal" : "sliders")} size={14} /></span>
        <span className="truncate selectable grow">{text.replace(/\s+/g, " ")}</span>
        <span className="time num">{running ? <Running since={at} /> : endedAt ? took(Math.max(0, endedAt - at)) : null}</span>
        {running ? <span className="spinner" role="img" aria-label="Running" />
          : status === "completed" ? <span className="status ok landed" role="img" aria-label="Done"><Icon name="check" size={14} /></span>
          : failed ? <span className="status bad landed" role="img" aria-label="Failed"><Icon name="x" size={14} /></span>
          : <span className="status idle" role="img" aria-label="Not finished"><Icon name="slashCircle" size={14} /></span>}
        <span className="turn">{more ? <Icon name="chevronDown" size={14} /> : null}</span>
      </div>
      <div className="body" inert={!open}>
        <div className="clip">
          {seen.current ? (
            <div className="blocks">
              {command ? <Block label="Command" value={command} /> : null}
              {args ? <Block label="Called with" value={args} /> : null}
              {result ? <Block label={failed ? "What went wrong" : "Result"} value={result} bad={failed} /> : running ? <p className="note">Waiting for the result…</p> : null}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
});
