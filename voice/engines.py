"""The voices that are downloaded one by one (packs.json), each made to speak the same way: a sentence,
its language and a speed go in, the sound and its rate come out.

  Glas BG       Bulgarian only, on the processor
  Supertonic 3  both languages, on the processor
  OmniVoice-BG  both languages, on the graphics card (gpu/worker.py)
  GovorBG       both languages, on the graphics card, slow
"""

from __future__ import annotations

import json
import os
import subprocess
import threading

import packs

# What the voices of OmniVoice were made to say once, for it to speak like them. No person's voice is
# copied: they are the made-up women of Glas BG. The sentence stays as it is, for the voice changes with it.
EXAMPLE = "Задачата е готова и всички тестове минаха. Искаш ли да я прегледаш?"

LOAD_S = 300  # a model of 3 GB from a slow disk or on a busy computer, the first time
SENTENCE_S = 60
# GovorBG's voice took 7.4 GB while it loaded. On Windows a program that asks for memory when none is left
# to give out ends, and that may be the user's editor and not this one, so a voice is not begun without room.
ROOM_GB = 9

# All that the process on the graphics card is given of this one's surroundings: what Windows, Linux and the
# card's driver need. It runs code that came with a model, so no token or key somebody keeps there goes along.
KEPT = {"SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "OS", "PATH", "PATHEXT", "TEMP", "TMP", "TMPDIR", "USERPROFILE", "HOME", "HOMEDRIVE", "HOMEPATH",
        "LOCALAPPDATA", "APPDATA", "PROGRAMDATA", "PROGRAMFILES", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "PROCESSOR_IDENTIFIER", "LANG", "LC_ALL",
        "LD_LIBRARY_PATH", "XDG_RUNTIME_DIR", "CUDA_VISIBLE_DEVICES", "CUDA_DEVICE_ORDER"}


def surroundings(**more: str) -> dict[str, str]:
    return {**{name: value for name, value in os.environ.items() if name.upper() in KEPT}, **more}


def room() -> float | None:
    """How many GB programs can still be given, or None when that cannot be told. On Windows that is less than
    the memory that looks free: what was promised to a program counts, used or not."""
    try:
        if os.name == "nt":
            import ctypes

            class Status(ctypes.Structure):
                _fields_ = [("length", ctypes.c_ulong), ("load", ctypes.c_ulong), *((name, ctypes.c_ulonglong) for name in (
                    "memory", "memory_free", "all", "all_free", "address", "address_free", "extended_free"))]

            status = Status(length=ctypes.sizeof(Status))
            return status.all_free / 2**30 if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)) else None
        with open("/proc/meminfo", encoding="ascii") as file:
            lines = dict(line.split(":", 1) for line in file)
        return sum(int(lines[name].split()[0]) for name in ("MemAvailable", "SwapFree")) / 2**20
    except Exception:  # noqa: BLE001 - not knowing is no reason to stay silent
        return None


def gpu_python(models_dir: str) -> str:
    """The Python of the graphics card voices: src/jarvis-voices.ts makes the environment."""
    home = os.path.join(os.path.dirname(os.path.abspath(models_dir)), "venv-gpu")
    return os.path.join(home, "Scripts", "python.exe") if os.name == "nt" else os.path.join(home, "bin", "python")


def even(audio, volume: int = 100):
    """All voices about equally loud: some of them speak at half the level of the others."""
    import numpy as np

    audio = np.asarray(audio, dtype="float32").reshape(-1)
    if not len(audio):
        return audio
    rms = float(np.sqrt((audio**2).mean()))
    peak = float(np.abs(audio).max())
    return audio * (min(0.1 / max(rms, 1e-4), 0.95 / max(peak, 1e-4)) * volume / 100)


class Glas:
    def __init__(self, models_dir: str):
        packs.use_code(models_dir, "glas")
        from bgmtts2 import TTS

        self.tts = TTS(model_dir=os.path.join(packs.folder(models_dir, "glas"), "model"))

    def say(self, text: str, _lang: str, voice: dict, speed: float):
        return self.tts.synth(text, voice=voice["as"], speed=speed), 24_000

    def marked(self, text: str) -> str:
        """The text with its numbers as words and the stressed vowel of each word marked."""
        return self.tts.stress_text(text)

    def close(self) -> None:
        pass


class Supertonic:
    def __init__(self, models_dir: str):
        packs.use_code(models_dir, "supertonic")
        from supertonic import TTS

        self.tts = TTS(model_dir=os.path.join(packs.folder(models_dir, "supertonic"), "model"), auto_download=False)

    def say(self, text: str, lang: str, voice: dict, speed: float):
        # 1.05 is the voice's own speed, and it takes nothing outside 0.7 to 2.
        audio = self.tts.synthesize(text, voice_style=self.tts.get_voice_style(voice_name=voice["as"]), lang=lang, speed=max(0.7, min(2.0, 1.05 * speed)))[0]
        return audio, 44_100

    def close(self) -> None:
        pass


class OnCard:
    """A voice in a process of its own (gpu/worker.py), which ends when this one does: its stdin closes."""

    def __init__(self, models_dir: str, pack: str):
        python = gpu_python(models_dir)
        if not os.path.isfile(python):
            raise RuntimeError("the part for the graphics card is not installed: download the voice again")
        left = room()
        if left is not None and left < ROOM_GB:
            raise RuntimeError(f"it needs {ROOM_GB} GB of free memory to load, and this computer can give only {left:.0f} GB now. Close something large and try again")
        home = packs.folder(models_dir, pack)
        self.pack = pack
        self.glas = Glas(models_dir)
        self.process = subprocess.Popen(
            # -I: nothing but its own environment decides what it imports.
            [python, "-I", os.path.join(os.path.dirname(os.path.abspath(__file__)), "gpu", "worker.py"), pack, os.path.abspath(models_dir)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            # The code that came with a model is copied to where it is imported from: beside the model, not in the user's own folder.
            env=surroundings(HF_HOME=os.path.join(home, "cache")), creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        self._read(LOAD_S)

    def _read(self, limit: float) -> tuple[dict, bytes]:
        """The next answer. A process that does not answer in time is ended, which ends the reading as well."""
        assert self.process.stdout
        late = threading.Timer(limit, self.process.kill)
        late.start()
        try:
            line = self.process.stdout.readline()
            if not line:
                raise RuntimeError("the voice on the graphics card stopped")
            head = json.loads(line)
            if head.get("error"):
                raise RuntimeError(head["error"])
            size = 4 * int(head.get("samples", 0))
            body = self.process.stdout.read(size) if size else b""
            if len(body) != size:
                raise RuntimeError("the voice on the graphics card stopped")
            return head, body
        finally:
            late.cancel()

    @property
    def gone(self) -> bool:
        return self.process.poll() is not None

    def say(self, text: str, lang: str, voice: dict, speed: float):
        import numpy as np

        if lang == "bg":
            text = self.glas.marked(text)
            # OmniVoice-BG was taught with the other of the two accents; GovorBG with none.
            text = text.replace("\u0300", "\u0301" if self.pack == "omnivoice" else "")
        assert self.process.stdin
        self.process.stdin.write((json.dumps({"text": text, "lang": lang, "voice": voice["as"], "steps": voice.get("steps")}) + "\n").encode())
        self.process.stdin.flush()
        head, body = self._read(SENTENCE_S)
        audio = np.frombuffer(body, dtype="<f4")
        if speed != 1:
            from bgmtts2.tts import wsola

            audio = wsola(audio, speed)
        return audio, int(head["rate"])

    def close(self) -> None:
        self.process.kill()


class Engines:
    """The voices in use, each loaded once. A sentence at a time for each of them: one that was cut off
    may still be in the making when the next is asked for."""

    def __init__(self, models_dir: str):
        self.models_dir = models_dir
        self.loaded: dict[str, object] = {}
        self.lock = threading.Lock()

    def ready(self, name: str) -> bool:
        return name in packs.VOICES and packs.ready(self.models_dir, packs.VOICES[name]["pack"])

    def on_card(self, name: str) -> bool:
        return bool(packs.PACKS[packs.VOICES[name]["pack"]].get("gpu"))

    def load(self, name: str):
        """Called with the lock held, or before anything is spoken."""
        pack = packs.VOICES[name]["pack"]
        engine = self.loaded.get(pack)
        if engine is None or getattr(engine, "gone", False):
            if not packs.ready(self.models_dir, pack):
                raise RuntimeError(f"the voice {name} is not downloaded")
            engine = {"glas": Glas, "supertonic": Supertonic}[pack](self.models_dir) if pack in ("glas", "supertonic") else OnCard(self.models_dir, pack)
            self.loaded[pack] = engine
        return engine

    def preload(self, name: str) -> None:
        with self.lock:
            self.load(name)

    def say(self, name: str, text: str, lang: str, rate: int = 0, volume: int = 100):
        with self.lock:
            audio, hz = self.load(name).say(text, lang, packs.VOICES[name], 1 + rate / 100)  # type: ignore[attr-defined]
        if not len(audio.reshape(-1)):
            raise RuntimeError(f"the voice {name} said nothing")
        return even(audio, volume), hz

    def keep(self, names) -> None:
        """Lets go of every voice but these: one on the graphics card holds 2 to 3 GB of its memory."""
        wanted = {packs.VOICES[name]["pack"] for name in names if name in packs.VOICES}
        with self.lock:
            for pack in [pack for pack in self.loaded if pack not in wanted]:
                self.loaded.pop(pack).close()  # type: ignore[attr-defined]


def finish(models_dir: str, pack: str) -> None:
    """What is left to do once the files of a pack are here."""
    if pack != "omnivoice":
        return
    import soundfile as sf

    glas = Glas(models_dir)
    home = os.path.join(packs.folder(models_dir, pack), "voices")
    os.makedirs(home, exist_ok=True)
    for name in sorted({voice["as"] for voice in packs.VOICES.values() if voice["pack"] == pack}):
        sound, rate = glas.say(EXAMPLE, "bg", {"as": name}, 1)
        sf.write(os.path.join(home, f"{name}.wav"), sound, rate)
        with open(os.path.join(home, f"{name}.txt"), "w", encoding="utf-8") as file:
            file.write(glas.marked(EXAMPLE).replace("\u0300", "\u0301"))
