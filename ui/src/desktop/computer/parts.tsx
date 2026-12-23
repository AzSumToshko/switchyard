// Small pieces the parts of the Computer page share.
import type { ReactNode } from "react";
import { AgentMark } from "../../components/basics";
import { navigate } from "../navigate";
import type { Who } from "./data";

/** A titled group of rows. */
export function Group({ title, text, actions, children }: { title: string; text?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <section>
      <div className="section-head"><div className="grow"><h2>{title}</h2>{text ? <p>{text}</p> : null}</div>{actions}</div>
      {children}
    </section>
  );
}

/** Someone's mark and name. A Switchyard task's name opens the task. */
export function WhoLabel({ who }: { who: Who }) {
  const { task } = who;
  return (
    <span className="computer-who">
      <AgentMark id={who.agent} size={14} />
      {task ? <button className="computer-link truncate" title="Open the task" onClick={() => navigate(`task:${task.id}`)}>{who.name}</button> : <span className="truncate">{who.name}</span>}
    </span>
  );
}

/** Said where a part of the toolbox gave no answer: an older service, or that part did not start. */
export const Missing = ({ what }: { what: string }) => <div className="note">{`${what} not available. The background service may be older than this window, or this part of it did not start.`}</div>;
