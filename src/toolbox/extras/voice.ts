// Speaking to the user and asking them something out loud, for agents.
//
// Both go through Jarvis (src/jarvis.ts), so there is one voice, one microphone and one place that
// decides whose turn it is: an agent waits while the user gives Jarvis a command, and what the
// user answers an agent is never taken for a command. The microphone is only ever opened by
// Jarvis's own service, while the user has it turned on and not muted. Speaking also works
// without it: with Jarvis's voice when that is installed but Jarvis is off, and otherwise with the
// voices Windows has.
import type { Jarvis, Lang } from "../../jarvis";
import { installProblem, sayOnce } from "../../jarvis";
import { isNotRunning, namesOf, wordsOf } from "../../jarvis-words";
import type { VoiceConfig } from "../../config";
import { guard, release } from "../../procguard";
import type { Toolbox } from "../service";
import { ToolError, type Caller, type ToolResult } from "../outputs";

const MAX_CHARS = 1500;
/** How long an agent waits for the user, or for another agent, to finish speaking. */
const WAIT_MS = 45_000;

const languageOf = (text: string): Lang => (/[Ѐ-ӿ]/.test(text) ? "bg" : "en");

/** The agent as the user hears it named: "Claude", "Codex", or "An agent" when it is not known. */
export function speakerOf(caller: Pick<Caller, "client">, lang: Lang): string {
  const client = String(caller.client ?? "").toLowerCase();
  const known: Record<string, string> = { claude: "Claude", codex: "Codex", cursor: "Cursor", gemini: "Gemini" };
  const name = Object.entries(known).find(([key]) => client.includes(key))?.[1];
  return name ?? (lang === "bg" ? "Агент" : "An agent");
}

/**
 * An agent's words as they are said: announced as the agent's ("Claude says: …"), so the user
 * never takes them for the assistant's own, or for an answer she worked out.
 */
export function announced(caller: Pick<Caller, "client">, text: string, lang: Lang, asking = false): string {
  const who = speakerOf(caller, lang);
  const verb = lang === "bg" ? (asking ? "пита" : "казва") : asking ? "asks" : "says";
  return `${who} ${verb}: ${text}`;
}

/** Speaks with the voices built into Windows. Returns the voice used, and whether it was one for the language. */
export async function windowsSpeak(text: string, lang: Lang, voice: string | undefined, signal?: AbortSignal): Promise<{ voice: string; matches: boolean }> {
  if (process.platform !== "win32") throw new ToolError("There is no voice on this computer that can speak.");
  // The text comes in on stdin and the voice's name in the environment, so neither is read as a command.
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Speech",
    "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer",
    "$all = @($s.GetInstalledVoices() | Where-Object { $_.Enabled } | ForEach-Object { $_.VoiceInfo })",
    "$text = (New-Object IO.StreamReader([Console]::OpenStandardInput(), [Text.Encoding]::UTF8)).ReadToEnd()",
    "$pick = $null",
    "if ($env:SY_VOICE) { $pick = $all | Where-Object { $_.Name -like \"*$($env:SY_VOICE)*\" } | Select-Object -First 1; if (-not $pick) { [Console]::Out.Write('NOVOICE ' + (($all | ForEach-Object { $_.Name }) -join ', ')); exit 0 } }",
    "if (-not $pick) { $pick = $all | Where-Object { $_.Culture.TwoLetterISOLanguageName -eq $env:SY_LANG } | Select-Object -First 1 }",
    "if ($pick) { $s.SelectVoice($pick.Name) }",
    "[Console]::Out.Write('OK ' + $s.Voice.Culture.TwoLetterISOLanguageName + ' ' + $s.Voice.Name)",
    "[Console]::Out.Flush()",
    "$s.Speak($text)",
  ].join("\n");
  const child = Bun.spawn(["powershell", "-NoProfile", "-NonInteractive", "-Command", script], { stdin: new Blob([text]), stdout: "pipe", stderr: "pipe", windowsHide: true, env: { ...process.env, SY_VOICE: voice ?? "", SY_LANG: lang }, signal });
  guard(child.pid, "toolbox");
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  release(child.pid);
  if (out.startsWith("NOVOICE")) throw new ToolError(`Windows has no voice named "${voice}". It has: ${out.slice(8) || "none"}.`);
  const said = out.match(/^OK (\w+) (.+)$/);
  if (code !== 0 || !said) throw new ToolError(signal?.aborted ? "It was stopped before it was all said." : `Windows could not speak the text${err.trim() ? `: ${err.trim().split("\n")[0]}` : "."}`);
  return { voice: said[2]!, matches: said[1] === lang };
}

export class AgentVoice {
  /** Set by the daemon once Jarvis is made. */
  jarvis: Jarvis | undefined;
  /** How each way of speaking is done; tests put silent ones here. */
  engines = { windows: windowsSpeak, once: sayOnce, installProblem };
  waitMs = WAIT_MS;
  private turn: Promise<unknown> = Promise.resolve();
  private now: { key: string; ending: AbortController } | undefined;

  constructor(private readonly config: () => VoiceConfig | undefined) {}

  /** What the assistant is called: every answer an agent gets names her so, as the user knows her. */
  private get name(): string {
    return this.config()?.name ?? "Catalina";
  }

  /** Stops what is being said or asked: all of it, or only what one caller started. */
  stop(key?: string): void {
    if (this.now && (!key || this.now.key === key)) this.now.ending.abort();
  }

  /** One agent at a time: a second one waits its turn, and gives up when that takes too long. */
  private async inTurn<T>(caller: Caller, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const before = this.turn;
    let leave = () => {};
    this.turn = before.then(() => new Promise<void>((done) => (leave = done)));
    try {
      let late: ReturnType<typeof setTimeout> | undefined;
      const free = await Promise.race([before.then(() => true), new Promise<boolean>((done) => (late = setTimeout(() => done(false), this.waitMs)))]);
      clearTimeout(late);
      if (!free) throw new ToolError("Another agent is still speaking with the user. Try again in a moment, or use notify_user.");
      const ending = new AbortController();
      this.now = { key: caller.key, ending };
      try {
        return await work(ending.signal);
      } finally {
        this.now = undefined;
      }
    } finally {
      // Whoever gave up waiting must not hold up those behind it once its own turn comes round.
      void before.then(() => Promise.resolve()).then(() => leave());
    }
  }

  /**
   * Why an agent's text may not be said: it names the assistant. Said in her voice, it would sound
   * like her speaking, and her name (her wake word) could set her listening for a command.
   */
  private namesHer(text: string): string | undefined {
    const config = this.config();
    if (!config) return undefined;
    const said = ` ${wordsOf(text).join(" ")} `;
    const name = namesOf(config).find((one) => said.includes(` ${one} `));
    return name ? `The text names the assistant ("${this.name}"). Speak as yourself, without her name: it is said as yours ("Claude says: …").` : undefined;
  }

  /** Waits until Jarvis is done with the user. Returns the reason when it is still busy after a while. */
  private async jarvisFree(jarvis: Jarvis, signal: AbortSignal): Promise<string | undefined> {
    const until = Date.now() + this.waitMs;
    let busy = jarvis.busy();
    while (busy && !isNotRunning(busy) && Date.now() < until && !signal.aborted) {
      await Bun.sleep(200);
      busy = jarvis.busy();
    }
    return busy;
  }

  async speak(caller: Caller, args: { text: string; voice?: string; language?: Lang }): Promise<ToolResult> {
    const text = String(args.text ?? "").trim();
    if (!text) throw new ToolError("Write what to say.");
    if (text.length > MAX_CHARS) throw new ToolError(`That is ${text.length} characters; at most ${MAX_CHARS} can be spoken at once. Say the short version and leave the rest in writing.`);
    const lang = args.language ?? languageOf(text);
    const named = this.namesHer(text);
    if (named) throw new ToolError(named);
    const voice = args.voice?.trim();
    const config = this.config();
    // An agent may ask for her voice by her name.
    const own = !voice || /^(default|jarvis|catalina)$/i.test(voice) || (config !== undefined && namesOf(config).includes(wordsOf(voice).join(" ")));
    return this.inTurn(caller, async (signal) => {
      const missing = config ? this.engines.installProblem(config) : "Voice is not installed yet.";
      const jarvis = this.jarvis;
      const running = jarvis && !isNotRunning(jarvis.busy()) ? jarvis : undefined;
      if (config?.tts === "off" && (running || !missing)) throw new ToolError("The user set spoken replies to \"Do not speak, only show\" (Settings > " + this.name + "), so nothing was said. Use notify_user instead.");
      if (running) {
        const busy = await this.jarvisFree(running, signal);
        if (busy && !isNotRunning(busy)) throw new ToolError(`Nothing was said: ${busy}. Try again in a moment, or use notify_user.`);
      }
      // Whatever voice says it, it is said as the agent's.
      const said = announced(caller, text, lang);
      try {
        if (own && running) {
          const engine = await running.agentSpeak(said, lang, signal);
          if (!engine) throw new ToolError(`${this.name}'s voice could not speak the text. Use notify_user instead.`);
          return { text: `Said out loud in ${lang === "bg" ? "Bulgarian" : "English"} with ${this.name}'s voice.` };
        }
        if (own && !missing) {
          await this.engines.once(config!, said, lang, signal);
          return { text: `Said out loud in ${lang === "bg" ? "Bulgarian" : "English"} with ${this.name}'s voice (${this.name} herself is off).` };
        }
        const used = await this.engines.windows(said, lang, own || /^windows$/i.test(voice!) ? undefined : voice, signal);
        const why = own ? ` ${this.name}'s own voice is not used: ${missing} The user can install it in Settings > ${this.name}.` : "";
        const wrong = used.matches ? "" : ` Windows has no ${lang === "bg" ? "Bulgarian" : "English"} voice, so it may not have been understandable; notify_user is the safer way.`;
        return { text: `Said out loud with the Windows voice ${used.voice}.${why}${wrong}` };
      } catch (err) {
        if (err instanceof ToolError) throw err;
        throw new ToolError(`It was not (all) said: ${(err as Error).message}`);
      }
    });
  }

  async listen(caller: Caller, args: { prompt?: string; seconds?: number; language?: Lang }): Promise<ToolResult> {
    const prompt = String(args.prompt ?? "").trim();
    if (prompt.length > MAX_CHARS) throw new ToolError(`The question is too long to be spoken: ${prompt.length} characters, at most ${MAX_CHARS}.`);
    const seconds = Math.min(Math.max(args.seconds ?? 10, 2), 60);
    const other = "Ask in writing with ask_user instead.";
    const named = this.namesHer(prompt);
    if (named) throw new ToolError(named);
    const refuse = () => {
      const config = this.config();
      const missing = config ? this.engines.installProblem(config) : "Voice is not installed yet.";
      if (this.jarvis?.muted) return `${this.name} is muted: the user does not want the microphone used now. ${other}`;
      if (!this.jarvis || isNotRunning(this.jarvis.busy())) {
        return missing ? `Listening needs ${this.name}'s speech service. ${missing} The user can install it in Settings > ${this.name}. ${other}`
          : !config?.enabled ? `${this.name} is turned off, so the microphone is not used. The user can turn her on in Settings > ${this.name}. ${other}`
          : `${this.name}'s speech service is not ready (${this.jarvis?.error ?? "it is still starting"}). Try again in a moment, or: ${other}`;
      }
      return undefined;
    };
    const refused = refuse();
    if (refused) throw new ToolError(refused);
    return this.inTurn(caller, async (signal) => {
      const busy = await this.jarvisFree(this.jarvis!, signal);
      const now = refuse(); // muted or turned off while waiting
      if (now) throw new ToolError(now);
      if (busy) throw new ToolError(`The user was not asked: ${busy}. Try again in a moment, or: ${other}`);
      let answer: { text: string; lang: Lang; reason: string };
      try {
        const lang = args.language ?? languageOf(prompt);
        answer = await this.jarvis!.agentAsk(prompt ? announced(caller, prompt, lang, true) : prompt, lang, seconds, args.language, signal);
      } catch (err) {
        throw new ToolError(`The answer could not be heard: ${(err as Error).message} ${other}`);
      }
      if (answer.text) return { text: `The user said (${answer.lang === "bg" ? "Bulgarian" : "English"}, written down by speech recognition, so names may be off): ${answer.text}` };
      if (answer.reason === "muted") return { text: `The user muted ${this.name} instead of answering. Do not ask out loud again; ${other.toLowerCase()}`, isError: true };
      if (answer.reason === "stopped") return { text: `The user stopped the question before it was all said. Do not ask out loud again now; ${other.toLowerCase()}`, isError: true };
      if (answer.reason === "interrupted") return { text: `The user spoke to ${this.name} instead of answering. ${other}`, isError: true };
      if (answer.reason === "error") return { text: `What the user said could not be understood. ${other}`, isError: true };
      return { text: `The user said nothing within ${seconds} seconds. They may be away from the computer. ${other}` };
    });
  }

  view(): { available: boolean; jarvis: string; speaking: boolean; problem: string | null } {
    const config = this.config();
    const problem = config ? this.engines.installProblem(config) : "Voice is not installed yet.";
    return { available: !problem, jarvis: this.jarvis ? (this.jarvis.muted ? "muted" : this.jarvis.state) : "off", speaking: this.now !== undefined, problem };
  }
}

/** The one voice agents share, made on first use. */
export const agentVoice = (box: Toolbox): AgentVoice => box.service("extras-voice", () => new AgentVoice(() => box.hub.getConfig().voice));
