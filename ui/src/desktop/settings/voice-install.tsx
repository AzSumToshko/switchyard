// Installing the speech service: the button's action and how far it is, shown at the top of the
// assistant's section while she is not installed and in its "Hearing" part always.
import { attempt } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { voice, type VoiceStatus } from "../../lib/voice";

/** Sends one of her buttons, and takes what the daemon answers into her status at once. */
export function voicePost(path: string, body?: unknown) {
  return attempt(async () => {
    const answer = await bridge.post<Partial<VoiceStatus>>(path, body);
    voice.set((s) => ({ status: { ...s.status, ...answer } as VoiceStatus }));
  });
}

export const installVoice = () => voicePost("/voice/install");
/** Stops an install that hangs; it can be started again at once. */
export const cancelInstall = () => voicePost("/voice/install/cancel");

/** What is being fetched now, and how much of it is there when that is known. */
export function Installing({ install }: { install: VoiceStatus["install"] }) {
  const share = install?.progress ?? null;
  return (
    <div className="her-installing">
      <p role="status">{install?.message || "Installing"}</p>
      <div className={`her-progress${share === null ? " is-unknown" : ""}`} role="progressbar" aria-label="Installing voice" aria-valuemin={0} aria-valuemax={100} aria-valuenow={share === null ? undefined : Math.round(share * 100)}>
        <i style={share === null ? undefined : { width: `${Math.min(100, Math.max(0, share * 100))}%` }} />
      </div>
    </div>
  );
}
