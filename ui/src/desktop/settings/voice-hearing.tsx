// Settings, the assistant's section, "Hearing": the speech service, the microphone, the languages,
// how she listens, the model that turns speech into text, and whose spoken yes counts.
import { useEffect, useState } from "react";
import type { VoiceConfig } from "../../../../src/config";
import { bridge } from "../../lib/bridge";
import { useStore } from "../../lib/store";
import { voice } from "../../lib/voice";
import { followupWords, languagesOf } from "../../lib/voice-panel";
import { Row } from "./fields";
import { cancelInstall, installVoice, Installing } from "./voice-install";
import { VoiceOwner } from "./voice-owner";
import { Ability, Group, Slider, useHer } from "./voice-parts";

const MODELS: [string, string][] = [
  ["large-v3-turbo", "Whisper large-v3-turbo (recommended: fast on a graphics card, 1.6 GB)"],
  ["large-v3", "Whisper large-v3 (a little more accurate, slower, 3 GB)"],
  ["medium", "Whisper medium (for a computer without a graphics card)"],
  ["small", "Whisper small (fastest, least accurate)"],
];
const DEVICES: [VoiceConfig["device"], string][] = [["auto", "Graphics card when it works"], ["cuda", "Graphics card only"], ["cpu", "Processor only"]];
const LANGUAGES: [string, string][] = [["bg,en", "Bulgarian and English"], ["bg", "Bulgarian"], ["en", "English"]];

function ServiceRow() {
  const status = useStore(voice, (s) => s.status);
  const install = status?.install;
  const running = install?.state === "running";
  const where = status?.device ? ` It runs on the ${status.device === "cuda" ? "graphics card" : "processor"}${status.compute ? ` (${status.compute})` : ""}.` : "";
  return (
    <div className="set-row">
      <div className="text"><h2>Speech service</h2>
        {running ? <Installing install={install} /> : <p>{install?.state === "failed" ? install.message : status?.installed ? `Installed in ${status.dir}.${where}${status.gpuNote ? ` ${status.gpuNote}.` : ""}` : "Not installed. It listens and speaks on this computer."}</p>}
      </div>
      {running ? <button onClick={() => void cancelInstall()}>Stop installing</button> : <button disabled={!status} onClick={() => void installVoice()}>{status?.installed ? "Install again" : "Install voice"}</button>}
    </div>
  );
}

function Microphone() {
  const { v, saved, change } = useHer();
  const installed = useStore(voice, (s) => s.status?.installed === true);
  // The list comes from the speech service, so it is there only once voice is installed.
  const [mics, setMics] = useState<{ name: string; default?: boolean }[] | null>(null);
  useEffect(() => {
    let gone = false;
    bridge.get<{ name: string; default?: boolean }[] | null>("/voice/mics").then((found) => { if (!gone) setMics(Array.isArray(found) ? found : []); }).catch(() => {});
    return () => { gone = true; };
  }, [installed]);
  const listed = mics ?? [];
  // The one in the settings stays a choice while it is unplugged.
  const lost = mics && saved.mic && saved.mic !== "default" && !listed.some((mic) => mic.name === saved.mic) ? saved.mic : null;
  return (
    <Row title="Microphone" text="The one she listens on. Muting her closes it.">
      <select className="her-field" aria-label="Microphone" value={v.mic ?? "default"} onChange={(event) => change({ mic: event.target.value })}>
        <option value="default">Windows default</option>
        {listed.map((mic) => <option key={mic.name} value={mic.name}>{mic.name + (mic.default ? " (default)" : "")}</option>)}
        {lost ? <option value={lost}>{`${lost} (not found)`}</option> : null}
      </select>
    </Row>
  );
}

export function HearingPart() {
  const { v, name, change } = useHer();
  return (
    <>
      <Group title="Microphone and languages" text="Listening happens on this computer, and nothing is recorded. Saving a change to this page starts her listening anew: for a few seconds she does not hear you.">
        <Microphone />
        <Row title="Languages" text="What you will speak. With both, she finds out which one each time, and answers in the same.">
          <select className="her-field" aria-label="Languages" value={languagesOf(v).slice().sort().join(",")} onChange={(event) => change({ languages: event.target.value.split(",") })}>
            {LANGUAGES.map(([value, text]) => <option key={value} value={value}>{text}</option>)}
          </select>
        </Row>
      </Group>
      <Group title="While you talk">
        <div className="set-row her-slider-row">
          <div className="text"><h2>Go on without her name</h2><p>After an answer she keeps listening for this long, so the next words need no name.</p></div>
          <Slider label="Listens on for" min={0} max={60} step={1} usual={6} value={v.followup_seconds ?? 6} words={followupWords} onCommit={(value) => change({ followup_seconds: value })} />
        </div>
        <Ability name="interrupt" usual title="Stop her by saying stop" text={`While she speaks, “stop”, “quiet”, “enough”, “спри” or “тихо” ends it. Through loudspeakers she can miss the word: say “${name}, stop”, or hold to talk.`} />
        <Ability name="chimes" usual title="Short sounds" text="One when she has heard her name and waits for the rest, one when she stops listening." />
      </Group>
      <Group title="Whose yes counts">
        <Ability name="owner_check" title="Take a yes only in my voice" text="A spoken yes counts only when it sounds like you. A bare “yes” is too short to tell, so say more (“yes, please do it now”) or press Yes on the screen. It keeps others in the room from answering for you; a good recording could still pass." />
        <VoiceOwner on={v.owner_check === true} languages={languagesOf(v)} />
      </Group>
      <Group title="From speech to text" text="The service on this computer that writes down what you say.">
        <ServiceRow />
        <Row title="Speech model" text="After changing it, save and choose Install again to download the new one.">
          <select className="her-field wide" aria-label="Speech model" value={v.model ?? "large-v3-turbo"} onChange={(event) => change({ model: event.target.value })}>{MODELS.map(([value, text]) => <option key={value} value={value}>{text}</option>)}</select>
        </Row>
        <Row title="Run it on" text="A graphics card answers in about a third of a second; the processor takes a few seconds.">
          <select className="her-field wide" aria-label="Run the speech model on" value={v.device ?? "auto"} onChange={(event) => change({ device: event.target.value as VoiceConfig["device"] })}>{DEVICES.map(([value, text]) => <option key={value} value={value}>{text}</option>)}</select>
        </Row>
      </Group>
    </>
  );
}
