// Settings, the assistant's section: the voice she takes a yes from, under the switch for the voice check. It
// says whether a voice is known, has the owner read three phrases aloud to learn it, and forgets
// it. The daemon does the learning (src/jarvis.ts, enrol); this asks how it goes once a second
// while it lasts. Learning and forgetting happen at once, not with Save changes.
import { useEffect, useRef, useState } from "react";
import { Icon } from "../../components/icons";
import { confirmAction, toast } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { useStore } from "../../lib/store";
import { useVoiceReading, voice } from "../../lib/voice";
import { Panel, reason, useAnswer, useHer } from "./voice-parts";

/** How learning goes (Enrolling in src/jarvis.ts, which the interface cannot import: see lib/voice-status.ts). */
interface Enrolling { state: "downloading" | "listening" | "done" | "failed"; step: number; phrases: string[]; problem: string | null }
/** GET /voice/owner. */
interface OwnerView { enabled: boolean; enrolled: boolean; model: boolean; phrases: { en: string[]; bg: string[] }; enrolling: Enrolling | null }

/** Why the last phrase was not taken. */
const NOT_TAKEN: Record<string, string> = {
  short: "That was too short to tell a voice by. Read the whole phrase.",
  different: "That did not sound like the voice of the phrases before. Read it again, with nothing else making a sound.",
};
/** Why learning ended early. Anything else is the daemon's own sentence. */
const ENDED: Record<string, string> = {
  silence: "Nothing was heard for a while.",
  muted: "She was muted.",
  busy: "She was busy with something else. Try again in a moment.",
  interrupted: "Something else was said meanwhile.",
  unavailable: "The voice check could not be loaded. Install voice again (Speech service, above).",
};

/** Why she cannot hear phrases now, or nothing when she can. */
function cannotHear(name: string, status: { state: string; enabled?: boolean; muted?: boolean } | null): string | null {
  if (!status || !status.enabled || status.state === "off" || status.state === "not_installed" || status.state === "installing") return `${name} is off. Turn her on at the top of this page and save; then she can learn your voice.`;
  if (status.state === "starting") return `${name} is starting. She can learn your voice in a moment.`;
  if (status.state === "failed") return `${name} is not running, so she cannot hear you.`;
  if (status.muted || status.state === "muted") return `${name} is muted, so she cannot hear you. Let her listen again with the button at the top of this page.`;
  return null;
}

/** `on` is the switch as the page shows it, saved or not; `languages` are the ones she listens for. */
export function VoiceOwner({ on, languages }: { on: boolean; languages: string[] }) {
  useVoiceReading();
  const { name } = useHer();
  const status = useStore(voice, (s) => s.status);
  const { answer, failed, take, read } = useAnswer<OwnerView>("/voice/owner");
  const [lang, setLang] = useState<"en" | "bg">(languages[0] === "bg" ? "bg" : "en");
  const [refused, setRefused] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // How learning ended is shown only when it was watched from here: an old ending is no news.
  const watched = useRef(false);
  const enrolling = answer?.enrolling ?? null;
  const going = enrolling?.state === "downloading" || enrolling?.state === "listening";
  if (going) watched.current = true;
  useEffect(() => {
    if (!going) return;
    const timer = setInterval(() => void read(), 1000);
    return () => clearInterval(timer);
  }, [going, read]);
  // With the check off and no voice known there is nothing to say.
  if (!on && !answer?.enrolled && !going) return null;

  const send = async (path: string, body?: unknown): Promise<boolean> => {
    setBusy(true);
    setRefused(null);
    try {
      take(await bridge.post<OwnerView>(path, body));
      return true;
    } catch (err) {
      setRefused(reason(err));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const known = answer?.enrolled === true;
  const blocked = cannotHear(name, status);
  const ended = watched.current && !going ? enrolling : null;
  const phrases = enrolling?.phrases ?? [];
  return (
    <Panel label="Your voice" ready={answer !== null} failed={failed} retry={() => void read()}>
      <div className="voice-panel-head">
        <span className={`status ${known ? "ok" : "idle"}`}><Icon name={known ? "checkCircle" : "slashCircle"} /></span>
        <p className="grow">
          {known ? `${name} knows your voice.` : `${name} does not know your voice yet.`}
          {known && !on ? " The check is off, so it is not used." : !known && on ? " Until she does, every yes has to be pressed on the screen." : ""}
          {" Learning and forgetting apply at once."}
        </p>
        {going ? null : (
          <>
            {!blocked && languages.length > 1 ? (
              <select className="voice-lang" aria-label="Language of the phrases to read" value={lang} onChange={(event) => setLang(event.target.value === "bg" ? "bg" : "en")}>
                <option value="en">Phrases in English</option><option value="bg">Phrases in Bulgarian</option>
              </select>
            ) : null}
            {!blocked ? <button className="small" disabled={busy} onClick={() => void send("/voice/owner/enrol", { lang })}>{known ? "Learn my voice again" : "Learn my voice"}</button> : null}
            {known ? <button className="small danger" disabled={busy} onClick={() => confirmAction("Forget your voice?", `${name} deletes what she learned of your voice. While the voice check is on, every yes then has to be pressed on the screen until she has learned your voice again.`, "Forget my voice", async () => { if (await send("/voice/owner/forget")) toast("Voice forgotten"); })}>Forget my voice</button> : null}
          </>
        )}
      </div>
      {blocked && !going ? <p className="voice-none">{blocked}</p> : null}
      {refused ? <p className="error-text" role="alert">{refused}</p> : null}
      {going || ended ? (
        <div className="voice-learn" role="status" aria-live="polite">
          {enrolling?.state === "downloading" ? (
            <p className="row"><span className="spinner" />Getting what the voice check needs. This happens once and can take a minute.</p>
          ) : enrolling?.state === "listening" ? (
            <>
              <p className="label">{`Read this aloud (phrase ${Math.min(enrolling.step + 1, phrases.length)} of ${phrases.length})`}</p>
              <p className="voice-phrase selectable">{phrases[enrolling.step] ?? ""}</p>
              <p className="row voice-steps">{phrases.map((_, index) => <i key={index} className={index < enrolling.step ? "in" : ""} />)}<span>{`${enrolling.step} of ${phrases.length} ${enrolling.step === 1 ? "is" : "are"} in. None of it is written down.`}</span></p>
              {enrolling.problem ? <p className="voice-warn">{NOT_TAKEN[enrolling.problem] ?? enrolling.problem}</p> : null}
            </>
          ) : enrolling?.state === "done" ? (
            <p className="row"><span className="status ok"><Icon name="check" /></span>{`All ${phrases.length} phrases are in.`}</p>
          ) : (
            <p className="voice-warn">{`It stopped before all the phrases were in. ${ENDED[enrolling?.problem ?? ""] ?? enrolling?.problem ?? ""}${known ? " The voice she knew before is kept." : ""}`}</p>
          )}
          {going ? <div className="row"><button className="small" disabled={busy} onClick={() => void send("/voice/owner/cancel")}>Cancel</button></div> : null}
        </div>
      ) : null}
    </Panel>
  );
}
