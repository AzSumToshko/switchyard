"""The speech service of Switchyard's voice assistant (Catalina unless renamed; the code calls her Jarvis).

Listens to the microphone, finds speech with Silero VAD, looks for the wake word in what was
said, turns the command that follows into text with Whisper (on the GPU when there is one) or with
GovorBG, and speaks replies. It talks to the daemon with one JSON object per line:

  stdout (events)  ready, listening, wake, partial, final {text, lang, owner?}, speaking,
                   loudness {levels, step_ms} (one for each sentence, as its sound begins),
                   interrupted {by, text}, spoken {engine, id?, stopped?, instead? {voice, why}: another voice than
                   the chosen one had to speak}, muted, unmuted, progress, mics,
                   sample {id, error}, answer {id, text, lang, reason, owner?}, enrol {step, ok, reason, done}, error, log
  stdin (commands) mute, unmute, speak {text, lang, listen?, id?, confirm?}, ptt_start, ptt_stop,
                   listen {seconds}, ask {id, text, lang, seconds, language?}, cancel_ask {id},
                   stop_speaking, names {names}, enrol, cancel_enrol,
                   voice {tts, tts_bg, tts_en, voice_bg, voice_en, piper_bg, piper_en, rate, pitch, volume}
                   (how she speaks from the next reply on; no model is loaded again for it),
                   sample {id, voice, lang, text, out, rate, volume} (a voice of packs.json, written to a file),
                   shutdown

Audio never touches the disk: it is held in memory for one utterance at a time and dropped
once it has been transcribed. When stdin closes (the daemon went away) the service ends, so
it can never keep the microphone open on its own.

Other modes, for installing and testing:
  --download        fetch the configured model and voices, with progress events, then exit
  --download-model NAME  fetch one speech model only, then exit
  --download-voice NAME  fetch one voice only (Piper's, or one of packs.json), then exit
  --list-mics       print the input devices, then exit
  --download-speaker  fetch the model of the owner's voice check only, then exit
  --check-gpu       say whether the GPU can be used, then exit
  --say TEXT        speak TEXT (or write it to --out FILE), then exit
  --test-file F...  run WAV files through the same pipeline instead of the microphone
"""

from __future__ import annotations

import argparse
import collections
import difflib
import glob
import io
import json
import os
import queue
import math
import re
import shutil
import subprocess
import sys
import threading
import time

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

import engines  # noqa: E402 - beside this file, wherever it was started from
import packs  # noqa: E402

SAMPLE_RATE = 16_000
CHUNK = 512  # 32 ms, the window Silero VAD expects at 16 kHz
CHUNK_MS = CHUNK * 1000 // SAMPLE_RATE

# Whisper models by the name the settings use, where they come from, and which version of them.
MODELS = {
    "large-v3-turbo": ("dropbox-dash/faster-whisper-large-v3-turbo", "0a363e9161cbc7ed1431c9597a8ceaf0c4f78fcf"),
    "large-v3": ("Systran/faster-whisper-large-v3", "edaa852ec7e145841d8ffdb056a99866b5f0a478"),
    "medium": ("Systran/faster-whisper-medium", "08e178d48790749d25932bbc082711ddcfdfbc4f"),
    "small": ("Systran/faster-whisper-small", "536b0662742c02347bc0e980a01041f333bce120"),
}
# GovorBG: made for Bulgarian, runs on the processor, and comes as a pack (packs.json).
GOVOR = "govorbg"

# How the names she has had come out of Whisper in either language, including near misses it makes on
# short clips. src/jarvis-words.ts has the same lists for what is typed.
KNOWN_NAMES = [
    ["catalina", "katalina", "catalena", "katalena", "cathalina", "kathalina", "cattalina", "kattalina", "catelina", "katelina",
     "catlina", "katlina", "catalino", "catalyna", "cataleena",
     "каталина", "катлина", "каталена", "каталино", "кателина", "катълина", "катталина", "гаталина"],
    ["jarvis", "jarvi", "jarviz", "jervis", "jarves", "jarvus", "charvis", "garvis",
     "джарвис", "джарвиз", "джарвес", "джервис", "жарвис", "джървис", "чарвис", "дарвис", "джарви"],
]
# Words that sound like one of those names and are not it: people's names above all. They count only
# when she is really called that.
OTHER_WORDS = {
    "catalan", "catalans", "catalonia", "catalonian", "catalog", "catalogs", "catalogue", "catalyst", "caterina", "catarina", "katerina", "katarina",
    "ekaterina", "carolina", "karolina", "catherine", "katrina", "angelina",
    "каталан", "каталани", "каталуня", "каталония", "каталог", "каталога", "каталози", "катализатор", "катерина", "катарина", "екатерина", "каролина",
    "катрина", "катина", "ангелина", "дарвин", "darwin", "travis", "jarvik",
}

# What Whisper writes for noise it mistakes for speech (it learned them from subtitles).
HALLUCINATIONS = ["субтитри", "абонирайте се", "thanks for watching", "thank you for watching", "subtitles by"]

_out_lock = threading.Lock()


def emit(event: str, **fields) -> None:
    """One event per line on stdout. Everything else (library chatter) goes to stderr."""
    line = json.dumps({"event": event, **fields}, ensure_ascii=False)
    with _out_lock:
        sys.stdout.write(line + "\n")
        sys.stdout.flush()


def log(message: str) -> None:
    emit("log", message=message)


# ---------------------------------------------------------------- GPU libraries


def add_cuda_dirs() -> None:
    """CTranslate2 needs cuBLAS 12 and cuDNN 9. They come from the "cuda" extra (pip packages
    under nvidia/) or from a CUDA and cuDNN install, which puts cuDNN one folder below its bin."""
    if os.name != "nt":
        return
    dirs: list[str] = []
    try:
        import nvidia  # type: ignore

        for root in nvidia.__path__:
            dirs += glob.glob(os.path.join(root, "*", "bin"))
    except ImportError:
        pass
    for base in sorted(glob.glob(r"C:\Program Files\NVIDIA\CUDNN\v9*\bin"), reverse=True):
        dirs += sorted(glob.glob(os.path.join(base, "12*")), reverse=True) + [base]
    for name, value in os.environ.items():
        if name.upper().startswith("CUDA_PATH") and value:
            dirs.append(os.path.join(value, "bin"))
    for folder in dirs:
        if os.path.isdir(folder):
            try:
                os.add_dll_directory(folder)
            except OSError:
                pass
            os.environ["PATH"] = folder + os.pathsep + os.environ.get("PATH", "")


def gpu_problem() -> str | None:
    """Why the GPU cannot be used, or None. Checked before loading, because a missing cuDNN
    makes CTranslate2 end the whole process instead of raising an error."""
    try:
        import ctranslate2

        if ctranslate2.get_cuda_device_count() < 1:
            return "no NVIDIA GPU was found"
    except Exception as err:  # noqa: BLE001
        return f"CTranslate2 cannot use CUDA ({err})"
    if os.name == "nt":
        import ctypes

        for dll in ("cublas64_12.dll", "cudnn64_9.dll", "cudnn_ops64_9.dll", "cudnn_cnn64_9.dll"):
            try:
                ctypes.WinDLL(dll)
            except OSError:
                return f"{dll} was not found (install the CUDA libraries with Install voice)"
    return None


# ---------------------------------------------------------------- models


def model_path(models_dir: str, name: str) -> str:
    return os.path.join(models_dir, name)


def model_ready(models_dir: str, name: str) -> bool:
    return packs.ready(models_dir, name) if name == GOVOR else os.path.isfile(os.path.join(model_path(models_dir, name), "model.bin"))


def folder_size(path: str) -> int:
    total = 0
    for root, _dirs, files in os.walk(path):
        for name in files:
            try:
                total += os.path.getsize(os.path.join(root, name))
            except OSError:
                pass
    return total


def download_pack(models_dir: str, pack: str, name: str) -> None:
    """Fetches a pack (packs.py) with what it builds on, saying how far it is."""
    stage = "model" if name == GOVOR else "voice"
    packs.download(models_dir, pack, lambda done, total: emit("progress", stage=stage, model=name, done=done, total=total), lambda one: engines.finish(models_dir, one))


def download_voices(models_dir: str, names: list[str]) -> None:
    """Fetches voices: Piper's (about 60 MB each), or the pack that one of the others is in."""
    from pathlib import Path

    target = Path(models_dir) / "piper"
    target.mkdir(parents=True, exist_ok=True)
    # What a download that was cut off left behind: Piper's own cleaning up never ran.
    for left in target.glob(".piper-download-*"):
        shutil.rmtree(left, ignore_errors=True)
    for name in names:
        if name in packs.VOICES:
            download_pack(models_dir, packs.VOICES[name]["pack"], name)
        elif not all((target / f"{name}{ending}").is_file() for ending in (".onnx", ".onnx.json")):
            from piper_tts.download_voices import download_voice

            emit("progress", stage="voice", model=name)
            download_voice(name, target)


def download(models_dir: str, name: str) -> None:
    """Fetches a speech model into models_dir/<name>, reporting progress about once a second."""
    if name == GOVOR:
        return download_pack(models_dir, GOVOR, GOVOR)
    from huggingface_hub import HfApi, snapshot_download

    if name not in MODELS:
        raise SystemExit(f"unknown model {name}")
    repo, revision = MODELS[name]
    target = model_path(models_dir, name)
    os.makedirs(target, exist_ok=True)
    try:
        info = HfApi().model_info(repo, revision=revision, files_metadata=True)
        total = sum(int(s.size or 0) for s in info.siblings or [])
    except Exception:  # noqa: BLE001 - progress is a nicety; the download itself still runs
        total = 0
    done = threading.Event()

    def report() -> None:
        while not done.wait(1.0):
            emit("progress", stage="model", model=name, done=folder_size(target), total=total)

    threading.Thread(target=report, daemon=True).start()
    try:
        snapshot_download(repo, revision=revision, local_dir=target)
    finally:
        done.set()
    emit("progress", stage="model", model=name, done=folder_size(target), total=total, finished=True)


class Recognizer:
    """Whisper through faster-whisper. The GPU when it works, else the CPU."""

    def __init__(self, models_dir: str, name: str, device: str, languages: list[str], compute: str = ""):
        from faster_whisper import WhisperModel
        import numpy as np

        self.np = np
        self.languages = languages
        path = model_path(models_dir, name)
        if not model_ready(models_dir, name):
            raise RuntimeError(f"The speech model {name} is not downloaded. Use Install voice in Settings.")
        tries: list[tuple[str, str]] = []
        self.gpu_note = None
        if device in ("auto", "cuda"):
            problem = gpu_problem()
            if problem:
                self.gpu_note = problem
            else:
                # int8 weights with float16 maths: half the memory of float16 and about as accurate.
                tries.append(("cuda", compute or "int8_float16"))
        if device in ("auto", "cpu") or not tries:
            tries.append(("cpu", "int8"))
        last: Exception | None = None
        for dev, compute in tries:
            try:
                started = time.perf_counter()
                self.model = WhisperModel(path, device=dev, compute_type=compute, cpu_threads=min(8, os.cpu_count() or 4))
                # The first run sets up the GPU kernels; do it now rather than on the first command.
                self.transcribe(np.zeros(SAMPLE_RATE // 2, dtype=np.float32), lang="en", max_length=8)
                self.device, self.compute = dev, compute
                self.load_ms = int((time.perf_counter() - started) * 1000)
                if dev == "cpu" and name.startswith("large"):
                    self.gpu_note = (self.gpu_note + "; " if self.gpu_note else "") + "on the processor a large model takes seconds per command, so small or medium suits it better"
                return
            except Exception as err:  # noqa: BLE001
                last = err
                self.gpu_note = f"{dev} failed: {err}"
        raise RuntimeError(f"The speech model could not be loaded: {last}")

    def transcribe(self, audio, beam: int = 1, lang: str | None = None, max_length: int = 224,
                   names: list[str] | None = None, meant=None) -> tuple[str, str]:
        """Text and language of one utterance (at most 30 s). The audio is encoded once and the
        same encoding serves both the language choice and the decoding, which halves the time
        faster-whisper's own transcribe() takes for a short clip.

        With `names` (projects, agents) it is decoded a second time with those as a hint, and what
        that changes is taken only where a name replaces words that sound like it: see with_names().
        `meant` says, from the plain text, whether the utterance is for Jarvis and so worth it."""
        from faster_whisper.audio import pad_or_trim
        from faster_whisper.tokenizer import Tokenizer

        model = self.model
        features = pad_or_trim(model.feature_extractor(audio))
        encoded = model.encode(features)
        if not lang:
            lang = self.languages[0]
            if len(self.languages) > 1:
                probs = model.model.detect_language(encoded)[0]
                allowed = [(p, token[2:-2]) for token, p in probs if token[2:-2] in self.languages]
                if allowed:
                    lang = max(allowed)[1]
        tokenizer = Tokenizer(model.hf_tokenizer, True, task="transcribe", language=lang)

        def decode(hint: list[int]) -> str:
            return self._decode(encoded, tokenizer, hint, beam, max_length)

        text = decode([])
        if any(junk in text.lower() for junk in HALLUCINATIONS):
            text = ""
        if text and names and (meant is None or meant(text)):
            hint = tokenizer.encode(" " + ", ".join(names) + ".")[:HINT_TOKENS]
            text = with_names(text, decode([tokenizer.sot_prev, *hint]), names)
        return text, lang


    def _decode(self, encoded, tokenizer, hint: list[int], beam: int, max_length: int) -> str:
        prompt = hint + list(tokenizer.sot_sequence) + [tokenizer.no_timestamps]
        result = self.model.model.generate(
            encoded, [prompt], beam_size=beam, max_length=max_length, suppress_blank=True,
            suppress_tokens=[-1], repetition_penalty=1.05,
        )[0]
        return tokenizer.decode([t for t in result.sequences_ids[0] if t < tokenizer.eot]).strip()

    def in_each_language(self, audio, max_length: int = 48) -> list[str]:
        """What a very short clip says in each of the languages. One word is too little for Whisper to
        tell the language by: a lone "спри" is taken for English and comes out as "Spree"."""
        from faster_whisper.audio import pad_or_trim
        from faster_whisper.tokenizer import Tokenizer

        encoded = self.model.encode(pad_or_trim(self.model.feature_extractor(audio)))
        return [self._decode(encoded, Tokenizer(self.model.hf_tokenizer, True, task="transcribe", language=lang), [], 1, max_length) for lang in self.languages]


class GovorRecognizer:
    """GovorBG, a speech model made for Bulgarian that also knows English, through ONNX Runtime. It is quick
    enough on the processor, leaves the graphics card free, and needs no language told: it writes each
    word in the letters of its own."""

    device, compute, gpu_note = "cpu", "int8", None
    # How it writes her name now and then (4 times in 26). Whisper does not, so with Whisper it is somebody else's name.
    HEARD_AS = {"каталина": ["катерина"]}

    def __init__(self, models_dir: str, languages: list[str]):
        import numpy as np

        if not model_ready(models_dir, GOVOR):
            raise RuntimeError(f"The speech model {GOVOR} is not downloaded. Download it in Settings.")
        self.languages = languages
        started = time.perf_counter()
        packs.use_code(models_dir, GOVOR)
        import onnx_asr

        self.model = onnx_asr.load_model("nemo-conformer-tdt", os.path.join(packs.folder(models_dir, GOVOR), "model"), quantization="int8", providers=["CPUExecutionProvider"])
        self._hear(np.zeros(SAMPLE_RATE // 2, dtype=np.float32))
        self.load_ms = int((time.perf_counter() - started) * 1000)

    def _hear(self, audio) -> str:
        return self.model.recognize(audio, sample_rate=SAMPLE_RATE).strip()

    def transcribe(self, audio, beam: int = 1, lang: str | None = None, max_length: int = 224,
                   names: list[str] | None = None, meant=None) -> tuple[str, str]:
        """As Recognizer.transcribe(). There is no hint to give this model, so `names` changes nothing."""
        text = self._hear(audio)
        return text, script_language(text, lang or self.languages[0])

    def in_each_language(self, audio, max_length: int = 48) -> list[str]:
        """One hearing is enough: a lone "спри" comes out as that."""
        return [self._hear(audio)]


class Vad:
    """Silero VAD run one 32 ms window at a time, carrying its state between windows.
    Uses the copy of the model that ships with faster-whisper."""

    def __init__(self):
        import numpy as np
        import onnxruntime
        import faster_whisper

        self.np = np
        path = os.path.join(os.path.dirname(faster_whisper.__file__), "assets", "silero_vad_v6.onnx")
        opts = onnxruntime.SessionOptions()
        opts.inter_op_num_threads = 1
        opts.intra_op_num_threads = 1
        opts.log_severity_level = 4
        self.session = onnxruntime.InferenceSession(path, providers=["CPUExecutionProvider"], sess_options=opts)
        self.reset()

    def reset(self) -> None:
        np = self.np
        self.h = np.zeros((1, 1, 128), dtype=np.float32)
        self.c = np.zeros((1, 1, 128), dtype=np.float32)
        self.context = np.zeros(64, dtype=np.float32)

    def __call__(self, chunk) -> float:
        np = self.np
        x = np.concatenate([self.context, chunk]).reshape(1, -1).astype(np.float32)
        out, self.h, self.c = self.session.run(None, {"input": x, "h": self.h, "c": self.c})
        self.context = chunk[-64:]
        return float(np.asarray(out).reshape(-1)[0])


# ---------------------------------------------------------------- wake word


def normalise(text: str) -> list[str]:
    return re.findall(r"[\w']+", text.lower())


GREETINGS = ("hey", "hi", "ok", "okay", "хей", "ей", "абе", "ало")

# A name in the other alphabet, letter by letter; the longer spellings are looked for first.
_CYRILLIC = {"sht": "щ", "dzh": "дж", "sh": "ш", "ch": "ч", "zh": "ж", "ts": "ц", "th": "т", "ph": "ф", "ck": "к", "qu": "ку", "ee": "и", "oo": "у",
             "ya": "я", "yu": "ю", **dict(zip("abcdefghijklmnopqrstuvwxz", ["а", "б", "к", "д", "е", "ф", "г", "х", "и", "дж", "к", "л", "м", "н", "о", "п", "к", "р", "с", "т", "у", "в", "у", "кс", "з"]))}
_LATIN_NAMES = {"дж": "j", **dict(zip("абвгдежзийклмнопрстуфхцчшщъьюяыэ", ["a", "b", "v", "g", "d", "e", "zh", "z", "i", "y", "k", "l", "m", "n", "o", "p", "r", "s", "t", "u", "f", "h", "ts", "ch", "sh", "sht", "a", "y", "yu", "ya", "y", "e"]))}


def other_alphabet(name: str) -> str:
    """The name written in the other alphabet: "luna" is "луна", "мила" is "mila". src/jarvis-words.ts does the same."""
    if re.search(r"[\u0400-\u04FF]", name):
        return re.sub("дж|.", lambda m: _LATIN_NAMES.get(m.group(0), m.group(0)), name)
    name = re.sub(r"([a-z])\1", lambda m: m.group(0) if m.group(1) in "eo" else m.group(1), name)
    name = re.sub(r"c(?=[eiy])", "s", name)
    name = re.sub(r"ia(?![a-z])", "iya", name)  # "Maria" is "Мария"
    name = re.sub(r"(?<![aeiou])y(?![aeiou])", "i", name)  # "Mary", but not "Maya" or "Friday"
    return re.sub("|".join(sorted(_CYRILLIC, key=len, reverse=True)) + "|y", lambda m: _CYRILLIC.get(m.group(0), "й"), name)


def wake_variants(wake: str) -> list[str]:
    """Every way the wake words are taken: as written, in the other alphabet, and as Whisper mishears the
    names it is known to. One of several words ("Mary Ann") is held as one, the way find_wake looks for it."""
    out: list[str] = []
    for entry in re.split(r"[,;]", wake) + ([] if normalise(wake) else ["catalina"]):
        words = normalise(entry)
        # "Hey Catalina": the greeting may be said, and need not be.
        while len(words) > 1 and words[0] in GREETINGS:
            words = words[1:]
        name = "".join(words)
        if name:
            forms = [name, other_alphabet(name)]
            out += forms + [heard for known in KNOWN_NAMES if any(form in known for form in forms) for heard in known]
    return list(dict.fromkeys(out))


def find_wake(text: str, variants: list[str]) -> tuple[bool, str]:
    """Whether the wake word was said, and what was said apart from it. The name counts near the
    start ("Jarvis, ..." / "Хей Джарвис, ...") or at the very end ("... , Jarvis?")."""
    words = list(re.finditer(r"[\w']+", text))
    for index, match in enumerate(words):
        if 3 <= index < len(words) - 2:
            continue
        count = name_length([w.group(0).lower() for w in words[index:index + NAME_WORDS]], variants)
        if count:
            rest = (text[: match.start()] + " " + text[words[index + count - 1].end():]).strip()
            # Drop a greeting before the name and the punctuation around it.
            rest = re.sub(rf"^\s*({'|'.join(GREETINGS)})\b[\s,.!?]*", "", rest, flags=re.IGNORECASE)
            rest = re.sub(r"^[\s,.!?;:-]+|[\s,;:-]+$", "", rest)
            return True, rest
    return False, text


NAME_WORDS = 3  # how many words a name may be of, or be heard as ("Cata Lina")


def name_length(words: list[str], variants: list[str]) -> int:
    """How many of the words, from the first on, are the name: 0 when it is not said there. A name heard
    in pieces has to be right to the letter; only a single word may be a near miss."""
    if words and is_name(words[0], variants):
        return 1
    return next((count for count in range(2, min(NAME_WORDS, len(words)) + 1) if "".join(words[:count]) in variants), 0)


def names_joined(words: list[str], variants: list[str]) -> list[str]:
    """The words with a name of several of them made one, so that what follows need not know."""
    out, at = [], 0
    while at < len(words):
        count = max(1, name_length(words[at:at + NAME_WORDS], variants))
        out.append("".join(words[at:at + count]))
        at += count
    return out


# Said while Jarvis speaks, any of these ends what it is saying.
STOP_WORDS = {"stop", "quiet", "enough", "спри", "спирай", "стоп", "тихо", "стига", "млъкни"}
# What Whisper wrote for "спри", "тихо" and "стига" said alone. Only spellings that were really seen, and
# that none of the words Jarvis says came out as: a looser likeness would take "shop" for "стоп".
STOP_MISHEARD = {"спи", "цпи", "ти го", "тиго", "стида"}
# Words that may stand beside a stop word without changing it.
STOP_FILLERS = {"it", "now", "please", "ok", "okay", "hey", "be", "се", "сега", "моля", "те", "хей", "ей", "бе", "вече"}


def is_name(word: str, variants: list[str]) -> bool:
    if word in variants:
        return True
    return len(word) >= 5 and word not in OTHER_WORDS and any(difflib.SequenceMatcher(None, word, v).ratio() >= 0.8 for v in variants)


def said_stop(heard: str, own: str, variants: list[str]) -> bool:
    """Whether the user told Jarvis to stop, in what the microphone heard while it was saying `own`.

    On loudspeakers most of what is heard is Jarvis itself. So its own words, and words that sound
    like them, are taken out first, and only when nothing but a stop word is left did the user say
    it. A "stop" that is also in the reply does not count, unless the name comes right before it:
    then it cannot be an echo, for Jarvis does not say its own name and "stop" together."""
    words = names_joined(normalise(heard), variants)
    ours = names_joined(normalise(own), variants)
    if not any(is_name(word, variants) for word in ours):
        plain = [word for word in words if word not in STOP_FILLERS]
        if any(is_name(a, variants) and b in STOP_WORDS for a, b in zip(plain, plain[1:])):
            return True

    def echo(word: str) -> bool:
        return any(word == o or (len(word) >= 4 and difflib.SequenceMatcher(None, word, o).ratio() >= 0.7) for o in ours)

    said = [word for word in words if word not in STOP_FILLERS and not is_name(word, variants)]
    left = [word for word in said if not echo(word)]
    if not left:
        return False
    if all(word in STOP_WORDS for word in left):
        return True
    # With none of its own words around, what Whisper makes of a lone stop word will do as well.
    return len(left) == len(said) and " ".join(left) in STOP_MISHEARD


HINT_TOKENS = 160  # Whisper takes at most 223, and a longer hint pulls harder

_LATIN = dict(zip("абвгдезийклмнопрстуфхъьыэ", "abvgdezijklmnoprstufhai" + "ie"))
_LATIN.update({"ж": "zh", "ц": "ts", "ч": "ch", "ш": "sh", "щ": "sht", "ю": "iu", "я": "ia"})


def sound(text: str) -> str:
    """Roughly how a word sounds, in one alphabet: "кодекс" and "Codex", "клод" and "Claude" come out alike."""
    out = "".join(_LATIN.get(c, c) for c in text.lower())
    for a, b in (("ph", "f"), ("ck", "k"), ("ch", "\x01"), ("x", "ks"), ("c", "k"), ("q", "k"), ("\x01", "ch"), ("w", "v"), ("y", "i"),
                 ("j", "i"), ("ee", "i"), ("ea", "i"), ("oo", "u"), ("au", "o"), ("ou", "o")):
        out = out.replace(a, b)
    out = re.sub(r"[^a-z0-9]", "", out)
    return re.sub(r"(.)\1+", r"\1", out)


def with_names(plain: str, hinted: str, names: list[str]) -> str:
    """The plain text with words replaced by a name where the hinted decoding heard that name.

    Told which words to expect, Whisper also writes them where nobody said them. So the hint may
    only decide between spellings: a name is taken when it stands in place of words that sound like
    it, and everything else stays as it was heard without the hint."""
    wanted = {word for name in names for word in re.findall(r"\w+", name.lower()) if len(word) >= 3}
    old, new = (list(re.finditer(r"\w+", text)) for text in (plain, hinted))
    changes = difflib.SequenceMatcher(None, [m.group(0).lower() for m in old], [m.group(0).lower() for m in new], autojunk=False).get_opcodes()
    out, at = "", 0
    for kind, a, b, c, d in changes:
        if kind != "replace" or not any(m.group(0).lower() in wanted for m in new[c:d]):
            continue
        # Next to the name other words may differ too ("tell cloud" / "ask Claude"): those keep the plain text.
        while a < b and c < d and new[c].group(0).lower() not in wanted and b - a > 1 and d - c > 1:
            a, c = a + 1, c + 1
        while a < b and c < d and new[d - 1].group(0).lower() not in wanted and b - a > 1 and d - c > 1:
            b, d = b - 1, d - 1
        said = plain[old[a].start():old[b - 1].end()]
        name = hinted[new[c].start():new[d - 1].end()]
        if difflib.SequenceMatcher(None, sound(said), sound(name)).ratio() < 0.7:
            continue
        out += plain[at:old[a].start()] + name
        at = old[b - 1].end()
    return out + plain[at:]


def script_language(text: str, fallback: str) -> str:
    cyrillic = len(re.findall(r"[\u0400-\u04FF]", text))
    latin = len(re.findall(r"[A-Za-z]", text))
    if cyrillic > latin:
        return "bg"
    if latin > cyrillic:
        return "en"
    return fallback


# ---------------------------------------------------------------- speech out


LOUDNESS_STEP_MS = 50


def loudness(audio, rate: int) -> str:
    """How loud each 50 ms of a reply is, as one digit from 0 to 9 a step, relative to its loudest
    part. Worked out once from the finished audio, so it costs nothing while the reply plays."""
    import numpy as np

    mono = np.asarray(audio, dtype="float32")
    if mono.ndim > 1:
        mono = mono.mean(axis=1)
    step = max(1, int(rate * LOUDNESS_STEP_MS / 1000))
    # Five minutes at most; no reply is that long, and the daemon takes no more.
    mono = mono[: step * 6000]
    if not len(mono):
        return "0"
    padded = np.pad(mono, (0, -len(mono) % step)).reshape(-1, step)
    rms = np.sqrt((padded**2).mean(axis=1))
    top = float(rms.max())
    if top < 1e-4:
        return "0" * len(rms)
    # The square root lifts the quieter syllables, as the ear does.
    return "".join(str(int(round(9 * float(value)))) for value in np.sqrt(rms / top))


def sentences(text: str) -> list[str]:
    """The text cut where a voice pauses anyway. "т.е. това" and "2. Second" are not ends of sentences."""
    parts: list[str] = []
    for piece in re.split(r"(?<=[.!?…])\s+|\s*\n+\s*", text.strip()):
        if not re.search(r"\w", piece):
            continue
        if parts and re.search(r"(?:^|[\s.(])(?:\w|\d{1,3})\.$", parts[-1]):
            parts[-1] += " " + piece
        else:
            parts.append(piece)
    return parts


CHIME_RATE = 24_000


def chime(kind: str):
    """A short, quiet sound made here, not a file: two notes going up when Jarvis heard its name and
    waits for the command, two going down when it has stopped listening."""
    import numpy as np

    low, high = 587.3, 880.0
    notes = []
    for note in (low, high) if kind == "wake" else (high, low):
        t = np.arange(int(CHIME_RATE * 0.085)) / CHIME_RATE
        # In quickly and out softly, so there is no click at either end.
        shape = np.minimum(1.0, t / 0.006) * np.exp(-t * 26) * np.minimum(1.0, (t[-1] - t) / 0.01)
        notes.append((np.sin(2 * np.pi * note * t) + 0.25 * np.sin(4 * np.pi * note * t)) * shape)
    return (0.13 * np.concatenate(notes)).astype(np.float32)


def play_chime(kind: str) -> None:
    """Plays a chime beside whatever else goes on; nobody waits for it, and nothing fails with it."""

    def play() -> None:
        try:
            import sounddevice as sd

            # A stream of its own: sounddevice's play() would cut off a reply that is being spoken.
            with sd.OutputStream(samplerate=CHIME_RATE, channels=1, dtype="float32") as stream:
                stream.write(chime(kind).reshape(-1, 1))
        except Exception as err:  # noqa: BLE001
            log(f"chime not played: {err}")

    threading.Thread(target=play, daemon=True).start()


class Player:
    """The loudspeaker, open for one reply, so its sentences follow each other without a gap."""

    def __init__(self, rate: int, channels: int):
        import sounddevice as sd

        self.rate = rate
        self.channels = channels
        self.stream = sd.OutputStream(samplerate=rate, channels=channels, dtype="float32")
        self.stream.start()

    def play(self, audio, stop: threading.Event) -> bool:
        """Plays it a twentieth of a second at a time; false when it was told to stop."""
        audio = audio.reshape(-1, self.channels).astype("float32")
        step = max(1, self.rate // 20)
        for start in range(0, len(audio), step):
            if stop.is_set():
                return False
            self.stream.write(audio[start:start + step])
        return True

    def close(self, at_once: bool = False) -> None:
        try:
            # stop() plays what is still in the buffer; abort() drops it.
            self.stream.abort() if at_once else self.stream.stop()
        finally:
            self.stream.close()


def speech_settings(given: dict) -> dict:
    """How she speaks, from the arguments or from a "voice" command: what Voice.use() takes. Anything
    missing or not understood is as if it had been left out."""
    engine = lambda key, fallback: given.get(key) if given.get(key) in ("piper", "edge", "windows", "off") else fallback
    name = lambda key: value if isinstance(value := given.get(key), str) and re.fullmatch(r"[\w-]{1,80}", value) else ""

    def number(key: str, low: int, high: int, fallback: int) -> int:
        value = given.get(key)
        return max(low, min(high, round(value))) if isinstance(value, (int, float)) and math.isfinite(value) else fallback

    return {
        "engine": engine("tts", "piper"), "engines": {lang: engine(f"tts_{lang}", "") for lang in ("bg", "en")},
        "voices": {"bg": name("voice_bg") or "bg-BG-KalinaNeural", "en": name("voice_en") or "en-US-AvaNeural"},
        "piper_voices": {"bg": name("piper_bg") or "bg_BG-dimitar-medium", "en": name("piper_en") or "en_US-amy-medium"},
        "rate": number("rate", -50, 100, 0), "pitch": number("pitch", -50, 50, 0), "volume": number("volume", 0, 100, 100),
    }


class Voice:
    """Spoken replies, each language with an engine and a voice of its own. "piper" is any voice that runs
    here, offline: Piper's own, or one of packs.json (engines.py). Edge's send the text to Microsoft, so
    they are used only when chosen. When the chosen voice cannot speak, another one that is here does,
    then Windows' own, and `instead` says so: a voice that changes without a word is a riddle."""

    # Who stands in, a woman's voice first. None of those on the graphics card: they take too long to load.
    STAND_INS = {
        "bg": ["glas-2", "glas-3", "glas-1", "supertonic-f1"],
        "en": ["supertonic-f1", "en_US-amy-medium"],
    }
    SAMPLE_KEPT_S = 120
    # How long the online voice has for its first sound, and for a whole sentence. It usually needs a second. On
    # a bad day it fails most of the time, and only after twelve, all the while saying that it is at it, so the
    # library's own limits do not end the wait.
    EDGE_FIRST_S, EDGE_WHOLE_S = 4, 12
    # Then the voice that stood in stays for a while: she neither waits before every answer nor goes to and fro.
    EDGE_REST_S = 120

    def __init__(self, engine: str, voices: dict[str, str], piper_voices: dict[str, str], models_dir: str, **more):
        self.piper_dir = os.path.join(models_dir, "piper")
        self.loaded: dict[str, object] = {}  # Piper's
        self.more = engines.Engines(models_dir)
        self.letting_go: threading.Timer | None = None
        self.standing_in = False  # what speaks now is not the chosen voice
        self.spoken_with = ""  # the local voice in use, by name
        self.instead: dict | None = None
        self.edge_back_at, self.edge_why = 0.0, ""
        self.stop_flag = threading.Event()
        self.out_file: str | None = None  # --say --out: write the reply to a file instead of playing it
        self.use(engine, voices, piper_voices, **more)

    def use(self, engine: str, voices: dict[str, str], piper_voices: dict[str, str], engines: dict[str, str] | None = None,
            rate: int = 0, pitch: int = 0, volume: int = 100) -> None:
        """The engines, voices, speed (percent), pitch (Hz) and loudness (0 to 100) from here on. Called
        between two replies, never within one."""
        self.engine = engine
        self.engines = engines or {}
        self.voices = voices
        self.piper_voices = piper_voices
        self.rate, self.pitch, self.volume = rate, pitch, volume
        self.edge_back_at = 0.0
        # A voice that is not spoken with any more is let go of: it holds some 100 MB.
        self.loaded = {name: voice for name, voice in self.loaded.items() if name in piper_voices.values()}
        self._keep_chosen()

    def engine_for(self, lang: str) -> str:
        """"off" is for every language; otherwise a language may have an engine of its own."""
        return "off" if self.engine == "off" else self.engines.get(lang) or self.engine

    def speak(self, text: str, lang: str) -> str:
        """Speaks and returns the engine that did it, or "" when nothing could."""
        chosen = self.engine_for(lang)
        if chosen == "off" or not text.strip():
            return ""
        self.stop_flag.clear()
        order = {"edge": ["edge", "piper", "windows"], "piper": ["piper", "piper", "windows"], "windows": ["windows"]}.get(chosen, ["piper"])
        if self.out_file:
            order = [chosen]  # a sample of one voice in another would be a wrong answer
        parts = sentences(text) or [text]
        self.said = 0  # sentences said so far: an engine that fails half way is followed from there
        self.instead = None
        why = ""
        resting = chosen == "edge" and not self.out_file and time.monotonic() < self.edge_back_at
        for turn, engine in enumerate(order):
            if resting and turn == 0:
                why = self.edge_why
                continue
            self.standing_in = turn > 0
            self.spoken_with = ""
            try:
                if engine == "edge":
                    self._stream(parts, lambda part: self._edge(part, lang))
                elif engine == "piper":
                    self._stream(parts, lambda part: self._piper(part, lang))
                elif os.name == "nt":
                    self._sapi(" ".join(parts[self.said:]), lang)
                else:
                    continue
                if self.standing_in:
                    self.instead = {"voice": self.spoken_with or engine, "why": why[:300]}
                    if chosen == "edge" and not resting:
                        self.edge_back_at, self.edge_why = time.monotonic() + self.EDGE_REST_S, why
                return engine
            except Exception as err:  # noqa: BLE001 - offline, blocked or not installed: try the next one
                log(f"{engine} voice failed: {err}")
                why = why or str(err) or type(err).__name__
        return ""

    def preload(self) -> None:
        """Loads the offline voices ahead of the first reply, which would otherwise wait for them. For the
        online engine, the one that stands in for it when the internet is gone."""
        for lang in ("bg", "en"):
            engine = self.engine_for(lang)
            for pick in {"piper": [self._chosen, self._stand_in], "edge": [self._stand_in]}.get(engine, []):
                try:
                    name = pick(lang)
                    self.more.preload(name) if name in packs.VOICES else self._piper_voice(name)
                    break
                except Exception as err:  # noqa: BLE001
                    log(f"offline voice for {lang} not loaded: {err}")

    def sample(self, name: str, text: str, lang: str, out: str, rate: int, volume: int) -> None:
        """Writes a sample of one of the voices of packs.json, whatever she speaks with herself. The voice
        stays loaded for a while, for a sample is seldom the last one."""
        import numpy as np
        import soundfile as sf

        made = [self.more.say(name, part, lang, rate, volume) for part in sentences(text) or [text]]
        sf.write(out, np.concatenate([audio for audio, _hz in made]), made[0][1])
        if self.letting_go:
            self.letting_go.cancel()
        self.letting_go = threading.Timer(self.SAMPLE_KEPT_S, self._keep_chosen)
        self.letting_go.daemon = True
        self.letting_go.start()

    def _keep_chosen(self) -> None:
        self.more.keep([name for lang, name in self.piper_voices.items() if self.engine_for(lang) == "piper"])

    def _chosen(self, lang: str) -> str:
        return self.piper_voices.get(lang) or self.piper_voices.get("en") or ""

    def _stand_in(self, lang: str) -> str:
        """The voice on this computer that speaks when the chosen one cannot. For the online engine that is
        first of all the offline voice the language is set to, unless it is the man everybody starts with:
        he is Piper's only Bulgarian voice, not one somebody picked, and a woman should not turn into him."""
        chosen = self._chosen(lang)
        failed = chosen if self.engine_for(lang) == "piper" else ""
        others = sorted(os.path.basename(path)[: -len(".onnx")] for path in glob.glob(os.path.join(glob.escape(self.piper_dir), f"{lang}_*.onnx")))
        first = [] if failed or chosen == "bg_BG-dimitar-medium" else [chosen]
        for name in [*first, *self.STAND_INS.get(lang, []), *others]:
            here = (self.more.ready(name) and not self.more.on_card(name)) if name in packs.VOICES else name in others
            if here and name != failed:
                return name
        raise RuntimeError("no other voice is downloaded")

    def _piper_voice(self, name: str):
        voice = self.loaded.get(name)
        if voice is None:
            from piper_tts.voice import PiperVoice

            path = os.path.join(self.piper_dir, f"{name}.onnx")
            if not os.path.isfile(path):
                raise RuntimeError(f"the voice {name} is not downloaded")
            voice = self.loaded[name] = PiperVoice.load(path)
        return voice

    def _piper(self, text: str, lang: str):
        name = self.spoken_with = self._stand_in(lang) if self.standing_in else self._chosen(lang)
        if name in packs.VOICES:
            return self.more.say(name, text, lang, self.rate, self.volume)
        import numpy as np
        from piper_tts.config import SynthesisConfig

        voice = self._piper_voice(name)
        # The length of each sound is what Piper can change: twice as fast is half as long.
        how = SynthesisConfig(length_scale=voice.config.length_scale * 100 / (100 + self.rate), volume=self.volume / 100)  # type: ignore[attr-defined]
        audio = np.concatenate([chunk.audio_float_array for chunk in voice.synthesize(text, how)])  # type: ignore[attr-defined]
        return audio, voice.config.sample_rate  # type: ignore[attr-defined]

    def _edge(self, text: str, lang: str):
        import asyncio

        import edge_tts
        import soundfile as sf

        voice = self.voices.get(lang) or self.voices.get("en") or "en-US-AvaNeural"
        # Each is relative to the voice's own and needs its sign.
        how = {"rate": f"{self.rate:+d}%", "pitch": f"{self.pitch:+d}Hz", "volume": f"{self.volume - 100:+d}%"}

        # Nobody waits in silence for a sample, so there it may take its time.
        first, whole = (self.EDGE_WHOLE_S, 3 * self.EDGE_WHOLE_S) if self.out_file else (self.EDGE_FIRST_S, self.EDGE_WHOLE_S)

        async def fetch() -> bytes:
            data = bytearray()
            began = asyncio.get_running_loop().time()
            try:
                async with asyncio.timeout(first) as limit:
                    async for chunk in edge_tts.Communicate(text, voice, **how).stream():
                        if chunk["type"] == "audio":
                            if not data:
                                limit.reschedule(began + whole)
                            data.extend(chunk["data"])
            except TimeoutError:
                raise RuntimeError("Microsoft's service did not answer in time") from None
            return bytes(data)

        try:
            sound = asyncio.run(fetch())
        except Exception as err:  # noqa: BLE001
            # On a good day the service leaves about one sentence in ten without an answer. Asked again it
            # answers, and the reply stays in one voice.
            if self.stop_flag.is_set():
                raise
            log(f"edge did not answer ({err or type(err).__name__}); asked once more")
            sound = asyncio.run(fetch())
        return sf.read(io.BytesIO(sound), dtype="float32")

    def _stream(self, parts: list[str], make) -> None:
        """Plays the sentences still to be said, making the next one while one plays: the first is
        heard as soon as it is ready, however long the reply. Raises what `make` raised, once
        everything made before it has been played."""
        ready: queue.Queue = queue.Queue(maxsize=2)
        over = threading.Event()  # nobody plays any more: stopped, or playing failed

        def put(item) -> bool:
            while not (over.is_set() or self.stop_flag.is_set()):
                try:
                    ready.put(item, timeout=0.05)
                    return True
                except queue.Full:
                    pass
            return False

        def produce() -> None:
            try:
                for part in parts[self.said:]:
                    if over.is_set() or self.stop_flag.is_set() or not put(make(part)):
                        return
                put(None)
            except Exception as err:  # noqa: BLE001 - told to whoever plays
                put(err)

        threading.Thread(target=produce, daemon=True).start()
        saved = []
        player = None
        try:
            while not self.stop_flag.is_set():
                try:
                    item = ready.get(timeout=0.05)
                except queue.Empty:
                    continue
                if isinstance(item, Exception):
                    raise item
                if item is None:
                    break
                audio, rate = item
                if self.out_file:
                    saved.append((audio, rate))
                else:
                    if player is None or player.rate != rate:
                        if player is not None:
                            player.close()
                        player = Player(rate, 1 if audio.ndim == 1 else audio.shape[1])
                    try:
                        # For the picture of Jarvis in the app, which moves with the voice.
                        emit("loudness", levels=loudness(audio, rate), step_ms=LOUDNESS_STEP_MS)
                    except Exception as err:  # noqa: BLE001 - a reply is spoken whether or not it can be drawn
                        log(f"loudness not known: {err}")
                    if not player.play(audio, self.stop_flag):
                        break
                self.said += 1
        finally:
            over.set()
            if player is not None:
                player.close(at_once=self.stop_flag.is_set())
        if saved:
            import numpy as np
            import soundfile as sf

            sf.write(self.out_file, np.concatenate([audio for audio, _rate in saved]), saved[0][1])

    def _sapi(self, text: str, lang: str) -> None:
        # Windows' built-in voices through System.Speech, with the text passed on stdin and the file's
        # name in the environment, so nothing in them is ever read as a command. The voice is the
        # language's own, a woman's before a man's: src/jarvis-voices.ts lists the same one.
        script = (
            "Add-Type -AssemblyName System.Speech;"
            "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer;"
            f"$v = $s.GetInstalledVoices() | Where-Object {{ $_.Enabled -and $_.VoiceInfo.Culture.TwoLetterISOLanguageName -eq '{'bg' if lang == 'bg' else 'en'}' }}"
            " | Sort-Object { $_.VoiceInfo.Gender -ne 'Female' }, { $_.VoiceInfo.Culture.Name -ne 'en-US' }, { $_.VoiceInfo.Name } | Select-Object -First 1;"
            "if ($v) { $s.SelectVoice($v.VoiceInfo.Name) };"
            # Windows' speeds go from -10, a third of the voice's own, to 10, three times it.
            f"$s.Rate = {round(10 * math.log(1 + self.rate / 100, 3))};"
            f"$s.Volume = {int(self.volume)};"
            "if ($env:SY_OUT) { $s.SetOutputToWaveFile($env:SY_OUT) };"
            "[Console]::InputEncoding = [Text.Encoding]::UTF8;"
            "$s.Speak([Console]::In.ReadToEnd());"
            "$s.Dispose()"
        )
        proc = subprocess.Popen(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", script],
            stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            env={**os.environ, "SY_OUT": self.out_file or ""}, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        assert proc.stdin
        proc.stdin.write(text.encode("utf-8"))
        proc.stdin.close()
        while proc.poll() is None:
            if self.stop_flag.wait(0.05):
                proc.kill()
                return

    def stop(self) -> None:
        self.stop_flag.set()


# ---------------------------------------------------------------- the listener


def owner_check(args):
    """The comparison with the owner's voice (speaker_id.py), or None when it cannot be made."""
    try:
        folder = os.path.dirname(os.path.abspath(__file__))
        if folder not in sys.path:
            sys.path.insert(0, folder)
        import speaker_id

        return speaker_id.Owner(args.models_dir, os.path.join(os.path.dirname(os.path.abspath(args.models_dir)), "owner.npy"))
    except Exception as err:  # noqa: BLE001
        log(f"the voice check cannot be used: {err}")
        return None


class Listener:
    """Cuts the audio into utterances with the VAD and decides what each one is: a wake word
    with or without a command, a command after the wake word, a follow-up, or nothing."""

    START_CHUNKS = 3  # about 100 ms of speech starts an utterance
    PRE_ROLL = 10  # 320 ms kept from before the start, so the first syllable is not cut
    WAKE_PEEK_S = 2.5  # how much of a long utterance is checked for the wake word first
    ANSWER_END_MS = 1300  # someone answering an agent stops to think; a command does not
    ANSWER_MAX_S = 28  # Whisper hears at most 30 s at a time
    ENROL_PHRASES = 3  # read aloud to learn the owner's voice
    ENROL_WAIT_S = 45  # for each of them
    SHORT_S = 8  # utterances up to this long are transcribed whole straight away
    # While Jarvis speaks, only stop words are listened for, in short pieces: on loudspeakers its
    # own voice never pauses for long, so waiting for a silence would mean waiting for the end.
    STOP_END_MS = 260
    STOP_MAX_S = 1.8
    STOP_KEEP_S = 0.7  # carried into the next piece, so a word on the edge is whole in one of them

    def __init__(self, args, recognizer: Recognizer | None, voice: Voice):
        import numpy as np

        self.np = np
        self.args = args
        self.recognizer = recognizer
        self.voice = voice
        self.vad = Vad()
        self.variants = wake_variants(args.wake)
        for name, heard in getattr(recognizer, "HEARD_AS", {}).items():
            self.variants += heard if name in self.variants else []
        self.end_chunks = max(5, args.end_silence_ms // CHUNK_MS)
        self.max_chunks = args.max_seconds * 1000 // CHUNK_MS
        self.owner = owner_check(args)
        self.confirm_until = 0.0  # until then, what is said may be the yes to a question
        self.enrolled: list = []  # the phrases read aloud so far, as numbers
        self.names: list[str] = []  # projects and agents the user may name
        self.mode = "wake"  # wake | command | followup | answer | hold | enrol
        # The question an agent asked out loud: {id, until, language}. While it is there, what is
        # said next is the answer to it and not a command ("hold": it is being transcribed).
        self.answer: dict | None = None
        self.cancelled: set[str] = set()
        self.mode_until = 0.0
        self.muted = args.muted
        self.ptt = False
        self.ptt_audio: list = []
        self.deaf_until = 0.0
        self.speaking = False
        self.saying = ""  # the text being spoken now
        self.turn = 0  # counts what has been spoken, so a piece heard during one reply never stops the next
        self.stopped = False  # what is being spoken was stopped by the user
        self.heard_turn = 0
        self.piece_waiting = False
        # Two threads: one speaks, the other turns speech into text, so it can hear "stop" meanwhile.
        self.work: queue.Queue = queue.Queue()
        self.out: queue.Queue = queue.Queue()
        self._reset_segment()

    def _reset_segment(self) -> None:
        self.pre = collections.deque(maxlen=self.PRE_ROLL)
        self.segment: list | None = None
        self.voiced = 0
        self.silent = 0

    def set_mode(self, mode: str, seconds: float = 0) -> None:
        self.mode = mode
        self.mode_until = time.monotonic() + seconds if seconds else 0.0
        emit("listening", mode=mode)

    def cue(self, kind: str) -> None:
        if self.args.chimes and not self.args.test_file:
            play_chime(kind)

    # Called for every 32 ms of audio.
    def feed(self, chunk) -> None:
        if self.muted:
            return
        if self.ptt:
            self.ptt_audio.append(chunk)
            return
        if self.speaking and self.args.interrupt:
            self._feed_while_speaking(chunk)
            return
        if self.speaking or time.monotonic() < self.deaf_until:
            # Its own voice must not be taken for a command.
            self._reset_segment()
            self.vad.reset()
            return
        if self.mode == "hold":
            self._reset_segment()
            return
        if self.mode == "answer" and self.segment is None and time.monotonic() > self.mode_until:
            self._answered("", "en", "silence")
            return
        if self.mode == "enrol" and self.segment is None and time.monotonic() > self.mode_until:
            self.end_enrol("silence")
            return
        if self.mode != "wake" and self.mode_until and time.monotonic() > self.mode_until and self.segment is None:
            if self.mode == "command":
                self.cue("end")  # it was called, and nothing was said
            self.set_mode("wake")
        p = self.vad(chunk)
        if self.segment is None:
            self.pre.append(chunk)
            self.voiced = self.voiced + 1 if p >= 0.5 else 0
            if self.voiced >= self.START_CHUNKS:
                self.segment = list(self.pre)
                self.silent = 0
            return
        self.segment.append(chunk)
        self.silent = self.silent + 1 if p < 0.35 else 0
        answering = self.mode in ("answer", "enrol")  # both are spoken with pauses
        end_chunks = self.ANSWER_END_MS // CHUNK_MS if answering else self.end_chunks
        max_chunks = self.ANSWER_MAX_S * 1000 // CHUNK_MS if answering else self.max_chunks
        if self.silent >= end_chunks or len(self.segment) >= max_chunks:
            audio = self.np.concatenate(self.segment)
            self._reset_segment()
            if len(audio) >= SAMPLE_RATE * 0.4:
                self.work.put(("utterance", audio, self.mode))
                if self.mode == "answer":
                    self.mode = "hold"

    # Learning the owner's voice: three phrases read aloud, none of them written down as text.
    def enrol(self) -> None:
        if self.owner is None or self.muted or self.ptt or self.mode in ("answer", "hold"):
            reason = "unavailable" if self.owner is None else "muted" if self.muted else "busy"
            emit("enrol", step=0, ok=False, reason=reason, done=True)
            return
        self.enrolled = []
        self._reset_segment()
        self.set_mode("enrol", self.ENROL_WAIT_S)
        emit("enrol", step=0, ok=True, reason="", done=False)

    def end_enrol(self, reason: str) -> None:
        if self.mode != "enrol":
            return
        self.enrolled = []
        self._reset_segment()
        self.set_mode("wake")
        emit("enrol", step=0, ok=False, reason=reason, done=True)

    def _learn(self, audio) -> None:
        if self.mode != "enrol":
            return
        problem, voice = self.owner.problem(audio, self.enrolled)
        if self.mode != "enrol":
            return  # called off meanwhile
        if problem is None:
            self.enrolled.append(voice)
        done = len(self.enrolled) >= self.ENROL_PHRASES
        if done:
            self.owner.save(self.enrolled)
        step = len(self.enrolled)
        if done:
            self.enrolled = []
            self.set_mode("wake")
        else:
            self.mode_until = time.monotonic() + self.ENROL_WAIT_S
        emit("enrol", step=step, ok=problem is None, reason=problem or "", done=done)

    def _whose(self, audio) -> dict:
        """What the voice check says, when it is on and Jarvis asked for a yes: only then does it matter
        whose voice it is, and comparing takes a tenth of a second. Every doubt is told as one."""
        if not self.args.owner_check or time.monotonic() > self.confirm_until:
            return {}
        return self._judge(audio)

    def _judge(self, audio) -> dict:
        """Whose voice it was, with the check on; an agent's question is answered under it as well."""
        if not self.args.owner_check:
            return {}
        try:
            who, likeness = self.owner.judge(audio) if self.owner else ("unknown", None)
        except Exception as err:  # noqa: BLE001
            log(f"voice check failed: {err}")
            who, likeness = "unknown", None
        return {"owner": who, **({"likeness": round(likeness, 2)} if likeness is not None else {})}

    def _feed_while_speaking(self, chunk) -> None:
        if self.heard_turn != self.turn:
            self.heard_turn = self.turn
            self._reset_segment()
            self.vad.reset()
        p = self.vad(chunk)
        if self.segment is None:
            self.pre.append(chunk)
            self.voiced = self.voiced + 1 if p >= 0.5 else 0
            if self.voiced >= self.START_CHUNKS:
                self.segment = list(self.pre)
                self.silent = 0
            return
        self.segment.append(chunk)
        self.silent = self.silent + 1 if p < 0.35 else 0
        ended = self.silent >= self.STOP_END_MS // CHUNK_MS
        if not ended and len(self.segment) < self.STOP_MAX_S * 1000 // CHUNK_MS:
            return
        audio = self.np.concatenate(self.segment)
        keep = None if ended else self.segment[-int(self.STOP_KEEP_S * 1000 / CHUNK_MS):]
        self._reset_segment()
        self.segment = keep
        # On a slow computer pieces would pile up; the newest words matter, not all of them.
        if not self.piece_waiting:
            self.piece_waiting = True
            self.work.put(("stop?", audio, self.turn))

    def _maybe_stop(self, audio, turn: int) -> None:
        self.piece_waiting = False
        if not self.speaking or turn != self.turn or self.recognizer is None:
            return
        for text in self.recognizer.in_each_language(audio):
            if self.speaking and turn == self.turn and said_stop(text, self.saying, self.variants):
                self.interrupt("voice", text)
                return

    def interrupt(self, by: str, text: str = "") -> bool:
        """Ends what is being said, because the user wants it: by voice, in the app, or by holding to talk."""
        if not self.speaking or self.stopped:
            return False
        self.stopped = True
        self.voice.stop()
        emit("interrupted", by=by, text=text)
        return True

    # An agent's question: spoken, then the next thing said is the answer. Runs on the speaking thread.
    def ask(self, ask_id: str, text: str, lang: str, seconds: float, language: str | None) -> None:
        self.answer = {"id": ask_id, "language": language}
        if text.strip() and ask_id not in self.cancelled:
            self.say(text, lang, 0)
        if ask_id in self.cancelled:
            self.cancelled.discard(ask_id)
            self._answered("", lang, "cancelled")
        elif self.muted or self.ptt:
            self._answered("", lang, "muted" if self.muted else "interrupted")
        elif self.stopped and text.strip():
            self._answered("", lang, "stopped")
        elif self.answer:
            self.set_mode("answer", seconds + 0.4)

    def cancel_ask(self, ask_id: str) -> None:
        self.voice.stop()
        if self.answer and self.answer["id"] == ask_id and self.mode in ("answer", "hold"):
            self._answered("", "en", "cancelled")
        else:
            self.cancelled.add(ask_id)

    def _answered(self, text: str, lang: str, reason: str, whose: dict | None = None) -> None:
        answer, self.answer = self.answer, None
        if answer is None:
            return
        self._reset_segment()
        if not self.muted and not self.ptt:
            self.set_mode("wake")
        emit("answer", id=answer["id"], text=text, lang=lang, reason=reason, **(whose or {}))

    def ptt_start(self) -> None:
        # Whoever holds the button wants to be heard, so Jarvis stops talking.
        self.interrupt("ptt")
        self.end_enrol("interrupted")
        # And speaks to Jarvis, not to the agent that asked.
        if self.mode in ("answer", "hold"):
            self._answered("", "en", "interrupted")
        self.ptt = True
        self.ptt_audio = []
        self._reset_segment()
        emit("listening", mode="ptt")

    def ptt_stop(self) -> None:
        if not self.ptt:
            return
        self.ptt = False
        audio = self.ptt_audio
        self.ptt_audio = []
        if audio:
            self.work.put(("command", self.np.concatenate(audio), "ptt"))
        else:
            self.set_mode("wake")

    # Runs on the worker thread: everything that takes time.
    def handle(self, kind: str, audio, mode) -> None:
        if kind == "stop?":
            return self._maybe_stop(audio, mode)
        rec = self.recognizer
        if rec is None:
            return
        np = self.np
        started = time.perf_counter()
        audio_ms = int(len(audio) * 1000 / SAMPLE_RATE)
        if mode == "enrol":
            return self._learn(audio)
        if mode == "answer":
            asked = self.answer
            if asked is None:
                return  # called off while it was being said
            text, lang = rec.transcribe(audio, beam=self.args.beam, lang=asked["language"])
            if self.answer is not asked:
                return
            if text.strip():
                # Said to an agent, the words are checked like a command: the daemon labels what is not surely the owner's.
                self._answered(text.strip(), script_language(text, lang), "answered", self._judge(audio))
            elif time.monotonic() < self.mode_until:
                self.mode = "answer"  # a cough or a door: keep listening for the rest of the time
            else:
                self._answered("", lang, "silence")
            return
        if kind == "command" or mode in ("command", "followup"):
            text, lang = rec.transcribe(audio, beam=self.args.beam, names=self.names)
            if self.args.debug:
                emit("heard", text=text, lang=lang, ms=int((time.perf_counter() - started) * 1000), audio_ms=audio_ms)
            if mode == "followup" and not text:
                return
            if mode == "command" or kind == "command":
                found, rest = find_wake(text, self.variants)
                text = rest if found else text
            self._final(text, lang, started, audio_ms, audio)
            return
        # Listening for the wake word. A short utterance is transcribed once, whole; a long one
        # is checked on its start (and end) first, so conversations in the room cost little.
        # The names are a hint only once the wake word is there: they must not help anything become it.
        if len(audio) <= SAMPLE_RATE * self.SHORT_S:
            text, lang = rec.transcribe(audio, beam=self.args.beam, names=self.names, meant=lambda heard: find_wake(heard, self.variants)[0])
            if self.args.debug:
                emit("heard", text=text, lang=lang, ms=int((time.perf_counter() - started) * 1000), audio_ms=audio_ms)
            found, rest = find_wake(text, self.variants)
            if not found:
                return
            emit("wake", text=text)
        else:
            peek = audio[: int(SAMPLE_RATE * self.WAKE_PEEK_S)]
            text, lang = rec.transcribe(peek, beam=1)
            found, rest = find_wake(text, self.variants)
            if not found:
                tail_text, _ = rec.transcribe(audio[-int(SAMPLE_RATE * 2):], beam=1, lang=lang)
                found, _ = find_wake(tail_text, self.variants)
            if self.args.debug:
                emit("heard", text=text, lang=lang, ms=int((time.perf_counter() - started) * 1000), audio_ms=audio_ms)
            if not found:
                return
            emit("wake", text=text)
            if rest:
                emit("partial", text=rest, lang=lang)
            text, lang = rec.transcribe(audio, beam=self.args.beam, lang=lang, names=self.names)
            _found, rest = find_wake(text, self.variants)
        if rest and len(normalise(rest)) >= 1:
            self._final(rest, script_language(rest, lang), started, audio_ms, audio)
        else:
            # Only the name: wait for the command, and let them hear that it is waiting.
            self.cue("wake")
            self.set_mode("command", self.args.command_seconds)

    def _final(self, text: str, lang: str, started: float, audio_ms: int, audio) -> None:
        ms = int((time.perf_counter() - started) * 1000)
        text = text.strip()
        if text:
            self.cue("end")
            emit("final", text=text, lang=script_language(text, lang), ms=ms, audio_ms=audio_ms, **self._whose(audio))
        self.set_mode("wake")

    def say(self, text: str, lang: str, listen: float | None = None, say_id: str | None = None, confirm: float = 0) -> None:
        self.turn += 1
        self.saying = text
        self.stopped = False
        self.speaking = True
        emit("speaking", text=text, lang=lang)
        try:
            engine = self.voice.speak(text, lang)
        finally:
            self.speaking = False
            self.deaf_until = time.monotonic() + 0.4
            if confirm > 0:
                self.confirm_until = time.monotonic() + confirm
        instead = getattr(self.voice, "instead", None)
        emit("spoken", engine=engine, **({"id": say_id} if say_id else {}), **({"stopped": True} if self.stopped else {}), **({"instead": instead} if instead else {}))
        # After a reply the next words need no wake word for a few seconds; a question asks for longer.
        # listen 0 is an agent speaking: what is said next was not said to Jarvis.
        seconds = self.args.followup_seconds if listen is None else listen
        if seconds > 0 and not self.muted and not self.ptt and self.answer is None:
            self.set_mode("followup", seconds)

    def worker(self) -> None:
        """Turns speech into text, one utterance after another."""
        self._run(self.work)

    def speaker(self) -> None:
        """Speaks, one text after another."""
        self._run(self.out)

    def _run(self, items: queue.Queue) -> None:
        while True:
            item = items.get()
            try:
                if item is None:
                    return
                if item[0] == "say":
                    if item[4] and item[4] in self.cancelled:
                        self.cancelled.discard(item[4])
                    else:
                        self.say(*item[1:])
                elif item[0] == "voice":
                    # In turn with what is said, so no reply changes its voice half way.
                    self.voice.use(**speech_settings(item[1]))
                    threading.Thread(target=self.voice.preload, daemon=True).start()
                elif item[0] == "ask":
                    self.ask(*item[1:])
                else:
                    self.handle(*item)
            except Exception as err:  # noqa: BLE001 - one bad utterance must not end the service
                emit("error", message=str(err))
                self._answered("", "en", "error")
                self.set_mode("wake")
            finally:
                items.task_done()


# ---------------------------------------------------------------- microphone


def make_sample(voice: Voice, msg: dict) -> None:
    """The "sample" command, in a thread of its own: a voice may have to be loaded, and she goes on listening meanwhile."""
    error = ""
    try:
        how = speech_settings(msg)
        voice.sample(str(msg.get("voice", "")), str(msg.get("text", "")), "bg" if msg.get("lang") == "bg" else "en", str(msg.get("out", "")), how["rate"], how["volume"])
    except Exception as err:  # noqa: BLE001 - told to whoever asked
        error = str(err) or type(err).__name__
    emit("sample", id=str(msg.get("id", "")), error=error)


def list_mics() -> list[dict]:
    import sounddevice as sd

    try:
        default_in = sd.query_devices(kind="input")["index"]
    except Exception:  # noqa: BLE001 - no input device at all
        default_in = -1
    hostapis = sd.query_hostapis()
    out = []
    for index, dev in enumerate(sd.query_devices()):
        if dev["max_input_channels"] < 1:
            continue
        # The same microphone is listed once per Windows audio system; MME's copy is enough.
        if hostapis[dev["hostapi"]]["name"] != "MME" or dev["name"] == "Microsoft Sound Mapper - Input":
            continue
        out.append({"index": index, "name": dev["name"], "default": index == default_in})
    return out


class Microphone:
    """Opens the input device at 16 kHz mono; a device that will not do 16 kHz is resampled."""

    def __init__(self, device: str, on_chunk):
        self.device = device
        self.on_chunk = on_chunk
        self.stream = None
        self.name = ""
        self.buffer = None

    def _device_index(self):
        if not self.device or self.device == "default":
            return None
        if self.device.isdigit():
            return int(self.device)
        for mic in list_mics():
            if self.device.lower() in mic["name"].lower():
                return mic["index"]
        return None

    def open(self) -> None:
        import numpy as np
        import sounddevice as sd

        index = self._device_index()
        info = sd.query_devices(index, "input")
        self.name = info["name"]
        rate = SAMPLE_RATE
        try:
            sd.check_input_settings(device=index, samplerate=SAMPLE_RATE, channels=1, dtype="float32")
        except Exception:  # noqa: BLE001
            rate = int(info["default_samplerate"])
        self.buffer = np.zeros(0, dtype=np.float32)

        def callback(indata, _frames, _time, _status):
            data = indata[:, 0].astype(np.float32)
            if rate != SAMPLE_RATE:
                n = int(len(data) * SAMPLE_RATE / rate)
                data = np.interp(np.linspace(0, len(data) - 1, n), np.arange(len(data)), data).astype(np.float32)
            self.buffer = np.concatenate([self.buffer, data])
            while len(self.buffer) >= CHUNK:
                self.on_chunk(self.buffer[:CHUNK].copy())
                self.buffer = self.buffer[CHUNK:]

        self.stream = sd.InputStream(device=index, samplerate=rate, channels=1, dtype="float32",
                                     blocksize=int(CHUNK * rate / SAMPLE_RATE), callback=callback)
        self.stream.start()

    def close(self) -> None:
        if self.stream is not None:
            try:
                self.stream.stop()
                self.stream.close()
            finally:
                self.stream = None


# ---------------------------------------------------------------- main


def read_wav(path: str):
    import numpy as np
    import soundfile as sf

    audio, rate = sf.read(path, dtype="float32", always_2d=True)
    audio = audio.mean(axis=1)
    if rate != SAMPLE_RATE:
        n = int(len(audio) * SAMPLE_RATE / rate)
        audio = np.interp(np.linspace(0, len(audio) - 1, n), np.arange(len(audio)), audio).astype(np.float32)
    return audio


def parse_args(argv=None):
    p = argparse.ArgumentParser(description="The speech service of Switchyard's voice assistant")
    p.add_argument("--models-dir", default=os.path.join(os.path.expanduser("~"), ".switchyard", "voice", "models"))
    p.add_argument("--model", default="large-v3-turbo", choices=[*sorted(MODELS), GOVOR])
    p.add_argument("--device", default="auto", choices=["auto", "cuda", "cpu"])
    p.add_argument("--languages", default="bg,en")
    p.add_argument("--compute", default="", help="CTranslate2 compute type on the GPU (default int8_float16)")
    p.add_argument("--wake", default="catalina", help="the wake word, or several separated by commas")
    p.add_argument("--mic", default="default", help="device index or part of its name")
    p.add_argument("--tts", default="piper", choices=["piper", "edge", "windows", "off"])
    p.add_argument("--tts-bg", default="", choices=["", "piper", "edge", "windows"], help="the engine for Bulgarian, when it is not --tts")
    p.add_argument("--tts-en", default="", choices=["", "piper", "edge", "windows"], help="the engine for English, when it is not --tts")
    p.add_argument("--piper-bg", default="bg_BG-dimitar-medium")
    p.add_argument("--piper-en", default="en_US-amy-medium")
    p.add_argument("--voice-bg", default="bg-BG-KalinaNeural")
    p.add_argument("--voice-en", default="en-US-AvaNeural")
    p.add_argument("--rate", type=int, default=0, help="speed in percent of the voice's own, -50 to 100")
    p.add_argument("--pitch", type=int, default=0, help="Hz above or below the voice's own, -50 to 50 (Edge's voices only)")
    p.add_argument("--volume", type=int, default=100, help="loudness, 0 to 100")
    p.add_argument("--end-silence-ms", type=int, default=700)
    p.add_argument("--max-seconds", type=int, default=20)
    p.add_argument("--command-seconds", type=float, default=8)
    p.add_argument("--followup-seconds", type=float, default=6)
    p.add_argument("--muted", action="store_true")
    p.add_argument("--no-chimes", dest="chimes", action="store_false", help="no sound when the wake word is heard and when listening ends")
    p.add_argument("--owner-check", action="store_true", help="say with each command whether it was the owner's voice")
    p.add_argument("--no-interrupt", dest="interrupt", action="store_false", help="do not listen for \"stop\" while speaking")
    p.add_argument("--beam", type=int, default=1, help="beam size; 1 is fastest, 5 a little more accurate")
    p.add_argument("--debug", action="store_true", help="also report speech that held no wake word")
    p.add_argument("--download", action="store_true")
    p.add_argument("--download-speaker", action="store_true")
    p.add_argument("--download-voice", metavar="NAME", help="fetch one voice, then exit")
    p.add_argument("--download-model", choices=[*sorted(MODELS), GOVOR], help="fetch one speech model, then exit")
    p.add_argument("--list-mics", action="store_true")
    p.add_argument("--check-gpu", action="store_true", help="say whether the GPU can be used, then exit")
    p.add_argument("--test-file", nargs="+")
    p.add_argument("--say", help="speak this text and exit")
    p.add_argument("--lang", help="language of --say (bg or en); guessed from the script when left out")
    p.add_argument("--out", help="with --say: write a WAV file instead of playing")
    return p.parse_args(argv)


def main(argv=None) -> int:
    for stream in (sys.stdout, sys.stdin):
        stream.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]
    args = parse_args(argv)
    if args.list_mics:
        emit("mics", devices=list_mics())
        return 0
    if args.download_speaker:
        owner = owner_check(args)
        if owner is None:
            return 5
        import speaker_id

        try:
            speaker_id.download(args.models_dir)
        except Exception as err:  # noqa: BLE001
            emit("error", message=f"The voice check's model could not be downloaded: {err}")
            return 5
        emit("progress", stage="done", model=speaker_id.MODEL_FILE, size=speaker_id.MODEL_BYTES)
        return 0
    if args.download_voice:
        try:
            download_voices(args.models_dir, [args.download_voice])
        except Exception as err:  # noqa: BLE001
            emit("error", message=f"The voice could not be downloaded: {err}")
            return 5
        emit("progress", stage="done", model=args.download_voice)
        return 0
    if args.download_model:
        try:
            if not model_ready(args.models_dir, args.download_model):
                download(args.models_dir, args.download_model)
        except Exception as err:  # noqa: BLE001
            emit("error", message=f"The speech model could not be downloaded: {err}")
            return 5
        emit("progress", stage="done", model=args.download_model)
        return 0
    if args.download:
        if not model_ready(args.models_dir, args.model):
            download(args.models_dir, args.model)
        download_voices(args.models_dir, [args.piper_bg, args.piper_en])
        emit("progress", stage="done", model=args.model, size=folder_size(args.models_dir))
        return 0

    if args.check_gpu:
        add_cuda_dirs()
        try:
            import ctranslate2

            devices = ctranslate2.get_cuda_device_count()
        except Exception:  # noqa: BLE001
            devices = 0
        emit("gpu", devices=devices, problem=gpu_problem() if devices else "no NVIDIA GPU was found")
        return 0
    if args.say is not None:
        voice = Voice(models_dir=args.models_dir, **speech_settings(vars(args)))
        voice.out_file = args.out
        started = time.perf_counter()
        engine = voice.speak(args.say, args.lang or script_language(args.say, "en"))
        emit("spoken", engine=engine, ms=int((time.perf_counter() - started) * 1000))
        return 0 if engine else 4

    add_cuda_dirs()
    languages = [lang.strip() for lang in args.languages.split(",") if lang.strip()] or ["bg", "en"]
    voice = Voice(models_dir=args.models_dir, **{**speech_settings(vars(args)), **({"engine": "off"} if args.test_file else {})})
    try:
        recognizer = GovorRecognizer(args.models_dir, languages) if args.model == GOVOR else Recognizer(args.models_dir, args.model, args.device, languages, args.compute)
    except Exception as err:  # noqa: BLE001
        emit("error", message=str(err), fatal=True)
        return 2
    listener = Listener(args, recognizer, voice)
    threading.Thread(target=listener.worker, daemon=True).start()
    threading.Thread(target=listener.speaker, daemon=True).start()

    if args.test_file:
        return run_files(args, listener, recognizer)

    mic = Microphone(args.mic, listener.feed)
    if not args.muted:
        try:
            mic.open()
        except Exception as err:  # noqa: BLE001
            emit("error", message=f"The microphone could not be opened: {err}", fatal=True)
            return 3
    emit("ready", device=recognizer.device, compute=recognizer.compute, model=args.model, mic=mic.name,
         tts=args.tts, load_ms=recognizer.load_ms, languages=languages, gpu_note=recognizer.gpu_note, muted=args.muted)
    if not args.muted:
        listener.set_mode("wake")
    threading.Thread(target=voice.preload, daemon=True).start()

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line) if line.startswith("{") else {"cmd": line}
        except json.JSONDecodeError:
            emit("error", message=f"not a command: {line[:80]}")
            continue
        cmd = msg.get("cmd")
        if cmd == "shutdown":
            break
        if cmd == "mute":
            listener.muted = True
            listener.ptt = False
            listener._answered("", "en", "muted")
            listener.end_enrol("muted")
            mic.close()  # the microphone is really closed, not just ignored
            emit("muted")
        elif cmd == "unmute":
            try:
                if mic.stream is None:
                    mic.open()
                listener.muted = False
                emit("unmuted", mic=mic.name)
                listener.set_mode("wake")
            except Exception as err:  # noqa: BLE001
                emit("error", message=f"The microphone could not be opened: {err}")
        elif cmd == "speak":
            listen = msg.get("listen")
            listener.out.put(("say", str(msg.get("text", "")), str(msg.get("lang", "en")), float(listen) if isinstance(listen, (int, float)) else None, str(msg["id"]) if msg.get("id") else None, float(msg["confirm"]) if isinstance(msg.get("confirm"), (int, float)) else 0))
        elif cmd == "ask":
            listener.out.put(("ask", str(msg.get("id", "")), str(msg.get("text", "")), str(msg.get("lang", "en")), float(msg.get("seconds", 10)), msg.get("language") if msg.get("language") in ("bg", "en") else None))
        elif cmd == "cancel_ask":
            listener.cancel_ask(str(msg.get("id", "")))
        elif cmd == "stop_speaking":
            listener.interrupt("app")
        elif cmd == "voice":
            listener.out.put(("voice", msg))
        elif cmd == "sample":
            threading.Thread(target=make_sample, args=(voice, msg), daemon=True).start()
        elif cmd == "names":
            names = msg.get("names")
            listener.names = [str(name)[:60] for name in names[:40]] if isinstance(names, list) else []
        elif cmd == "enrol":
            listener.enrol()
        elif cmd == "cancel_enrol":
            listener.end_enrol("cancelled")
        elif cmd == "ptt_start":
            if mic.stream is None:
                try:
                    mic.open()
                except Exception as err:  # noqa: BLE001
                    emit("error", message=f"The microphone could not be opened: {err}")
                    continue
            listener.ptt_start()
        elif cmd == "ptt_stop":
            listener.ptt_stop()
            if listener.muted:
                mic.close()
        elif cmd == "listen":
            listener.set_mode("followup", float(msg.get("seconds", args.followup_seconds)))
        else:
            emit("error", message=f"unknown command: {cmd}")
    # stdin closed or shutdown: let go of the microphone before anything else.
    mic.close()
    voice.stop()
    listener.work.put(None)
    listener.out.put(None)
    return 0


def run_files(args, listener: Listener, recognizer: Recognizer) -> int:
    """Feeds WAV files through the listener as if they were spoken, each followed by silence."""
    import numpy as np

    emit("ready", device=recognizer.device, compute=recognizer.compute, model=args.model, mic="file",
         tts="off", load_ms=recognizer.load_ms, gpu_note=recognizer.gpu_note)
    silence = np.zeros(SAMPLE_RATE * 2, dtype=np.float32)
    for path in args.test_file:
        emit("log", message=f"file {os.path.basename(path)}")
        audio = np.concatenate([silence[: SAMPLE_RATE // 2], read_wav(path), silence])
        for start in range(0, len(audio) - CHUNK + 1, CHUNK):
            listener.feed(audio[start:start + CHUNK])
        # Each file is finished before the next starts, so the events stay in order. A wake word
        # alone in one file is followed by the command in the next, as when spoken with a pause.
        listener.work.join()
    listener.work.put(None)
    return 0


if __name__ == "__main__":
    sys.exit(main())
