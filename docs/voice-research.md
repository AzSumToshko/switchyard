# Voice assistant research (Jarvis)

Research date: 2026-12-22. Target machine: Windows 11, RTX 2060 6 GB (Turing, compute 7.5, fp16 yes, bf16 no), CUDA 12.8, cuDNN 9.8, Python 3.12 with uv. The assistant must understand Bulgarian, English, and Bulgarian sentences with English tech words in them.

Numbers in brackets like [S3] point to the Sources list at the end. Anything marked "not verified" or "estimate" was not found in a primary source.

## Summary and recommendation

- Wispr Flow is not a model. It is a paid cloud dictation app: free tier with a weekly word limit, Pro at $15 per month or $12 per month billed yearly [S40]. Its own security page says there is no offline or on-prem option [S41]. We cannot run it locally.
- No public benchmark measures Bulgarian with English words mixed in. All Bulgarian numbers below are for clean, single-language Bulgarian. The final choice has to come from our own recordings.
- On Bulgarian, the evidence does not favour large-v3-turbo. Under one set of measurements (the NVIDIA paper, FLEURS) [S2]:
  - Canary-1B-v2: 9.25% WER
  - Parakeet-TDT-0.6B-v3: 12.64%
  - Whisper large-v3: 12.86%

  No Bulgarian figure is published for turbo. OpenAI says turbo performs about like large-v2 [S6], and large-v2 scored 14.6% on FLEURS Bulgarian in the Whisper paper [S5].
- Parakeet-TDT-0.6B-v3 matches Whisper large-v3 on Bulgarian and does better on English across the Open ASR Leaderboard (6.32% vs 7.44% average WER) [S7]. It is about 23 times faster [S7], picks the language by itself, and is CC-BY-4.0. It runs on Windows through `onnx-asr`, which needs ONNX Runtime but not PyTorch [S9].

## Decision

What Switchyard ships, after measuring the candidates on this machine (see "Measured on this machine" below):

- Speech to text: Whisper large-v3-turbo through faster-whisper, int8_float16 on the GPU, with the language chosen between Bulgarian and English only. It was the fastest model that got the test commands right (about 0.36 s per command, under 1 GB of video memory) and it installs from plain pip wheels. Parakeet v3 transcribed Bulgarian at least as well, but its int8 ONNX build gave nonsense here and the full-precision one took 0.7 to 2.3 s on the CPU; on the GPU it would need onnxruntime-gpu, which cannot sit beside the onnxruntime faster-whisper uses. large-v3 is offered in Settings for whoever wants the extra accuracy at three times the latency.
- On a computer without a usable NVIDIA card the same model runs on the CPU in int8; Settings suggests small or medium there, because a large model on the CPU takes seconds per command.
- Wake word: transcript-based, as recommended below. Each speech segment Silero finds (up to 8 s) is transcribed whole; a longer one is checked on its first 2.5 s and last 2 s first.
- VAD: Silero v6, the copy faster-whisper ships, run one 32 ms window at a time.
- Spoken replies: Piper (`bg_BG-dimitar-medium`, `en_GB-alan-medium`) by default, offline. Edge TTS is an opt-in "online voice" in Settings, and the Windows voice is the last fallback.
- The brain: Claude Code headless (`claude -p --model haiku --effort low`, no tools, no settings, JSON schema output).

The research agent's recommendation, before the measurements:

1. STT, main candidate: Parakeet-TDT-0.6B-v3 through `onnx-asr`, on the GPU with the CUDA provider, or on the CPU, which is fast enough. Main risk: you cannot force the language. A short Bulgarian command could come out as Russian, Ukrainian or Macedonian text, since all of them are among its 25 languages. This needs testing.
2. STT, comparison and fallback: faster-whisper with `language` restricted to bg or en. Use large-v3 (int8_float16, about 3 GB) when accuracy matters. Use large-v3-turbo (int8_float16) when speed matters. Whisper can be forced to Bulgarian. The cost is that a forced language tends to write English words in Cyrillic.
3. STT, accuracy option: Canary-1B-v2 through `onnx-asr`. It has the best Bulgarian WER of the free models (9.25%) and is CC-BY-4.0. It needs the source language to be given, so it needs a language-ID step first. It is about 4 times slower than Parakeet [S7].
4. Wake word: transcript-based. Silero VAD cuts speech segments, the STT model transcribes each one, and a match on "Jarvis" or "Джарвис" (fuzzy match, near the start of the segment) triggers the assistant. Parakeet is cheap enough to transcribe every segment. openWakeWord `hey_jarvis` is the cheaper option, but it has two problems. Its pretrained models are CC BY-NC-SA 4.0 (non-commercial), and no false-accept rate has been measured for that model [S12][S13].
5. VAD: Silero VAD v6 (MIT, ONNX, under 1 ms per chunk on one CPU thread) [S17][S18].
6. TTS:
   - Online: Edge TTS `bg-BG-KalinaNeural` or `bg-BG-BorislavNeural` for Bulgarian, through the unofficial `edge-tts` package.
   - Offline: Piper `bg_BG-dimitar-medium` for Bulgarian and a Piper `en_US` voice for English.
   - Second offline Bulgarian option: the Windows "Ivan" voice from the Bulgarian language pack.

   Edge TTS sounds best but needs the internet and can break when Microsoft changes the service.

Licence note: if this app is sold, avoid anything non-commercial. That rules out the openWakeWord pretrained models, MMS-TTS, Coqui XTTS-v2 and the F5-TTS base weights. Edge TTS uses a Microsoft service without an official licence for this use.

## Speech-to-text comparison

WER means word error rate; lower is better. Results from different papers use different text normalisation, so compare numbers within one source only. The main shared source is the NVIDIA paper's Table 11 [S2], which measured Whisper large-v3, Parakeet v3 and Canary v2 the same way.

| Model | BG WER | EN WER | Size / VRAM | Speed | Windows | License | Language ID |
|---|---|---|---|---|---|---|---|
| Whisper large-v3 (faster-whisper / CTranslate2) | FLEURS 12.86 [S2]; CV+FLEURS 15.83 [S11] | FLEURS 4.25 [S2]; Open ASR avg 7.44 [S7] | 1.55B params [S11]. About 4.5 GB fp16 and 2.9 GB int8 (large-v2 figures, same size) [S4] | RTFx 146 on A100 [S7] | Yes. ctranslate2 4.9.4 has a cp312 win_amd64 wheel [S19]. CUDA DLLs come from Purfview's archive [S4] | MIT | Auto, or forced (`language="bg"`) |
| Whisper large-v3-turbo (faster-whisper) | Not published. About large-v2 per OpenAI [S6]: FLEURS 14.6, CV9 19.9 [S5] | Open ASR avg 7.83 [S7] | 809M params [S20]. About 2.5 GB fp16, 1.5 GB int8 as reported (not verified) [S21] | RTFx 200 on A100 [S7] | Same as above | MIT | Auto or forced |
| Whisper large-v3-turbo (whisper.cpp) | Same model as above | Same | Similar to faster-whisper (large-v2: 4.1 GB fp16) [S4] | Similar to faster-whisper in the README benchmark [S4] | Yes. Release v1.9.6 [S22]; exact Windows CUDA build not verified | MIT | Auto or forced |
| Parakeet-TDT-0.6B-v3 (NVIDIA) | FLEURS 12.64 [S1][S2] | FLEURS 4.85, CoVoST 6.80 [S1]; Open ASR avg 6.32 [S7] | 0.6B params; at least 2 GB RAM to load [S1] | RTFx 3330 on A100 [S7]. onnx-asr: 36 on a Ryzen 9800X3D CPU, 57 on a T4 (Turing) [S9] | Yes, through `onnx-asr` 0.13.0 (no PyTorch) [S9] or `sherpa-onnx` 2.0.4 (cp312 win_amd64 wheel) [S10] | CC-BY-4.0 [S1] | Automatic, cannot be forced [S1][S23] |
| Canary-1B-v2 (NVIDIA) | FLEURS 9.25 [S2][S3] | FLEURS 4.50, CoVoST 6.85 [S2]; Open ASR avg 7.15 [S7] | 978M params [S3] | RTFx 749 on A100 [S7]. onnx-asr: 8 on CPU, 21 on T4 [S9] | Yes, through `onnx-asr` (`istupakov/canary-1b-v2-onnx`) [S9] | CC-BY-4.0 [S3] | Needs `source_lang`; no auto-detect documented [S3] |
| seamless-m4t-v2-large (Meta) | FLEURS 10.67 [S2] | FLEURS 6.15 [S2] | 2.3B (not verified) | Not checked | Not checked | CC-BY-NC 4.0 (not verified) | Needs target language |
| Omnilingual ASR (Meta, Nov 2025, v2 Dec 2025) | 7B LLM: CER 2.3 [S25]. CV+FLEURS WER: 7B 15.05, 1B 22.05 [S11] | 7B CER 3.0 [S25] | LLM 1B about 6 GB, 7B about 17 GB (BF16, A100) [S24] | Not checked | Unclear. Built on fairseq2; Windows "may need additional setup" [S24] | Apache 2.0 [S24] | Optional language conditioning [S24] |
| BuzzASR/bulgarian (2026 fine-tune of large-v3) | CV+FLEURS WER 4.39, FLEURS WER 13.33 [S11][S26] | Not reported; Bulgarian only | Same as large-v3 | Same as large-v3 | Should convert to CTranslate2, since it uses Whisper's tokenizer [S26] (not tested) | MIT [S26] | Bulgarian only |

Models checked and ruled out, because they do not support Bulgarian or cannot run locally:

- Qwen3-ASR 1.7B / 0.6B (Jan 2026, Apache 2.0). It covers 30 languages, without Bulgarian [S27]. It scored 71.49% WER on Bulgarian in the BuzzASR tests [S11].
- Voxtral (Mistral):
  - The open models do not cover Bulgarian. Voxtral Mini 3B (July 2025) is 7.05% Open ASR EN average [S2]. Voxtral Transcribe 2 / Realtime (Feb 2026, Apache 2.0) supports 13 languages without Bulgarian [S28].
  - Voxtral 3 and 3.1 (Oct and Dec 2026) list Bulgarian among 54 languages [S29]. Several sources say these are API-only with no published weights [S30]. Not verified on Hugging Face.
- Canary-Qwen-2.5B: English only [S31].
- IBM Granite Speech 4.0 / 4.1 (2026): ASR in en, fr, de, es, pt and ja, without Bulgarian [S32].
- Kyutai STT: English and French only [S33].
- Phi-4-multimodal-instruct: audio in 8 languages, without Bulgarian [S34].

### Latency for a 3 second command on the RTX 2060

No published benchmark uses an RTX 2060. The figures below are estimates, not measurements.

- Parakeet v3 (onnx-asr): RTFx 57 on a T4 [S9]. The T4 is also Turing (compute 7.5), so this is the closest data. 3 s / 57 is about 0.05 s, plus fixed overhead. On a fast desktop CPU, RTFx 36 gives about 0.1 s. Estimate: under 0.2 s on either.
- Canary-1B-v2 (onnx-asr): RTFx 21 on T4, 8 on CPU [S9]. Estimate: about 0.15 s on GPU, about 0.4 s on CPU.
- Whisper large-v3-turbo (faster-whisper): Whisper always encodes a full 30 s window, even for a 3 s clip, so short commands do not get proportionally faster. Estimate: about 0.3 to 0.8 s on the 2060. Not verified.
- Whisper large-v3: its 32-layer decoder is slower than turbo's 4 layers [S6]. Estimate: about 0.6 to 1.5 s. Not verified.

### Precision on Turing (CTranslate2)

- float16 and int8 run natively on compute 7.0 and newer, so int8_float16 works on the 2060.
- bfloat16 and int8_bfloat16 need compute 8.0. Below that, CTranslate2 falls back to other types [S35].
- int8 is not always faster than fp16 on the GPU. One report shows turbo slower in int8 on an RTX 4090 [S21]. Measure both.

### Language ID and code-switching

- Whisper:
  - Without a language set, Whisper detects one language per 30 s window.
  - On code-switched audio, it has been seen translating into English instead of transcribing [S36].
  - With a language forced, English words are often written phonetically in the forced script. The reported Russian example is "try-except" written as "трой эксепт" [S37]. Expect the same for Bulgarian ("деплой" for "deploy").
  - An `initial_prompt` or hotwords containing the English terms may help; this was not verified for Bulgarian.
  - Restricting detection to {bg, en} means running detection and picking the higher of the two probabilities. faster-whisper has no built-in option for that.
- Parakeet v3: the language is detected automatically, with no way to force it [S1]. A NeMo GitHub discussion asks for a way to force it and has no working answer [S23]. Its behaviour on mixed BG/EN speech is not documented.
- Canary-1B-v2: the source language is given explicitly [S3]. Its behaviour on English words inside a Bulgarian utterance is not documented.
- Bulgarian-accented English: one EDACC results table shows about 14.3 WER for turbo and 11.0 for large-v3 for one Bulgarian male speaker [S38]. The table headers were truncated, so this is not verified.

## Wake word

### openWakeWord `hey_jarvis`

- Package: `openwakeword` 0.6.0 (Feb 2024), with no release since [S14].
- Windows: only `onnxruntime` is installed and used, because tflite has no modern Windows build [S12][S14]. The Speex noise suppression option is Linux only [S12].
- Plain "Jarvis": the model page says single words such as "jarvis" "may also work, but likely with higher false-reject rates" [S13].
- False-accept rate: none published for this model. The page says "there is not a test set available to evaluate this model" [S13]. The project's general target for its models is under 0.5 false accepts per hour and under 5% false rejects, with threshold tuning [S12].
- Training data: about 200,000 synthetic clips, with English TTS voices only [S13]. A Bulgarian accent is not covered.
- CPU: one Raspberry Pi 3 core runs 15 to 20 models in real time [S12], so it is negligible on a desktop. Audio goes in 80 ms frames [S12].
- License: code Apache 2.0; pretrained models CC BY-NC-SA 4.0 [S12]. A custom model can be trained in Colab [S12].

### Transcript-based detection

Run Silero VAD all the time, send each speech segment to the STT model, and trigger when the text contains "Jarvis", "Джарвис" or close variants.

- Pros:
  - It works with any accent and phrase, and catches both scripts.
  - It needs no extra model and no non-commercial licence.
  - The command can be in the same breath ("Джарвис, пусни deploy"), so there is no second round trip.
- Cons:
  - The STT model runs on every segment of speech in the room, including TV and calls. With Parakeet this is cheap: about 0.05 s of GPU, or about 0.1 s of CPU, per 3 s segment (estimates from [S9]). With Whisper large-v3 it is about 10 to 20 times more GPU time.
  - Detection waits for the end of the segment (VAD silence timeout), so it reacts later than a streaming wake word.
  - False triggers happen when someone says "Jarvis" in conversation. Mitigations: require the word in the first 1 or 2 words of the segment, and do not react while the app's own TTS is playing.
- Possible hybrid: openWakeWord as a cheap first gate and transcript confirmation as the second. This still carries the non-commercial model licence.

### Porcupine (Picovoice)

- Runs on Windows. The repo is Apache 2.0, latest v4.0.0 (Dec 2025), and an AccessKey from the Picovoice Console is required [S15].
- A Home Assistant forum post quotes Picovoice saying the free tier ended on 30 June 2026, that free AccessKeys are disabled, that "the SDK does not run without a valid key" and that "there is no non-commercial tier planned" [S16]. The pricing page still shows a $0 plan [S39]. Not verified.
- Avoid it: it depends on a vendor key that can be switched off.
- Whether "jarvis" is a built-in keyword was not verified.

## VAD

- Silero VAD:
  - Latest `silero-vad` 6.3 (Nov 2026) on PyPI, MIT license [S17][S18].
  - Under 1 ms per 30+ ms chunk on one CPU thread. The model is about 2 MB. It supports 8 kHz and 16 kHz [S17].
  - The pip package requires torch. The `onnx-cpu` extra adds onnxruntime [S18].
  - To avoid torch, load the ONNX file directly with onnxruntime. `onnx-asr` and faster-whisper already ship Silero VAD [S4][S9].
- Quality on Silero's multi-domain validation set [S42]:

| VAD | ROC-AUC | Accuracy | ESC-50 accuracy (non-speech only) |
|---|---|---|---|
| Silero v6 | 0.97 | 0.92 | 0.87 |
| WebRTC | 0.73 | 0.74 | 0 |

- webrtcvad:
  - `webrtcvad-wheels` 2.0.14.post1 (Oct 2026) has a Python 3.12 Windows wheel and is MIT [S43].
  - Works on 10, 20 or 30 ms frames, with aggressiveness 0 to 3 [S43].
  - It is effectively free in CPU, but it fires on any non-speech noise (0 on ESC-50 above).
- Use Silero.

## TTS

| Option | Bulgarian | English | Offline | License | Notes |
|---|---|---|---|---|---|
| Edge TTS (`edge-tts` 7.4.2, Nov 2026) | Yes: `bg-BG-KalinaNeural` (female), `bg-BG-BorislavNeural` (male) [S44] | Yes, many | No | Package LGPL-3.0 / MIT [S45]; uses Microsoft's Edge read-aloud service without an official licence | Best quality. No custom SSML; rate, volume and pitch only [S45]. Can break when Microsoft changes the service. |
| Piper (`piper-tts` 1.9.2, Dec 2026, OHF-Voice/piper1-gpl) | Yes: `bg_BG-dimitar-medium`, one male voice [S46][S47][S48] | Yes | Yes | Software GPL-3.0-or-later [S49]; the voice repo is tagged MIT [S48], but the dimitar model card was not checked | Windows wheel (cp39-abi3 win_amd64) [S49]. Fast on CPU. Run it as a separate process if GPL matters. |
| Windows voice "Ivan" | Yes, male, standard (not "natural") voice [S50] | Zira is already installed | Yes | Part of Windows | Install the Bulgarian language pack with text-to-speech ticked [S51]. It is a OneCore voice: reachable through WinRT `Windows.Media.SpeechSynthesis`; classic SAPI5 only sees it after a registry copy (unofficial) [S51]. Not tested on Windows 11. |
| BgTTS-38M-V2 (2026) | Yes, Bulgarian and English in one model [S52] | Yes | Yes | Apache 2.0 [S52] | 38M params. RTF 0.3 on an i3-9100F CPU under Windows 10 [S52]. PyTorch checkpoints, no ONNX, no quality metrics. Worth a listen. |
| omnivoice-bg (2026 fine-tune of k2-fsa OmniVoice) | Yes [S53] | Base model only | Yes | Apache 2.0 [S53] | About 0.6B params, 2.45 GB. Author notes some stress errors [S53]. |
| MMS-TTS `facebook/mms-tts-bul` | Yes | No (separate model) | Yes | CC-BY-NC 4.0 [S54] | 36M params, VITS, via transformers [S54]. Non-commercial. |
| Kokoro-82M | No. Covers 9 languages and variants: en-US, en-GB, ja, zh, es, fr, hi, it, pt-BR [S55] | Yes, good | Yes | Apache 2.0 | A good offline English voice. |
| Coqui XTTS-v2 | No. 17 languages, no Bulgarian [S56] | Yes | Yes | CPML, non-commercial [S56] | Skip. |
| Chatterbox Multilingual (Resemble, 2025) | No. 23 languages, no Bulgarian [S57] | Yes | Yes | MIT [S57] | Skip for Bulgarian. |
| F5-TTS | No official Bulgarian; no Bulgarian fine-tune found [S58] | Yes | Yes | Base weights CC-BY-NC (not verified) | Skip. |

TTS recommendation:

- Bulgarian, online: Edge TTS `bg-BG-KalinaNeural` (or Borislav).
- Bulgarian, offline: Piper `bg_BG-dimitar-medium` as the default fallback. Try the Windows "Ivan" voice as a second, zero-install option if the language pack is present. BgTTS-38M-V2 is worth a listening test.
- English, offline: a Piper `en_US` voice. Kokoro sounds better.
- Pick the voice per reply from the reply text, using a Cyrillic vs Latin character ratio.
- Not checked: how each Bulgarian voice reads English words embedded in a Bulgarian sentence. Piper relies on espeak-ng phonemes for the bg voice, so English words will probably sound wrong.

## Measured on this machine

Intel i7-10750H (6 cores), RTX 2060 6 GB, driver 572.61, CUDA 12.8, cuDNN 9.8. Other agents were building and testing on the same machine throughout, with the CPU often at 100%, so CPU timings are pessimistic. faster-whisper 1.2.1, CTranslate2 4.9.4, onnxruntime 1.32, piper-tts 1.9.2, edge-tts 7.4.2.

Test clips: ten short commands synthesized with Edge TTS (Bulgarian voices Kalina and Borislav, English voices Guy, Ryan and Aria), converted to 16 kHz mono, run through the service's `--test-file` mode, which feeds them to the same VAD, wake word and transcription code the microphone uses. Real voices in a real room will do worse than synthetic ones.

### Speech to text

Whisper large-v3-turbo, int8_float16 on the GPU, greedy decoding:

| Clip | Heard | Time |
|---|---|---|
| "Джарвис, какво работи в момента?" | Джарвис, какво работи в момента? | 352 ms |
| "Джарвис, спри задачата за експорта на фактурите." | Джарвис с призадачата за експорта на факторите. | 329 ms |
| "Джарвис, пусни на Claude задача да оправи flaky теста за количката в storefront." | Джарвис, пусни на Клод задача да оправи флейки теста за количката в Storefront. | 374 ms |
| "Джарвис, приспи компютъра." | Джервис приспи компютъра | 381 ms |
| "Jarvis, what is running right now?" | Jarvis, what is running right now? | 317 ms |
| "Jarvis, put the computer to sleep." | Jarvis, put the computer to sleep. | 343 ms |
| "Jarvis, ask Codex to add a dark mode toggle to the settings page." | (exact) | 419 ms |
| "Jarvis." | Jarvis. | 285 ms |
| "Утре ще ходя на пазар за зеленчуци." (no wake word) | (exact) | 382 ms |
| "I think we should deploy this tomorrow morning." (no wake word) | (exact) | 459 ms |

- Mean 364 ms per command, 2.7 to 5.3 s of speech each. Beam size 5 gave the same text and took longer, so the service decodes greedily.
- The first version used faster-whisper's own `transcribe()` after a separate language check: 650 to 960 ms. Encoding once and using that encoding for both the language choice and the decoding (through CTranslate2 directly) halved it.
- float16 instead of int8_float16: mean 466 ms.
- Video memory: about 970 MiB for the running service (1421 MiB in use on the card against 454 MiB before it started).
- Loading the model and warming it up: 9 to 17 s, once, when the service starts.
- Language choice between bg and en was right on every clip. English words inside Bulgarian came out in Cyrillic ("Клод", "флейки"), which the brain reads correctly.
- A hint (Whisper's initial prompt) with "Jarvis, Claude" in it made Whisper return nothing for "Jarvis." alone, so the service uses none.
- Whisper large-v3, same settings: mean 1094 ms, 28 s to load, about 2 GB more memory. Same words on most clips; it wrote one Bulgarian command in Latin letters ("Jarvis Prispi Computer").
- Whisper large-v3-turbo on the CPU (int8, machine busy): about 43 s per clip. Not usable here while other work runs; small or medium is the CPU choice.
- Parakeet-TDT-0.6B-v3 through onnx-asr 0.13 on the CPU: the int8 build produced nonsense on every clip ("Stove mim's to"); full precision gave good text in 0.7 to 2.3 s, including "фактурите", which Whisper misheard.

### Wake word

- All eight commands with the name were picked up (one heard as "Джервис", matched by the fuzzy comparison); neither clip without it triggered anything. "Jarvis." on its own opened the command window and the next clip was taken as the command.
- Listening, with the microphone open and Silero running on every 32 ms: 2.4% of one CPU core (0.2% of the machine) over 30 s of a quiet room.

### The brain

`claude -p --model haiku --effort low --tools "" --setting-sources ""` with the JSON schema, on the busy machine: 3.6 to 6.0 s per command, of which 1.2 to 3.3 s is the API and the rest is Claude Code starting. Leaving out the user's settings saved about half a second. Decisions on the test commands (state: two running tasks, one waiting for approval, one outside agent):

- "какво работи в момента?" and "what is running right now?": answered from the state, no action.
- "спри задачата за експорта на факторите": there were two export tasks, so it asked which one.
- "пусни на Клод задача да оправи флейки теста за количката в Storefront": delegate, project storefront, agent claude, with a full instruction written in English.
- "приспи компютъра" and "put the computer to sleep": sleep, with a question to confirm.
- "ask Codex to add a dark mode toggle to the settings page": asked which project, since two were known.

### Spoken replies

- Piper: 0.3 to 0.6 s to synthesize about 4 s of speech. Importing and loading a voice takes about 6 s on this machine, so the service loads both voices when it starts.
- Piper's Bulgarian replies transcribed back word for word, apart from the English names inside them ("Switchyard" became "свечият", "Codex" "кълдекс"), as predicted.
- Edge TTS (bg-BG-BorislavNeural) worked; it needs the internet.

### End to end

From the end of the sentence: 0.7 s of silence before the VAD closes the utterance, 0.3 to 0.5 s of transcription, 3.5 to 6 s for the brain, 0.3 to 0.6 s of synthesis. About 5 to 8 s until Jarvis starts to answer, most of it Claude Code.

### Installed

`~/.switchyard/voice`: `venv` 336 MB, `models/large-v3-turbo` 1.6 GB, `models/piper` 121 MB (two voices), `app` (the service's files, written by the daemon). The first install took about a minute here; installing again with everything present takes about 20 s.

## Sources

- [S1] NVIDIA Parakeet-TDT-0.6B-v3 model card: https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3
- [S2] Canary-1B-v2 & Parakeet-TDT-0.6B-v3 technical report, Tables 5, 11, 13: https://arxiv.org/html/2509.14128v2
- [S3] NVIDIA Canary-1B-v2 model card: https://huggingface.co/nvidia/canary-1b-v2
- [S4] faster-whisper README (benchmarks, CUDA 12 / cuDNN 9, Windows libraries, VAD filter): https://github.com/SYSTRAN/faster-whisper
- [S5] Whisper paper, Appendix D.2.2 (Common Voice 9) and D.2.4 (FLEURS, Table 13): https://arxiv.org/pdf/2212.04356
- [S6] OpenAI, large-v3-turbo announcement: https://github.com/openai/whisper/discussions/2363
- [S7] Open ASR Leaderboard paper, Tables 3 and 4: https://arxiv.org/html/2510.06961v4
- [S8] Open ASR Leaderboard blog (multilingual track): https://huggingface.co/blog/open-asr-leaderboard
- [S9] onnx-asr 0.13.0 on PyPI (RTFx table, Windows, no PyTorch): https://pypi.org/project/onnx-asr/ and https://github.com/istupakov/onnx-asr
- [S10] sherpa-onnx 2.0.4 on PyPI: https://pypi.org/project/sherpa-onnx/ ; Parakeet v3 int8 model: https://csukuangfj.github.io/sherpa/onnx/pretrained_models/offline-transducer/nemo-transducer-models.html
- [S11] BuzzASR paper, Tables 7 and 8 (CV + FLEURS Bulgarian, baselines): https://arxiv.org/html/2609.09554v2
- [S12] openWakeWord README: https://github.com/dscripka/openWakeWord
- [S13] openWakeWord hey_jarvis model page: https://github.com/dscripka/openWakeWord/blob/main/docs/models/hey_jarvis.md
- [S14] openwakeword on PyPI: https://pypi.org/project/openwakeword/
- [S15] Porcupine repo: https://github.com/Picovoice/porcupine
- [S16] Home Assistant forum, Picovoice free tier end: https://community.home-assistant.io/t/fyi-picovoice-confirmed-free-tier-accesskeys-will-stop-working-after-june-30-2026/1012744
- [S17] Silero VAD repo: https://github.com/snakers4/silero-vad
- [S18] silero-vad on PyPI: https://pypi.org/project/silero-vad/
- [S19] ctranslate2 on PyPI (4.9.4, cp312 win_amd64): https://pypi.org/project/ctranslate2/ ; faster-whisper 1.2.1: https://pypi.org/project/faster-whisper/
- [S20] openai/whisper-large-v3-turbo model card: https://huggingface.co/openai/whisper-large-v3-turbo
- [S21] faster-whisper turbo VRAM and speed reports (secondary): https://github.com/SYSTRAN/faster-whisper/issues/1030 and https://huggingface.co/deepdml/faster-whisper-large-v3-turbo-ct2/discussions/3
- [S22] whisper.cpp releases: https://github.com/ggml-org/whisper.cpp/releases
- [S23] NeMo discussion, forcing Parakeet v3 output language: https://github.com/NVIDIA-NeMo/Speech/discussions/14620
- [S24] Omnilingual ASR repo: https://github.com/facebookresearch/omnilingual-asr
- [S25] Omnilingual ASR 7B per-language CER: https://github.com/facebookresearch/omnilingual-asr/blob/main/per_language_results_table_7B_llm_asr.csv
- [S26] BuzzASR/bulgarian model card: https://huggingface.co/BuzzASR/bulgarian
- [S27] Qwen3-ASR repo: https://github.com/QwenLM/Qwen3-ASR
- [S28] Voxtral Transcribe 2 announcement: https://mistral.ai/news/voxtral-transcribe-2
- [S29] Mistral audio languages page: https://docs.mistral.ai/studio/audio/specs-and-limits/languages
- [S30] Voxtral 3 weights not published (secondary): https://wtfisai.blog/voxtral-3-price/ and https://hol.org/blog/mistral-voxtral-3-1
- [S31] Canary-Qwen-2.5B model card: https://huggingface.co/nvidia/canary-qwen-2.5b
- [S32] Granite 4.0 1B Speech blog: https://huggingface.co/blog/ibm-granite/granite-4-speech ; Granite Speech 4.1: https://replicate.com/ibm-granite/granite-speech-4.1-2b/readme
- [S33] Kyutai STT: https://huggingface.co/kyutai/stt-1b-en_fr
- [S34] Phi-4-multimodal-instruct model card: https://huggingface.co/microsoft/Phi-4-multimodal-instruct
- [S35] CTranslate2 quantization docs: https://opennmt.net/CTranslate2/quantization.html
- [S36] ServiceNow code-switching benchmark: https://huggingface.co/blog/ServiceNow-AI/code-switching
- [S37] Whisper on Russian tech speech (secondary): https://www.producthunt.com/p/jobpath/why-whisper-breaks-on-russian-tech-interviews-and-what-we-did-about-it
- [S38] EDACC results table (secondary): https://huggingface.co/datasets/Steveeeeeeen/edacc_results
- [S39] Picovoice pricing: https://picovoice.ai/pricing
- [S40] Wispr Flow pricing: https://wisprflow.ai/pricing
- [S41] Wispr Flow security page: https://wisprflow.ai/security
- [S42] Silero VAD quality metrics: https://github.com/snakers4/silero-vad/wiki/Quality-Metrics
- [S43] webrtcvad-wheels on PyPI: https://pypi.org/project/webrtcvad-wheels/
- [S44] Azure Speech language support (bg-BG voices): https://learn.microsoft.com/en-us/azure/ai-services/speech-service/language-support
- [S45] edge-tts on PyPI: https://pypi.org/project/edge-tts/
- [S46] Piper voices list (piper1-gpl): https://github.com/OHF-Voice/piper1-gpl/blob/main/docs/VOICES.md
- [S47] rhasspy/piper-voices, bg_BG: https://huggingface.co/rhasspy/piper-voices/tree/main/bg/bg_BG
- [S48] rhasspy/piper-voices, dimitar: https://huggingface.co/rhasspy/piper-voices/tree/main/bg/bg_BG/dimitar
- [S49] piper-tts on PyPI: https://pypi.org/project/piper-tts/
- [S50] Narrator supported languages and voices: https://support.microsoft.com/en-us/Accessibility/windows/narrator/appendix-a-supported-languages-and-voices
- [S51] Extra TTS voices on Windows (secondary): https://www.thewindowsclub.com/unlock-extra-text-to-speech-voices-in-windows
- [S52] BgTTS-38M-V2: https://huggingface.co/didodo11/BgTTS-38M-V2
- [S53] omnivoice-bg: https://huggingface.co/preslaff/omnivoice-bg
- [S54] facebook/mms-tts-bul: https://huggingface.co/facebook/mms-tts-bul
- [S55] Kokoro voices: https://huggingface.co/hexgrad/Kokoro-82M/blob/main/VOICES.md
- [S56] Coqui XTTS-v2: https://huggingface.co/coqui/XTTS-v2
- [S57] Chatterbox: https://huggingface.co/ResembleAI/chatterbox
- [S58] Search for F5-TTS Bulgarian fine-tunes found none (Russian, Greek, Indonesian exist): https://huggingface.co/hotstone228/F5-TTS-Russian
