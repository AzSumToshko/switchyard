// What moved since last time, one figure per row, on a tray. Ported from affectUI's change-summary
// (MIT, Copyright (c) 2026 Florian Höller (adfects); ui/NOTICE.md), restyled with the app's own colours.
import { Icon } from "../icons";

export interface Change {
  label: string;
  /** What happened, in words: "5, up from 3". */
  text: string;
  /** Which way it went. Left out when it did not move or there is nothing to compare with. */
  direction?: "up" | "down";
  /** Whether that is good or bad news. Most figures are neither. */
  tone?: "ok" | "bad";
}

export function ChangeSummary({ title, period, changes }: { title: string; period?: string; changes: Change[] }) {
  return (
    <section className="kit-tray" aria-label={title}>
      <header><Icon name="gauge" /><h2 className="grow truncate">{title}</h2>{period ? <span className="faint truncate">{period}</span> : null}</header>
      <dl className="kit-sheet kit-changes">
        {changes.map((change) => (
          <div key={change.label}>
            <dt className="truncate">{change.label}</dt>
            <dd><span className={`trend ${change.tone ?? ""} ${change.direction ?? "flat"}`} aria-hidden="true"><Icon name={change.direction ? "arrowUp" : "minus"} size={12} /></span><span className="num">{change.text}</span></dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
