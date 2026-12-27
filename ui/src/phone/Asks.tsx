// What agents ask the user: a question with choices, one answered in the user's own words, a
// request to use a tool from an agent that runs outside Switchyard, or the user's turn in a
// browser at the computer. Everything in them was written by agents: it is shown as text only.
import type { PhoneAsk } from "./api";
import { cap } from "../lib/format";
import { shownMarks } from "../../../src/phone-marks";
import { ALLOW_AT_COMPUTER, Glyph, ICONS, join, RequestText, Who } from "./parts";
import { act, openTask, setCompose, written, type Ui } from "./state";
import { ago } from "./words";
import { pressKey } from "../lib/keys";

/** The names Switchyard gives its own answers to a request to use a tool (src/policygate.ts). */
const tone = (ask: PhoneAsk, option: string): string => (ask.kind === "permission" ? (option === "Allow once" ? "go" : option === "Deny" ? "no" : "") : ask.kind === "handoff" ? (option === "Done" ? "go" : option === "Cancel" ? "no" : "") : "");

/** One question with every answer it takes. `bare`: on the task's own page, which already says whose question it is. */
export function AskCard({ s, ask, bare }: { s: Ui; ask: PhoneAsk; bare?: boolean }) {
  const key = "answer:" + ask.id;
  const task = ask.taskId ? s.state!.tasks.find((t) => t.id === ask.taskId) : undefined;
  const taskId = ask.taskId;
  // A request to use a tool is allowed from here only when it is shown whole (the daemon checks it too).
  const permission = ask.kind === "permission";
  const answer = async (text: string, done: string) => { if ((await act("POST", "/asks/answer", { id: ask.id, answer: text }, done)) !== undefined) setCompose(key, ""); };
  const send = () => { const text = written(key); if (text) void answer(text, "Answer sent"); };
  const who = <><Who id={task?.agent ?? ""} /><div className="grow"><div className="t one">{task?.title ?? ask.from}</div><div className="m one">{join([task?.project, task ? cap(task.agent) + " asks" : "Asks", ago(ask.at)])}</div></div></>;
  return (
    <div className="card attn question">
      {bare ? null : taskId ? <div className="row" role="button" tabIndex={0} onClick={() => void openTask(taskId)} onKeyDown={pressKey(() => void openTask(taskId))}>{who}</div>
        : <div className="row"><span className="who line"><Glyph paths={ICONS.bell} /></span><div className="grow"><div className="t one">{ask.from}</div><div className="m one">{"Asks · " + ago(ask.at)}</div></div></div>}
      <div className="t" style={{ marginTop: bare ? 0 : "8px" }}>{permission ? shownMarks(ask.question) : ask.question}</div>
      {ask.detail ? (permission ? <RequestText text={ask.detail} /> : <pre className="detail">{ask.detail}</pre>) : null}
      {permission && !ask.complete ? <div className="m" style={{ marginTop: "8px" }}>{ALLOW_AT_COMPUTER}</div> : null}
      {ask.kind === "handoff" ? <div className="m" style={{ marginTop: "8px" }}>This is done in the browser on the computer. From here you can only say that it is done, or cancel it.</div> : null}
      {ask.options.length ? <div className="opts">{ask.options.filter((option) => !permission || (option === "Allow once" && ask.complete) || option === "Deny").map((option) => <button key={option} className={"b " + tone(ask, option)} onClick={() => void answer(option, ask.kind === "permission" ? (option === "Deny" ? "Denied" : "Allowed") : "Answer sent")}>{option}</button>)}</div> : null}
      {ask.freeText ? <>
        <textarea className="reply" value={s.compose[key] || ""} placeholder={ask.options.length ? "Or answer in your own words" : "Your answer"} aria-label={"Your answer to: " + ask.question} onChange={(event) => setCompose(key, event.target.value)} />
        <div className="btns" style={{ marginTop: "8px" }}><button className={"b" + (ask.options.length ? "" : " go")} disabled={!(s.compose[key] || "").trim()} onClick={send}>Send answer</button></div></> : null}
    </div>
  );
}

/** Every open question, at the top of Now. */
export function AsksView({ s }: { s: Ui }) {
  const asks = s.state!.asks ?? [];
  return asks.length ? <><h2>{asks.length === 1 ? "A question for you" : "Questions for you"}</h2>{asks.map((ask) => <AskCard key={ask.id} s={s} ask={ask} />)}</> : null;
}
