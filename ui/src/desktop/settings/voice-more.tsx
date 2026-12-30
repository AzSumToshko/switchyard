// Settings, the assistant's section, its shorter parts: "Mind" (the model that understands, and
// memory), "Speaking up" (news, quiet hours, reminders), "What she may do" (what needs a yes, and
// what she can be asked), "On screen" (her window and her faces) and "Activity" (what was said).
import { useState } from "react";
import { FlatJarvis } from "../../components/jarvis-avatar/FlatJarvis";
import { AVATAR_STATES } from "../../components/jarvis-avatar/state";
import { deedOf, FACES, unanswered, type Sent } from "../../components/jarvis-avatar/words";
import { ListState, Toggle } from "../../components/basics";
import { Icon } from "../../components/icons";
import { formatAgo, formatClock } from "../../lib/format";
import { useNow, useStore } from "../../lib/store";
import { voice } from "../../lib/voice";
import { abilities, activityOf, LANG_NAMES, languagesOf, OUTCOME_WORDS, PARTS, quietSpans, quietWords, type Outcome } from "../../lib/voice-panel";
import { useSettings } from "./draft";
import { Row } from "./fields";
import { JarvisAsk, JarvisType } from "./jarvis-card";
import { JarvisScreenRows } from "./jarvis-screen";
import { voicePost } from "./voice-install";
import { VoiceMemory } from "./voice-memory";
import { VoiceReminders } from "./voice-reminders";
import { Ability, Group, showPart, useHer } from "./voice-parts";

// ---------------- mind ----------------

/** Claude's models, then the user's own (custom-models.tsx). With one of those, Claude's stays chosen as the fallback. */
function BrainSelect() {
  const { draft } = useSettings();
  const { v, change } = useHer();
  const own = Object.entries(draft.config.custom_models ?? {}).filter(([, model]) => model.enabled !== false);
  const current = v.brain_custom ? `custom:${v.brain_custom}` : v.brain_model ?? "";
  const options: [string, string][] = [["haiku", "Claude Haiku"], ["sonnet", "Claude Sonnet"], ...own.map(([id, model]): [string, string] => [`custom:${id}`, `${model.label} (${model.model})`])];
  // One that was turned off or removed, or a Claude model written into the file by hand, stays what is shown.
  if (current && !options.some(([value]) => value === current)) options.push([current, v.brain_custom ? `${v.brain_custom} (turned off or removed)` : `Claude ${current}`]);
  const choose = (value: string) => change(value.startsWith("custom:") ? { brain_custom: value.slice(7) } : { brain_custom: "", brain_model: value });
  return <select className="her-field" aria-label="Answers come from" value={current} onChange={(event) => choose(event.target.value)}>{options.map(([value, text]) => <option key={value} value={value}>{text}</option>)}</select>;
}

export function MindPart() {
  const { v, name } = useHer();
  const note = useStore(voice, (s) => s.status?.brainNote ?? null);
  return (
    <>
      <Group title="Understanding" text="What you say to her, or type, goes to this model as text. It works out what you meant.">
        <Row title="Answers come from" text={`Haiku is the quickest. One of your own models (Settings, Custom models) keeps what you say off Claude.${note ? ` Last time: ${note}` : ""}`}><BrainSelect /></Row>
        {v.brain_custom ? <Ability name="brain_fallback" title="Ask Claude when my model does not answer" text={`Claude ${v.brain_model === "sonnet" ? "Sonnet" : "Haiku"} then gets what your model would have: your words, a summary of your tasks and the last few minutes of conversation. ${name} says when Claude answered. Off, she tells you your model did not answer.`} /> : null}
      </Group>
      <Group title="Memory" text="Kept in a file on this computer. She adds nothing by herself.">
        <Ability name="memory" title="Remember what I tell her to" text={`“${name}, remember that …” keeps a fact and “forget …” removes it. With each request, the facts that fit it best go to the model that answers.`} />
        <VoiceMemory on={v.memory === true} />
      </Group>
    </>
  );
}

// ---------------- speaking up ----------------

/** The day from midnight to midnight, with the hours she is silent filled in. */
function QuietDay({ from, to }: { from?: string; to?: string }) {
  const now = useNow(60_000);
  const minutes = new Date(now).getHours() * 60 + new Date(now).getMinutes();
  return (
    <div className="her-day" aria-hidden="true">
      <div className="her-day-bar">
        {quietSpans(from, to).map((span) => <i key={span.from} style={{ left: `${span.from * 100}%`, width: `${(span.to - span.from) * 100}%` }} />)}
        <b title="Now" style={{ left: `${(minutes / 1440) * 100}%` }} />
      </div>
      <div className="her-day-hours">{[0, 6, 12, 18, 24].map((hour) => <span key={hour} style={{ left: `${(hour / 24) * 100}%` }}>{hour}</span>)}</div>
    </div>
  );
}

/** "22:00" as this computer writes times, like the fields beside it. */
const clockWords = (time: string): string => formatClock(new Date().setHours(Number(time.slice(0, 2)), Number(time.slice(3)), 0, 0));

export function SpeakingPart() {
  const { v, name, change } = useHer();
  // An emptied field is "no time": with both empty there are no quiet hours.
  const hour = (key: "quiet_from" | "quiet_to", label: string) => (
    <label className="row">{label}<input type="time" aria-label={`Quiet hours, ${label}`} value={v[key] ?? ""} onChange={(event) => change({ [key]: event.target.value })} /></label>
  );
  return (
    <>
      <Group title="News of your tasks">
        <Ability name="announce" title="Say when a task finishes, fails or needs you" text="She tells you by herself. Work you started by voice is told when it ends even with this off; in the quiet hours only if you spoke to her in the last 15 minutes." />
        {v.announce === true ? (
          <div className="set-row her-quiet">
            <div className="text"><h2>Quiet hours</h2><p>{`${quietWords(v.quiet_from, v.quiet_to, clockWords)} Reminders keep the time they were given. Clear both times for no quiet hours.`}</p><QuietDay from={v.quiet_from} to={v.quiet_to} /></div>
            <div className="row voice-hours">{hour("quiet_from", "from")}{hour("quiet_to", "to")}</div>
          </div>
        ) : null}
      </Group>
      <Group title="Reminders" text="Kept in a file on this computer.">
        <Ability name="reminders" title="Remind me" text={`“${name}, remind me at seven to …” or “… in ten minutes to …”. “At seven” is the next seven o’clock, and she repeats the time she understood.`} />
        <VoiceReminders on={v.reminders === true} />
      </Group>
    </>
  );
}

// ---------------- what she may do ----------------

const partTitle = (id: string): string => PARTS.find((part) => part.id === id)?.title ?? id;

export function MayPart() {
  const { v, name, change } = useHer();
  const langs = languagesOf(v);
  return (
    <>
      <Group title="Before she acts" text="Stopping work and putting the computer to sleep always ask first, whatever is set here.">
        <Ability name="confirm_tasks" usual title="Ask before she starts work" text="She asks “shall I?” before a request starts a task or sends one a message." />
        <div className="set-row">
          <div className="text"><h2>Answer permission requests by voice</h2>
            <p>When a task needs approval, she reads out what the agent asks to do and waits for your yes; “allow it” and “deny it” work too. A yes lets the agent run what it asked to run. She always names it and asks first, and only ever allows it once, never for always.</p>
            {/* With this on and the voice check off, the advice is a warning: marked as one, not by colour alone. */}
            {v.owner_check === true ? <p>Only a yes in your voice counts (Hearing, Whose yes counts).</p>
              : <p className={v.approve === true ? "voice-warn" : undefined}>{v.approve === true ? <Icon name="alert" size={14} /> : null}<span>The microphone hears everyone in the room, a video or a call included. With this on, turn on “Take a yes only in my voice” as well. <button className="her-link" onClick={() => showPart("hearing")}>Go to Hearing</button></span></p>}
          </div>
          <Toggle checked={v.approve === true} onChange={(value) => change({ approve: value })} label="Answer permission requests by voice" />
        </div>
      </Group>
      <Group title="What you can ask her" text="Say it or type it, in your own words. These are examples." plain>
        <div className="her-asks">
          {abilities(name).map((one) => (
            <div key={one.id} className="her-ask">
              <h3>{one.title}</h3>
              <p>{one.text}</p>
              {langs.map((lang) => <p key={lang} className="her-said selectable" lang={lang}><span title={LANG_NAMES[lang]}>{lang.toUpperCase()}</span>{`“${one[lang]}”`}</p>)}
              {one.needs && v[one.needs.key] !== true ? <p className="her-needs"><span className="grow">{one.needs.label}</span>{one.needs.part === "may" ? null : <button className="her-link" onClick={() => showPart(one.needs!.part)}>{`Go to ${partTitle(one.needs.part)}`}</button>}</p> : null}
            </div>
          ))}
        </div>
      </Group>
    </>
  );
}

// ---------------- on screen ----------------

export function ScreenPart() {
  return (
    <>
      <Group title="Her display">
        <Ability name="display" usual title="Show answers on her display" text="A window for what does not fit in a sentence: a list, figures, what she found on the web, what a task you asked for came back with. It opens by itself and leaves the keyboard where it is. Say “hide it”, or close it." />
      </Group>
      <Group title="Her small window" text="On top of your other windows, on this computer only. Changes here take effect at once."><JarvisScreenRows /></Group>
      <Group title="What her face tells you" text="The same in the side bar and in her window. Each state has a colour, a face and a ring of its own." plain>
        <ul className="her-faces">
          {AVATAR_STATES.map((state) => (
            <li key={state}>
              <span className={`jarvis-avatar is-${state}`}><FlatJarvis still now={0} avatar={{ state, words: "", speech: null, answerBy: null, until: null }} /></span>
              <span><b>{FACES[state].title}</b><span>{FACES[state].text}</span></span>
            </li>
          ))}
        </ul>
      </Group>
    </>
  );
}

// ---------------- activity ----------------

const TONES: Record<Outcome, string> = { done: "ok", asked: "warn", failed: "bad", answered: "idle", spoke: "idle" };
const MARKS = { done: "checkCircle", asked: "clock", failed: "xCircle", answered: "spark", spoke: "bell" } as const;

export function ActivityPart() {
  const { name } = useHer();
  const status = useStore(voice, (s) => s.status);
  const skew = useStore(voice, (s) => s.skew);
  const [sent, setSent] = useState<Sent | null>(null);
  const now = useNow();
  const waiting = unanswered(sent, status, now - skew);
  const list = activityOf(status?.recent);
  return (
    <>
      <Group title={`Write to ${name}`} text="Your own words, with no name and no microphone. The answer comes on the screen and is not said aloud." plain>
        <div className="her-write">
          {status?.enabled ? <JarvisType waiting={waiting} onSent={(text) => setSent({ text, at: Date.now() - skew })} /> : <p className="voice-none">{`${name} is off. Turn her on at the top of this page and save, and you can write to her here, also without the speech service.`}</p>}
          {status?.pending && (!status.pending.expiresAt || status.pending.expiresAt > now - skew) ? <JarvisAsk status={status} onAnswer={(yes) => void voicePost("/voice/confirm", { yes })} /> : null}
        </div>
      </Group>
      <Group title="Lately" text="The last twelve exchanges, newest first." plain>
        {list.length || waiting ? (
          <ol className="her-log">
            {waiting && sent ? <li><time>{formatClock(sent.at + skew)}</time><div className="her-log-words"><p className="her-heard">{`“${sent.text}”`}</p></div><span className="status idle"><span className="spinner" />Working on it</span></li> : null}
            {list.map((item, index) => {
              const deed = item.result === "done" ? deedOf(item.action, item.reply, item.outcome) : null;
              return (
                <li key={`${item.at}.${index}`}>
                  <time title={formatAgo(item.at + skew, now)}>{formatClock(item.at + skew)}</time>
                  <div className="her-log-words selectable">{item.heard ? <p className="her-heard">{`“${item.heard}”`}</p> : null}<p>{item.reply}</p></div>
                  <span className={`status ${TONES[item.result]}`}><Icon name={MARKS[item.result]} size={14} />{deed ? deed[0]!.toUpperCase() + deed.slice(1) : OUTCOME_WORDS[item.result]}</span>
                </li>
              );
            })}
          </ol>
        ) : <div className="table-box"><ListState kind="empty" title="Nothing was said yet" text={`What you say or write to ${name}, and what she answers, shows here.`} /></div>}
      </Group>
    </>
  );
}
