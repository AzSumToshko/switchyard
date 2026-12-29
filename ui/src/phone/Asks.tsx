// What agents ask the user: a question with choices, one answered in the user's own words, a
// request to use a tool from an agent that runs outside Switchyard, or the user's turn in a
// browser at the computer. Everything in them was written by agents: it is shown as text only.
import type { PhoneAsk } from "./api";
import { cap } from "../lib/format";
import { shownMarks } from "../../../src/phone-marks";
import { ALLOW_AT_COMPUTER, Glyph, ICONS, join, READ_TO_END, RequestText, useReadToEnd, useSettled, Who } from "./parts";
import { act, openTask, setCompose, written, type Ui } from "./state";
import { ago } from "./words";
import { pressKey } from "../lib/keys";

/** The names Switchyard gives its own answers to a request to use a tool or a secret (src/policygate.ts). */
const tone = (ask: PhoneAsk, option: string): string => (ask.kind === "permission" ? (option === "Allow once" ? "go" : option === "Deny" ? "no" : "") : ask.kind === "handoff" ? (option === "Done" ? "go" : option === "Cancel" ? "no" : "") : "");

/** One question with every answer it takes. `bare`: on the task's own page, which already says whose question it is. */
export function AskCard({ s, ask, bare }: { s: Ui; ask: PhoneAsk; bare?: boolean }) {
  const key = "answer:" + ask.id;
  const task = ask.taskId ? s.state!.tasks.find((t) => t.id === ask.taskId) : undefined;
  const taskId = ask.taskId;
  // A request to use a tool or a secret is allowed from here only once, and only when it is shown
  // whole (the daemon checks both too): a standing answer is never offered.
  const permission = ask.kind === "permission";
  const offered = ask.options.filter((option) => !permission || (option === "Allow once" && ask.complete) || option === "Deny");
  // And only once the whole request has been on screen: padding must not hide what it runs.
  const { read: seen, onSeen } = useReadToEnd(ask.detail, permission && Boolean(ask.detail));
  // And not in the first moment after it appears (useSettled).
  const settled = useSettled(ask.id);
  const read = seen && (!permission || settled);
  const answer = async (text: string, done: string) => { if ((await act("POST", "/asks/answer", { id: ask.id, answer: text }, done)) !== undefined) setCompose(key, ""); };
  const send = () => { const text = written(key); if (text) void answer(text, "Answer sent"); };
  const who = <><Who id={task?.agent ?? ""} /><div className="grow"><div className="t one">{task?.title ?? shownMarks(ask.from)}</div><div className="m one">{join([task?.project, task ? cap(task.agent) + " asks" : "Asks", ago(ask.at)])}</div></div></>;
  return (
    <div className="card attn question">
      {bare ? null : taskId ? <div className="row" role="button" tabIndex={0} onClick={() => void openTask(taskId)} onKeyDown={pressKey(() => void openTask(taskId))}>{who}</div>
        : <div className="row"><span className="who line"><Glyph paths={ICONS.bell} /></span><div className="grow"><div className="t one">{shownMarks(ask.from)}</div><div className="m one">{"Asks · " + ago(ask.at)}</div></div></div>}
      <div className="t" style={{ marginTop: bare ? 0 : "8px" }}>{shownMarks(ask.question)}</div>
      {/* Every word in it was written by an agent: characters that change how it reads are written out. */}
      {ask.detail ? (permission ? <RequestText text={ask.detail} onSeen={onSeen} /> : <pre className="detail">{shownMarks(ask.detail)}</pre>) : null}
      {permission && !ask.complete ? <div className="m" style={{ marginTop: "8px" }}>{ALLOW_AT_COMPUTER}</div> : null}
      {permission && ask.complete && !seen && offered.includes("Allow once") ? <div className="m" style={{ marginTop: "8px" }}>{READ_TO_END}</div> : null}
      {ask.kind === "handoff" ? <div className="m" style={{ marginTop: "8px" }}>This is done in the browser on the computer. From here you can only say that it is done, or cancel it.</div> : null}
      {offered.length ? <div className="opts">{offered.map((option) => <button key={option} className={"b " + tone(ask, option)} disabled={permission && option !== "Deny" && !read} onClick={() => void answer(option, permission ? (option === "Deny" ? "Denied" : "Allowed") : "Answer sent")}>{shownMarks(option)}</button>)}</div> : null}
      {ask.freeText ? <>
        <textarea className="reply" value={s.compose[key] || ""} placeholder={ask.options.length ? "Or answer in your own words" : "Your answer"} aria-label={"Your answer to: " + shownMarks(ask.question)} onChange={(event) => setCompose(key, event.target.value)} />
        <div className="btns" style={{ marginTop: "8px" }}><button className={"b" + (ask.options.length ? "" : " go")} disabled={!(s.compose[key] || "").trim()} onClick={send}>Send answer</button></div></> : null}
    </div>
  );
}

/** Every open question, at the top of Now. */
export function AsksView({ s }: { s: Ui }) {
  const asks = s.state!.asks ?? [];
  return asks.length ? <><h2>{asks.length === 1 ? "A question for you" : "Questions for you"}</h2>{asks.map((ask) => <AskCard key={ask.id} s={s} ask={ask} />)}</> : null;
}
