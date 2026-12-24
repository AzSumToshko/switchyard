// Small pieces every window uses: an agent's mark, a task's status, a usage bar, a ticking
// duration, an icon-only button, a switch, a strip of tabs, and what a list shows when it has
// nothing to show.
import type { ButtonHTMLAttributes, KeyboardEvent, ReactNode } from "react";
import { agentName, formatClock, formatDuration, isActive, level, statusMeta, taskElapsed } from "../lib/format";
import { useNow } from "../lib/store";
import type { AnyTask } from "../lib/types";
import { Icon, type IconName } from "./icons";
import { AGENT_MARKS } from "./marks";

/** The product's own mark for a known agent; a person for you; a letter otherwise. */
export function AgentMark({ id, size = 16 }: { id: string; size?: number }) {
  const paths = AGENT_MARKS[id];
  if (paths) {
    return (
      <span className={`mark ${id}`} title={agentName(id)}>
        <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" aria-hidden="true">{paths.map((d, index) => <path key={index} d={d} />)}</svg>
      </span>
    );
  }
  if (id === "you") return <span className="mark" title="You"><Icon name="user" size={size} /></span>;
  return <span className="mark letter" style={{ width: size, height: size }} title={agentName(id)}>{(id[0] ?? "?").toUpperCase()}</span>;
}

export function AgentLabel({ id, size = 16 }: { id: string; size?: number }) {
  return <span className="agent"><AgentMark id={id} size={size} /><span className="truncate">{agentName(id)}</span></span>;
}

export function StatusIcon({ status }: { status: string }) {
  const meta = statusMeta(status);
  return <span className={`status ${meta.tone}`} title={meta.label}>{status === "running" ? <span className="spinner" /> : <Icon name={meta.icon ?? "clock"} />}</span>;
}

/** A usage bar. `tick` marks how much of the window has elapsed. */
export function Meter({ used, tick, className = "" }: { used: number; tick?: number | null; className?: string }) {
  return (
    <div className={`meter ${level(used)} ${className}`}>
      <i style={{ width: `${Math.min(100, Math.max(0, used * 100))}%` }} />
      {tick != null ? <b style={{ left: `${Math.min(100, Math.max(0, tick * 100))}%` }} title="Share of the window that has passed" /> : null}
    </div>
  );
}

/** A duration counting up from `start`, once a second. */
export function Ticking({ start }: { start: number }) {
  const now = useNow();
  return <>{formatDuration(now - start)}</>;
}

/** A task's duration: it ticks while the task runs and freezes when it ends. */
export function ElapsedLabel({ task }: { task: Pick<AnyTask, "status" | "startedAt" | "createdAt" | "endedAt"> }) {
  return <span className="num">{isActive(task) ? <Ticking start={task.startedAt ?? task.createdAt} /> : taskElapsed(task)}</span>;
}

/** An icon-only button. The label is its tooltip and its name for assistive technology. */
export function IconButton({ icon, label, className = "quiet", ...rest }: { icon: IconName; label: string; className?: string } & Omit<ButtonHTMLAttributes<HTMLButtonElement>, "className" | "title" | "aria-label">) {
  return <button className={`${className} icon-button`} title={label} aria-label={label} {...rest}><Icon name={icon} /></button>;
}

/** A switch. `label` names it for assistive technology; the visible text sits beside it. */
export function Toggle({ checked, onChange, label, disabled }: { checked: boolean; onChange: (value: boolean) => void; label: string; disabled?: boolean }) {
  return <span className="switch"><input type="checkbox" role="switch" checked={checked} disabled={disabled} aria-label={label} onChange={(event) => onChange(event.target.checked)} /><i /></span>;
}

export interface TabItem<T extends string> { id: T; label: string; count?: number | null }

/**
 * A strip of choices, in one of two looks, so the same kind of choice looks the same on every page.
 * "navigation" changes which part of a page or a panel is shown: underlined, a tab list to
 * assistive technology, with Left and Right moving along it. "filter" narrows a list that stays
 * where it is: filled chips that are pressed or not.
 */
export function Tabs<T extends string>({ variant, items, value, onChange, label, id }: { variant: "navigation" | "filter"; items: TabItem<T>[]; value: T; onChange: (id: T) => void; label: string; id?: string }) {
  const count = (item: TabItem<T>) => (item.count ? <span className="count">{item.count}</span> : null);
  if (variant === "filter") {
    return (
      <div className="tabs" id={id} role="group" aria-label={label}>
        {items.map((item) => <button key={item.id} className={item.id === value ? "on" : ""} aria-pressed={item.id === value} onClick={() => onChange(item.id)}>{item.label}{count(item)}</button>)}
      </div>
    );
  }
  // One tab takes the Tab key; the arrows go to the others, and showing follows the focus.
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const at = items.findIndex((item) => item.id === value);
    const next = event.key === "ArrowRight" ? at + 1 : event.key === "ArrowLeft" ? at - 1 : event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : null;
    const item = next === null ? undefined : items[(next + items.length) % items.length];
    if (!item) return;
    event.preventDefault();
    onChange(item.id);
    event.currentTarget.querySelectorAll<HTMLElement>("[role=tab]")[items.indexOf(item)]?.focus();
  };
  // The strip can always be reached: when none of its tabs is the one shown, the first takes the Tab key.
  const stop = items.some((item) => item.id === value) ? value : items[0]?.id;
  return (
    <div className="tabs" id={id} role="tablist" aria-label={label} onKeyDown={move}>
      {items.map((item) => <button key={item.id} className={item.id === value ? "on" : ""} role="tab" aria-selected={item.id === value} tabIndex={item.id === stop ? 0 : -1} onClick={() => onChange(item.id)}>{item.label}{count(item)}</button>)}
    </div>
  );
}

export interface ListAction { label: string; run: () => void; icon?: IconName }

/**
 * What a list shows when it has no rows to show: it is loading, it is empty, or loading it
 * failed. One look for each on every page, so a failure never passes for an empty list.
 * `full` is for a state that is all a page has to show: larger, and in the middle of the page.
 */
export function ListState({ kind, title, text, details, action, full }: { kind: "loading" | "empty" | "error"; title?: ReactNode; text?: ReactNode; /** What failed, as the program put it: kept out of the way, for whoever needs it. */ details?: string | null; action?: ListAction | null; full?: boolean }) {
  return (
    <div className={`empty state-${kind}${full ? " full" : ""}`} role={kind === "error" ? "alert" : "status"}>
      {kind === "loading" ? <span className="spinner" /> : kind === "error" ? <span className="status bad"><Icon name="alert" size={full ? 32 : 20} /></span> : null}
      {title ? <h2>{title}</h2> : null}
      {text ? <p>{text}</p> : null}
      {details ? <details className="state-details"><summary>Details</summary><pre className="selectable">{details}</pre></details> : null}
      {action ? <div className="row"><button className={kind === "empty" ? "primary" : ""} onClick={action.run}>{action.icon ? <Icon name={action.icon} size={14} /> : null}{action.label}</button></div> : null}
    </div>
  );
}

/** Shown above data that is still on screen although the newest could not be read: what is seen is old, since when, and how to try again. */
export function StaleNote({ readAt, retry }: { readAt?: number | null; retry?: (() => void) | null }) {
  return (
    <div className="stale-note" role="status">
      <Icon name="alert" size={14} />
      <span className="grow">{readAt ? `This is what was read at ${formatClock(readAt)}. The newest could not be loaded.` : "The newest could not be loaded; this is the last reading."}</span>
      {retry ? <button className="small" onClick={retry}><Icon name="refresh" size={14} />Try again</button> : null}
    </div>
  );
}

/** Lines of grey bars standing in for content that is loading. */
export function Skeleton({ widths, className = "", label }: { widths: number[]; className?: string; label?: string }) {
  return <div className={`skeleton ${className}`} aria-label={label}>{widths.map((width, index) => <i key={index} style={{ width: `${width}%` }} />)}</div>;
}
