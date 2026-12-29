"""The speech service's own logic, without a microphone, a model or a sound: the audio is made up,
"speech" is simply audio that is not silent, and what is "heard" is set by the test. Run by
jarvis-service.test.ts with the voice's own Python when voice is installed. Prints "ok" at the end."""
import importlib.util
import sys
import threading
import time

import numpy as np

spec = importlib.util.spec_from_file_location("jarvis_voice", sys.argv[1])
jv = importlib.util.module_from_spec(spec)
sys.modules["jarvis_voice"] = jv
spec.loader.exec_module(jv)

events = []
jv.emit = lambda event, **data: events.append((event, data))
# No chime ever reaches the loudspeaker from here: the real one opens a sound device in a thread
# of its own, which is a sound in a test and an error at exit when the test ends first.
played = []
jv.play_chime = played.append
names = lambda: [event for event, _ in events]


def wait(check, what, seconds=30):
    end = time.monotonic() + seconds
    while not check():
        assert time.monotonic() < end, f"timed out: {what}; {events}"
        time.sleep(0.005)


class LoudIsSpeech:
    def reset(self):
        pass

    def __call__(self, chunk):
        return 1.0 if float(np.abs(chunk).max()) > 0.1 else 0.0


class Heard:
    text = ""

    def transcribe(self, audio, beam=1, lang=None, max_length=224, names=None, **_more):
        self.names = names
        return self.text, lang or "en"

    def in_each_language(self, audio, max_length=48):
        return ["", self.text]


class Speaking:
    """A voice that goes on until it is stopped."""

    def __init__(self):
        self.end = threading.Event()

    def speak(self, text, lang):
        self.end.wait(60)
        self.end.clear()
        return "fake"

    def stop(self):
        self.end.set()


jv.Vad = LoudIsSpeech


def listener(*args):
    events.clear()
    made = jv.Listener(jv.parse_args(list(args)), Heard(), Speaking())
    for loop in (made.worker, made.speaker):
        threading.Thread(target=loop, daemon=True).start()
    return made


def feed(lst, loud, seconds):
    for _ in range(int(seconds * 1000 / jv.CHUNK_MS)):
        lst.feed(np.full(jv.CHUNK, 0.5 if loud else 0.0, dtype=np.float32))


def say(lst, text, listen=None, say_id=None):
    before = names().count("speaking")
    lst.out.put(("say", text, "en", listen, say_id))
    wait(lambda: names().count("speaking") > before and lst.speaking, "speaking")


# ---- which words stop it
variants = jv.wake_variants("jarvis")
reply = "Two tasks are running: the invoice export and the checkout rewrite."
for heard in ["Stop.", "спри", "Jarvis, stop!", "Тихо!", "Стоп, моля", "Stop it", "the invoice stop export", "Джарвис, спри", "Спи.", "Ти го.", "Стида."]:
    assert jv.said_stop(heard, reply, variants), heard
for heard in ["", "Two tasks are running", "the invoice export", "task is running the in voice", "Jarvis", "what about the other one", "stop the music in the kitchen", "ти го invoice", "yes", "да", "Топ!", "Shop", "Step"]:
    assert not jv.said_stop(heard, reply, variants), heard
# Jarvis saying the word itself does not stop it, nor does something Whisper made of it; the name does.
for own, heard in [("Stop the invoice export?", "Stop the invoice export"), ("Stop the invoice export?", "stop"), ("I stopped the export.", "stop"), ("Да спра ли експорта?", "спра"), ("Спрях я.", "спря"), ("Three are running.", "Spree"), ("The shop is done.", "Stop."), ("The shop is done.", "Топ!")]:
    assert not jv.said_stop(heard, own, variants), (own, heard)
assert jv.said_stop("Спри.", "Three are running.", variants)
assert jv.said_stop("Jarvis, stop", "Stop the invoice export?", variants)
assert jv.said_stop("export Джарвис спри", "Да спра ли експорта?", variants)

# ---- the names she answers to: as written, in the other alphabet, and as they are misheard
hers = jv.wake_variants("catalina")
for heard, rest in [("Catalina, what is running?", "what is running"), ("Каталина, какво работи?", "какво работи"), ("Катлина спри", "спри"), ("Хей, Каталена, колко е часът", "колко е часът"),
                    ("Cattalina, stop", "stop"), ("Kathalina what needs me", "what needs me"), ("Cata Lina, what is running", "what is running"), ("What is running, Catalina?", "What is running"), ("Кателина", "")]:
    found, left = jv.find_wake(heard, hers)
    assert found and jv.normalise(left) == jv.normalise(rest), (heard, left)
# Other people's names, and words that only begin like hers.
for heard in ["Jarvis, what is running?", "Катерина, ела тук", "Katerina is here", "Каролина", "the catalog is ready", "отвори каталога", "Catalonia is nice", "a Catalan song", "Екатерина", "", "cat"]:
    assert not jv.find_wake(heard, hers)[0], heard
# Whoever is called one of those names answers to it.
assert jv.find_wake("Катерина, какво работи", jv.wake_variants("Katerina"))[0]
# One who kept the old wake word, alone or beside the new one.
assert jv.find_wake("Джарвиз, спри", variants)[0] and not jv.find_wake("Каталина, спри", variants)[0]
both = jv.wake_variants("catalina, jarvis")
assert jv.find_wake("Джарвис, спри", both)[0] and jv.find_wake("Каталина, спри", both)[0]
# A name nobody planned for works in both alphabets, and one of two words is one name.
for wake, latin, cyrillic in [("Luna", "luna", "луна"), ("Мила", "mila", "мила"), ("Friday", "friday", "фридай"), ("Maya", "maya", "мая"), ("Жожо", "zhozho", "жожо"), ("Mary", "mary", "мари"), ("Alice", "alice", "алисе"), ("Jenny", "jenny", "джени"), ("Sofia", "sofia", "софия")]:
    made = jv.wake_variants(wake)
    assert latin in made and cyrillic in made, (wake, made)
assert jv.find_wake("Mary Ann, stop the export", jv.wake_variants("Mary Ann")) == (True, "stop the export")
assert jv.said_stop("Mary Ann, stop", "Two tasks are running.", jv.wake_variants("Mary Ann"))
assert jv.find_wake("Hey Catalina, stop", jv.wake_variants("hey catalina"))[0]
assert jv.wake_variants(" , ") == hers

# ---- "stop" while it speaks: heard, and it listens on for what the user wants instead
lst = listener()
say(lst, reply)
lst.recognizer.text = "Stop!"
feed(lst, True, 0.5)
feed(lst, False, 0.4)
wait(lambda: "spoken" in names(), "stopped")
assert ("interrupted", {"by": "voice", "text": "Stop!"}) in events, events
assert events[names().index("spoken")][1] == {"engine": "fake", "stopped": True}
wait(lambda: lst.mode == "followup", "listening on")
assert "final" not in names() and "wake" not in names()

# ---- its own voice, going on without a pause, does not stop it, and is never a command
lst = listener()
lst.recognizer.text = "Catalina is running the invoice export"
say(lst, "Catalina is running the invoice export and more")
feed(lst, True, 6)
wait(lambda: lst.work.empty() and not lst.piece_waiting, "heard")
assert lst.speaking and "interrupted" not in names()
# The user's word inside that stream does.
lst.recognizer.text = "invoice export стоп"
feed(lst, True, 2)
wait(lambda: "interrupted" in names(), "stopped inside its own voice")
assert not [name for name in names() if name in ("final", "wake", "answer")]

# ---- pieces do not pile up when the computer is slow
lst = listener()
say(lst, reply)
gate = threading.Event()
lst.recognizer.in_each_language = lambda audio, **_: (gate.wait(60), [""])[1]
feed(lst, True, 12)
assert lst.work.qsize() <= 1, lst.work.qsize()
gate.set()
lst.interrupt("app")

# ---- turned off, it hears nothing while it speaks
lst = listener("--no-interrupt")
say(lst, reply)
lst.recognizer.text = "stop"
feed(lst, True, 0.5)
feed(lst, False, 0.5)
assert lst.work.empty() and lst.speaking
# The app's Stop still works, once, and only while something is said.
assert lst.interrupt("app") and not lst.interrupt("app")
wait(lambda: "spoken" in names(), "stopped from the app")
assert names().count("interrupted") == 1
assert not lst.interrupt("app")

# ---- holding the talk button stops it too, and what follows is the command
lst = listener()
say(lst, reply)
lst.ptt_start()
wait(lambda: "spoken" in names(), "stopped by the button")
assert lst.ptt and lst.mode != "followup", lst.mode
lst.recognizer.text = "what is running"
feed(lst, True, 1)
lst.ptt_stop()
wait(lambda: "final" in names(), "the command")

# ---- an agent's question that was stopped is not listened for
lst = listener()
lst.out.put(("ask", "q1", "Which colour?", "en", 5, None))
wait(lambda: lst.speaking, "the question")
lst.interrupt("voice", "stop")
wait(lambda: "answer" in names(), "the answer")
assert [data for event, data in events if event == "answer"] == [{"id": "q1", "text": "", "lang": "en", "reason": "stopped"}]
# An agent's words that were stopped say so, and nothing is listened for after them.
lst = listener()
say(lst, "The build is done", 0, "a1")
lst.interrupt("app")
wait(lambda: "spoken" in names(), "stopped")
assert events[names().index("spoken")][1] == {"engine": "fake", "id": "a1", "stopped": True} and lst.mode == "wake"

# ---- the chimes: made here, short, quiet, without a click; one when it waits, one when it is done
played.clear()
for kind in ("wake", "end"):
    sound = jv.chime(kind)
    assert 0.1 < len(sound) / jv.CHIME_RATE < 0.3 and 0.02 < float(np.abs(sound).max()) < 0.2
    assert abs(float(sound[0])) < 0.001 and abs(float(sound[-1])) < 0.001
assert not np.allclose(jv.chime("wake"), jv.chime("end"))


def hear(lst, text):
    lst.recognizer.text = text
    feed(lst, True, 1)
    feed(lst, False, 1)
    wait(lambda: lst.work.unfinished_tasks == 0, "heard")


lst = listener()
hear(lst, "Catalina")
assert played == ["wake"] and lst.mode == "command", (played, lst.mode)
hear(lst, "what is running")
assert played == ["wake", "end"] and "final" in names()
hear(lst, "someone else is talking")  # not to Jarvis: nothing is heard of it
assert played == ["wake", "end"]
hear(lst, "Catalina")
lst.mode_until = time.monotonic() - 1
feed(lst, False, 0.1)
assert played == ["wake", "end", "wake", "end"] and lst.mode == "wake"
played.clear()
lst = listener("--no-chimes")
hear(lst, "Catalina, what is running?")
assert "final" in names() and not played

# ---- names: the hint may choose a spelling, never add a word
expected = ["Switchyard", "Claude", "Codex", "Cursor", "storefront", "billing-api"]
for plain, hinted, result in [
    ("ask cloud to fix the store front", "Ask Claude to fix the storefront", "ask Claude to fix the storefront"),
    ("Спри задачата в билинг апи.", "Спри задачата в billing-api.", "Спри задачата в billing-api."),
    ("кажи на кодекс да почне", "кажи на Codex да почне", "кажи на Codex да почне"),
    # A name where something else was said, or where nothing was.
    ("what is the weather like", "what is the storefront like", "what is the weather like"),
    ("буря ли идва", "Cursor ли идва", "буря ли идва"),
    ("good morning", "good morning Claude", "good morning"),
    ("да", "Switchyard, Claude, Codex, Cursor", "да"),
    # Words that are not names stay as they were heard without the hint.
    ("call the dentist tomorrow", "Call a dentist today", "call the dentist tomorrow"),
    ("tell cloud nothing", "ask Claude nothing", "tell Claude nothing"),
]:
    assert jv.with_names(plain, hinted, expected) == result, (plain, jv.with_names(plain, hinted, expected))
lst = listener("--no-chimes")
lst.names = expected
hear(lst, "Catalina")
hear(lst, "what is running")
assert lst.recognizer.names == expected

# ---- sentence by sentence: the first is heard while the later ones are still being made
assert jv.sentences("One. Two!  Three?\nFour") == ["One.", "Two!", "Three?", "Four"]
assert jv.sentences("Има 2 задачи, т.е. малко. Готово.") == ["Има 2 задачи, т.е. малко.", "Готово."]
assert jv.sentences("1. First thing. 2. Second.") == ["1. First thing.", "2. Second."]
assert jv.sentences("It took 3.5 s") == ["It took 3.5 s"] and jv.sentences(" ... ") == []

heard_sound = []


class Loudspeaker:
    """Plays at once, and notes what was played."""

    def __init__(self, rate, channels):
        self.rate, self.closed = rate, None
        speakers.append(self)

    def play(self, audio, stop):
        heard_sound.append(float(audio[0]))
        played_at.append(time.monotonic())
        return not stop.wait(play_seconds)

    def close(self, at_once=False):
        self.closed = "at once" if at_once else "after"


speakers, played_at, play_seconds = [], [], 0.02
jv.Player = Loudspeaker


def voice_with(make):
    events.clear()
    for one in (heard_sound, speakers, played_at):
        one.clear()
    made = jv.Voice("edge", {}, {}, "")
    made._edge = lambda part, lang: make(part)
    made._piper = lambda part, lang: (np.full(2400, 0.9, np.float32), 24_000)
    made._sapi = lambda part, lang: events.append(("sapi", part))
    return made


def slow(part):
    time.sleep(0.15)
    return np.full(2400, int(part[0]) / 10, np.float32), 24_000


voice = voice_with(slow)
began = time.monotonic()
assert voice.speak("1 one. 2 two. 3 three.", "en") == "edge"
assert [round(x, 1) for x in heard_sound] == [0.1, 0.2, 0.3], heard_sound
assert played_at[0] - began < 0.3 < 0.4 < played_at[2] - began, "the first sentence waited for the rest"
assert names() == ["loudness"] * 3 and events[0][1] == {"levels": "99", "step_ms": 50}, events
assert len(speakers) == 1 and speakers[0].closed == "after"

# Stopped in the middle: nothing more is played, and nothing more is made.
play_seconds = 5
asked = []
voice = voice_with(lambda part: (asked.append(part), slow(part))[1])
threading.Timer(0.3, voice.stop).start()
began = time.monotonic()
voice.speak("1 one. 2 two. 3 three. 4 four. 5 five. 6 six.", "en")
assert time.monotonic() - began < 1 and len(heard_sound) == 1 and speakers[0].closed == "at once"
time.sleep(0.4)
assert len(asked) <= 4, asked
play_seconds = 0.02


# The online voice fails after the first sentence: the offline one goes on from there.
def breaks(part):
    if part.startswith("2"):
        raise RuntimeError("offline")
    return slow(part)


voice = voice_with(breaks)
assert voice.speak("1 one. 2 two. 3 three.", "en") == "piper"
assert [round(x, 1) for x in heard_sound] == [0.1, 0.9, 0.9], heard_sound

# ---- how she speaks: an engine and a voice for each language, her speed, pitch and loudness
args = jv.parse_args(["--tts", "piper", "--tts-bg", "edge", "--voice-bg", "bg-BG-KalinaNeural", "--piper-en", "en_US-amy-medium", "--rate=-20", "--pitch=15", "--volume", "80"])
settings = jv.speech_settings(vars(args))
assert settings == {"engine": "piper", "engines": {"bg": "edge", "en": ""}, "voices": {"bg": "bg-BG-KalinaNeural", "en": "en-US-AvaNeural"},
                    "piper_voices": {"bg": "bg_BG-dimitar-medium", "en": "en_US-amy-medium"}, "rate": -20, "pitch": 15, "volume": 80}, settings
# What a command should not hold is as if it were not there.
odd = jv.speech_settings({"tts": "loud", "tts_bg": 3, "voice_en": "../x", "piper_en": None, "rate": 900, "pitch": float("nan"), "volume": "5"})
assert odd == {**jv.speech_settings({}), "rate": 100}, odd
voice = voice_with(slow)
voice.use(**settings)
assert voice.speak("1 едно.", "bg") == "edge" and voice.speak("1 one.", "en") == "piper"
voice.use(**{**settings, "engine": "off"})
assert voice.speak("1 едно.", "bg") == "" and voice.speak("1 one.", "en") == ""


class Edge:
    """Notes what the online voice is asked for, and sends nothing anywhere."""

    asked = []

    def __init__(self, text, voice, **how):
        self.asked.append((text, voice, how))

    async def stream(self):
        raise RuntimeError("no network in a test")
        yield


sys.modules["edge_tts"] = type(sys)("edge_tts")
sys.modules["edge_tts"].Communicate = Edge
real = jv.Voice("edge", {}, {}, "")
real.use(**settings)
try:
    real._edge("Здравей.", "bg")
except RuntimeError:
    pass
# Asked a second time before another voice stands in: it leaves a sentence without an answer now and then.
assert Edge.asked == [("Здравей.", "bg-BG-KalinaNeural", {"rate": "-20%", "pitch": "+15Hz", "volume": "-20%"})] * 2, Edge.asked


class Dawdling(Edge):
    """As the service is on a bad day: it says that it is at it, and never sends a sound."""

    async def stream(self):
        import asyncio

        while True:
            await asyncio.sleep(0.01)
            yield {"type": "SentenceBoundary"}


sys.modules["edge_tts"].Communicate = Dawdling
late = jv.Voice("edge", {}, {}, "")
late.use(**settings)
late.EDGE_FIRST_S = 0.05
began = time.monotonic()
late._piper = lambda text, lang: (np.zeros(2400, np.float32), 24_000)
Edge.asked.clear()
assert late.speak("Едно.", "bg") == "piper" and late.instead["why"] == "Microsoft's service did not answer in time", late.instead
assert time.monotonic() - began < 5 and len(Edge.asked) == 2, (time.monotonic() - began, Edge.asked)
# The voice that stood in stays for a while, and says so; then the online one is asked again, and at once when the settings change.
assert late.speak("Две.", "bg") == "piper" and len(Edge.asked) == 2 and late.instead["why"] == "Microsoft's service did not answer in time"
late.edge_back_at = 0.0
assert late.speak("Три.", "bg") == "piper" and len(Edge.asked) == 4
late.use(**settings)
assert late.speak("Четири.", "bg") == "piper" and len(Edge.asked) == 6
sys.modules["edge_tts"].Communicate = Edge


class Offline:
    """One of Piper's voices, without its model."""

    config = type("Config", (), {"length_scale": 1.1, "sample_rate": 22_050})

    def synthesize(self, text, how):
        asked.append((round(how.length_scale, 3), how.volume))
        return [type("Chunk", (), {"audio_float_array": np.zeros(10, np.float32)})]


asked = []
real.loaded["en_US-amy-medium"] = Offline()
real._piper("Hello.", "en")
assert asked == [(1.375, 0.8)], asked
# Another voice is chosen: the one that is not used any more is let go of.
real.use(**{**settings, "piper_voices": {"bg": "bg_BG-dimitar-medium", "en": "en_US-kristin-medium"}})
assert real.loaded == {}

# ---- another voice than the chosen one: a woman's before a man's, never one that takes long to load, and it is said
import os
import tempfile

import engines
import packs

with tempfile.TemporaryDirectory() as models:
    os.makedirs(os.path.join(models, "piper"))
    for name in ("bg_BG-dimitar-medium", "en_US-amy-medium"):
        open(os.path.join(models, "piper", f"{name}.onnx"), "w").close()

    def has(pack):
        os.makedirs(packs.folder(models, pack), exist_ok=True)
        with open(os.path.join(packs.folder(models, pack), "ready"), "w") as mark:
            mark.write(packs.version(pack))

    made = jv.Voice("piper", {}, {"bg": "omnivoice-a", "en": "en_US-kristin-medium"}, models)
    assert made._stand_in("bg") == "bg_BG-dimitar-medium" and made._stand_in("en") == "en_US-amy-medium"
    has("omnivoice")
    assert not made.more.ready("omnivoice-a"), "it builds on Glas BG, which is not here"
    has("glas")
    assert made.more.ready("omnivoice-a") and made.more.on_card("omnivoice-a") and not made.more.on_card("glas-2")
    assert made._stand_in("bg") == "glas-2"
    said = []
    made.more.say = lambda name, text, lang, rate, volume: (said.append(name), made_by(name))[1]

    def made_by(name):
        if name == "omnivoice-a":
            raise RuntimeError("no graphics card")
        return np.full(2400, 0.5, np.float32), 24_000

    assert made.speak("Едно. Две.", "bg") == "piper" and "glas-2" in said
    assert made.instead == {"voice": "glas-2", "why": "no graphics card"}, made.instead
    # Said as it should be, there is nothing to tell.
    made.use("piper", {}, {"bg": "glas-3", "en": "en_US-kristin-medium"})
    assert made.speak("Едно.", "bg") == "piper" and made.instead is None and said[-1] == "glas-3"
    # The offline voice a language is set to comes first when the online one does not answer.
    made.use("edge", {}, {"bg": "glas-3", "en": "en_US-kristin-medium"})
    assert made._stand_in("bg") == "glas-3"
    # The man everybody starts with was picked by nobody: a woman who is here comes before him.
    made.use("edge", {}, {"bg": "bg_BG-dimitar-medium", "en": "en_US-amy-medium"})
    assert made._stand_in("bg") == "glas-2" and made._stand_in("en") == "en_US-amy-medium"
    # A listing that changed is not here yet.
    with open(os.path.join(packs.folder(models, "glas"), "ready"), "w") as mark:
        mark.write("older")
    assert not made.more.ready("glas-2")

# Quiet voices and loud ones come out alike, and silence stays silence.
for level in (0.02, 0.4):
    tone = engines.even(level * np.sin(np.arange(24_000) / 20))
    assert abs(float(np.sqrt((tone**2).mean())) - 0.1) < 0.005 and np.abs(tone).max() <= 0.95
assert float(np.abs(engines.even(np.zeros(100))).max()) == 0 and abs(float(np.sqrt((engines.even(np.sin(np.arange(24_000) / 20), 50) ** 2).mean())) - 0.05) < 0.005

# ---- the pack's files: every address names one fixed version, and what is not the listed file is not kept
import hashlib
import http.server
import re
import zipfile

for name, pack in packs.PACKS.items():
    for file in pack["files"]:
        assert re.match(r"https://(huggingface\.co/[\w.-]+/[\w.-]+/resolve/[0-9a-f]{40}/|files\.pythonhosted\.org/packages/|github\.com/AzSumToshko/switchyard/releases/download/voice-models-\d+/)", file["url"]), file
        assert re.fullmatch(r"[0-9a-f]{64}", file["sha256"]) and file["bytes"] > 0 and ".." not in file["path"], file
    assert all(need in packs.PACKS for need in pack.get("needs", []))
assert all(voice["pack"] in packs.PACKS for voice in packs.VOICES.values())

content = os.urandom(700_000)
asked_for = []


class Files(http.server.BaseHTTPRequestHandler):
    """Breaks off in the middle the first time, and goes on from where it is asked to."""

    def do_GET(self):
        start = int((self.headers.get("Range") or "bytes=0-")[6:-1])
        asked_for.append(start)
        self.send_response(206 if start else 200)
        self.send_header("Content-Length", str(len(content) - start))
        self.end_headers()
        self.wfile.write(content[start:start + 300_000] if len(asked_for) == 1 else content[start:])
        self.close_connection = True

    def log_message(self, *_args):
        pass


server = http.server.HTTPServer(("127.0.0.1", 0), Files)
threading.Thread(target=server.serve_forever, daemon=True).start()
listed = {"path": "a/b.bin", "url": f"http://127.0.0.1:{server.server_port}/b", "bytes": len(content), "sha256": hashlib.sha256(content).hexdigest()}
waited = []
packs.time = type("Time", (), {"monotonic": staticmethod(time.monotonic), "sleep": staticmethod(waited.append)})
with tempfile.TemporaryDirectory() as models:
    packs.PACKS["made-up"] = {"files": [listed]}
    told = []
    packs.download(models, "made-up", lambda done, total: told.append((done, total)))
    with open(os.path.join(packs.folder(models, "made-up"), "a", "b.bin"), "rb") as file:
        assert file.read() == content
    assert packs.ready(models, "made-up") and len(asked_for) == 2 and asked_for[1] > 0 and told[-1] == (len(content), len(content)), (asked_for, told)
    packs.PACKS["made-up"] = {"files": [{**listed, "path": "c.bin", "sha256": "0" * 64}]}
    assert not packs.ready(models, "made-up")
    try:
        packs.download(models, "made-up", lambda *_: None)
        raise SystemExit("a file that is not the listed one was taken")
    except RuntimeError as err:
        assert "not the expected file" in str(err)
    assert os.listdir(packs.folder(models, "made-up")) and not os.path.exists(os.path.join(packs.folder(models, "made-up"), "c.bin")) and not packs.ready(models, "made-up")
    # A package that would write outside its folder: up, by a whole path, by a drive, through a link.
    bad = os.path.join(models, "bad.whl")
    link = zipfile.ZipInfo("inner")
    link.external_attr = 0o120777 << 16
    # A backslash separates folders on Windows alone; elsewhere it is a letter like any other.
    up = ["..\\outside.py"] if os.name == "nt" else []
    for entry in ("../outside.py", "a/../../outside.py", *up, os.path.join(models, "outside.py"), "/outside.py", "C:outside.py", link):
        with zipfile.ZipFile(bad, "w") as package:
            package.writestr(entry, "x")
        try:
            packs._unpack(bad, os.path.join(models, "lib"))
            raise SystemExit(f"it was unpacked: {entry}")
        except RuntimeError:
            assert not os.path.exists(os.path.join(models, "outside.py")) and not os.listdir(models).count("inner")

    # ---- what is loaded as code is looked at again right before: every file by its sum, and none that nobody listed
    home = packs.folder(models, "code")

    def put(path, data):
        os.makedirs(os.path.dirname(os.path.join(home, path)), exist_ok=True)
        with open(os.path.join(home, path), "wb") as file:
            file.write(data)
        return {"path": path, "url": "", "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}

    os.makedirs(home)
    with zipfile.ZipFile(os.path.join(home, "p.whl"), "w") as package:
        package.writestr("made_up_package/__init__.py", "said = 'listed'")
    with open(os.path.join(home, "p.whl"), "rb") as file:
        wheel = put("p.whl", file.read())
    whole = {"model/config.json": b'{"auto_map": "modeling.Model"}', "model/modeling.py": b"x = 1", "model/big.onnx": b"12345"}
    packs.PACKS["code"] = {"files": [*(put(path, data) for path, data in whole.items()), {**wheel, "unpack": "lib"}]}
    packs._unpack(os.path.join(home, "p.whl"), os.path.join(home, "lib"))
    packs.check(models, "code")
    package_file = os.path.join("lib", "made_up_package", "__init__.py")

    def refused(what):
        try:
            packs.check(models, "code")
        except RuntimeError as err:
            assert "not the ones that were downloaded" in str(err)
            return
        raise SystemExit(f"it would have been loaded: {what}")

    for path, data in (("model/modeling.py", b"x = 2"), ("model/config.json", b'{"auto_map": "modelinG.Model"}'), ("model/big.onnx", b"1234"), ("p.whl", b"PK"), (package_file, b"said = 'others'")):
        with open(os.path.join(home, path), "rb") as file:
            before = file.read()
        put(path, data)
        refused(path)
        put(path, before)
        packs.check(models, "code")
    for path in ("model/extra.py", "model/sub/other.json", "lib/onemore.py", "lib/made_up_package/more.pyd"):
        put(path, b"")
        refused(path)
        os.remove(os.path.join(home, path))
    os.remove(os.path.join(home, package_file))
    refused("a file that is missing")
    packs._unpack(os.path.join(home, "p.whl"), os.path.join(home, "lib"))
    # Something compiled that is not from these files does not get to run.
    put("lib/made_up_package/__pycache__/__init__.cpython-312.pyc", b"not ours")
    packs.use_code(models, "code")
    assert not os.path.exists(os.path.join(home, "lib", "made_up_package", "__pycache__"))
    import made_up_package

    assert made_up_package.said == "listed"
    sys.path.remove(os.path.join(home, "lib"))
    del packs.PACKS["code"]

    # A voice on the graphics card is not begun when that could take the last of the memory.
    assert engines.room() is None or 0 < engines.room() < 100_000, engines.room()
    kept = engines.room, engines.gpu_python, engines.Glas
    begun = []

    def begin(_models):
        begun.append(1)
        raise RuntimeError("begun")

    engines.gpu_python, engines.Glas = lambda _models: __file__, begin
    for left, said in ((engines.ROOM_GB - 1, "free memory"), (engines.ROOM_GB, "begun"), (None, "begun")):
        engines.room = lambda left=left: left
        try:
            engines.OnCard(models, "zonos")
        except RuntimeError as err:
            assert said in str(err), (left, err)
    assert len(begun) == 2
    engines.room, engines.gpu_python, engines.Glas = kept

    # The process on the graphics card is told nothing it does not need.
    os.environ.update(SWITCHYARD_TOKEN="t", OPENAI_API_KEY="k", HF_TOKEN="h")
    given = engines.surroundings(HF_HOME="x")
    assert not {"SWITCHYARD_TOKEN", "OPENAI_API_KEY", "HF_TOKEN"} & {name.upper() for name in given} and given["HF_HOME"] == "x" and any(name.upper() == "PATH" for name in given), sorted(given)
    for name in ("SWITCHYARD_TOKEN", "OPENAI_API_KEY", "HF_TOKEN"):
        del os.environ[name]
del packs.PACKS["made-up"]
packs.time = time
server.shutdown()

# ---- a sample is made by the engine asked for or not at all: nothing else may stand in, or play
voice = voice_with(breaks)
voice.out_file = "nowhere.wav"
assert voice.speak("2 two.", "en") == "" and not heard_sound and not [event for event in events if event[0] == "sapi"]

# ---- a change of voice waits for its turn, and needs nothing loaded again
lst = listener()
told = []
lst.voice.use = lambda **how: told.append((lst.speaking, how["rate"]))
lst.voice.preload = lambda: told.append("ready")
say(lst, reply)
lst.out.put(("voice", {"cmd": "voice", "rate": 25}))
time.sleep(0.05)
assert told == []
lst.interrupt("app")
wait(lambda: len(told) == 2, "the new voice")
assert told == [(False, 25), "ready"], told
print("ok")
