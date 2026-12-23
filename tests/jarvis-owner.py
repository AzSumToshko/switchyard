"""The owner's voice check without its real model: a stand-in turns a clip into numbers that depend on
its pitch, so a "voice" is a tone. No microphone, no sound. Run by jarvis-service.test.ts."""
import hashlib
import importlib.util
import os
import sys
import tempfile
import threading
import time

import numpy as np

spec = importlib.util.spec_from_file_location("jarvis_voice", sys.argv[1])
jv = importlib.util.module_from_spec(spec)
sys.modules["jarvis_voice"] = jv
spec.loader.exec_module(jv)
sys.path.insert(0, os.path.dirname(sys.argv[1]))
import speaker_id  # noqa: E402

events = []
jv.emit = lambda event, **data: events.append((event, data))
home = tempfile.mkdtemp()
models = os.path.join(home, "models")


def voice(hertz, seconds):
    t = np.arange(int(seconds * jv.SAMPLE_RATE)) / jv.SAMPLE_RATE
    return (0.4 * np.sin(2 * np.pi * hertz * t)).astype(np.float32)


quiet = lambda seconds: np.zeros(int(seconds * jv.SAMPLE_RATE), np.float32)


class Model:
    """Which of the 80 bands is the loudest, as a direction."""

    def run(self, _names, given):
        feats = given["feats"][0]
        assert feats.ndim == 2 and feats.shape[1] == 80 and np.isfinite(feats).all()
        numbers = np.zeros(256)
        numbers[self.band] = 1.0
        return [numbers[None]]


# ---- the features and lengths
assert speaker_id.fbank(voice(200, 1)).shape == (98, 80)
clip = np.concatenate([quiet(0.7), voice(200, 1), quiet(1)])
assert abs(speaker_id.speech_seconds(clip) - 1) < 0.05
assert 1.0 <= len(speaker_id.trimmed(clip)) / jv.SAMPLE_RATE < 1.3
assert speaker_id.speech_seconds(quiet(2)) == 0 and len(speaker_id.trimmed(quiet(2))) == 0

# ---- judging
owner = speaker_id.Owner(models, os.path.join(home, "owner.npy"))
model = Model()
owner.session = model
model.band = 1
assert owner.judge(voice(200, 2)) == ("unknown", None)  # nobody is known yet
owner.save([owner.embed(voice(200, 2))])
assert owner.judge(voice(200, 2)) == ("yes", 1.0)
assert owner.judge(np.concatenate([quiet(1), voice(200, 0.4), quiet(1)])) == ("short", None)
model.band = 2
assert owner.judge(voice(300, 2)) == ("no", 0.0)
os.remove(owner.print_file)
assert owner.judge(voice(200, 2))[0] == "unknown"  # forgotten at once
with open(owner.print_file, "wb") as file:
    np.save(file, np.zeros(3))
assert owner.judge(voice(200, 2))[0] == "unknown"  # a damaged one is nobody's
os.remove(owner.print_file)


# ---- a download that is not the expected file is not kept
class Answer:
    def __init__(self):
        self.left = [b"something else"]

    def read(self, _n):
        return self.left.pop() if self.left else b""

    def __enter__(self):
        return self

    def __exit__(self, *_):
        pass


speaker_id.urllib.request.urlopen = lambda *_args, **_more: Answer()
try:
    speaker_id.download(models)
    raise SystemExit("a wrong file was kept")
except RuntimeError as err:
    assert "not the expected file" in str(err)
assert os.listdir(os.path.join(models, "speaker")) == []
speaker_id.MODEL_SHA256 = hashlib.sha256(b"something else").hexdigest()
speaker_id.download(models)
assert os.listdir(os.path.join(models, "speaker")) == [speaker_id.MODEL_FILE]


# ---- learning it through the listener
class LoudIsSpeech:
    def reset(self):
        pass

    def __call__(self, chunk):
        return 1.0 if float(np.abs(chunk).max()) > 0.1 else 0.0


class Heard:
    text = "yes"

    def transcribe(self, audio, beam=1, lang=None, max_length=224, **_more):
        assert lst.mode != "enrol", "a phrase read aloud must not be written down"
        return self.text, "en"


class Quiet:
    def speak(self, text, lang):
        return "fake"

    def stop(self):
        pass


jv.Vad = LoudIsSpeech


def listener(*args):
    events.clear()
    made = jv.Listener(jv.parse_args(["--models-dir", models, "--no-chimes", *args]), Heard(), Quiet())
    made.owner.session = model
    threading.Thread(target=made.worker, daemon=True).start()
    return made


def hear(clip):
    clip = np.concatenate([clip, quiet(2)])
    for start in range(0, len(clip) - jv.CHUNK + 1, jv.CHUNK):
        lst.feed(clip[start:start + jv.CHUNK])
    end = time.monotonic() + 30
    while lst.work.unfinished_tasks:
        assert time.monotonic() < end
        time.sleep(0.005)
    return [data for event, data in events if event in ("enrol", "final")][-1]


lst = listener("--owner-check")
assert lst.owner.print_file == os.path.join(home, "owner.npy")
lst.enrol()
assert lst.mode == "enrol" and events[-1] == ("enrol", {"step": 0, "ok": True, "reason": "", "done": False})
model.band = 1
assert hear(voice(200, 2)) == {"step": 1, "ok": True, "reason": "", "done": False}
assert hear(voice(200, 0.8)) == {"step": 1, "ok": False, "reason": "short", "done": False}
model.band = 2
assert hear(voice(300, 2)) == {"step": 1, "ok": False, "reason": "different", "done": False}
model.band = 1
assert hear(voice(200, 2))["step"] == 2 and not os.path.exists(lst.owner.print_file)
assert hear(voice(200, 2)) == {"step": 3, "ok": True, "reason": "", "done": True}
assert os.path.exists(lst.owner.print_file) and lst.mode == "wake"
assert "final" not in [event for event, _ in events]

# ---- while a yes is waited for, what is said comes with whose voice it was; otherwise nothing is compared
lst.set_mode("followup", 60)
assert "owner" not in hear(voice(200, 1.5))
lst.say("Stop it?", "en", 12, None, 30)
lst.deaf_until = 0
assert lst.mode == "followup"
assert hear(voice(200, 1.5))["owner"] == "yes"
lst.set_mode("followup", 60)
assert hear(voice(200, 0.5))["owner"] == "short"
model.band = 2
lst.set_mode("followup", 60)
assert hear(voice(300, 1.5))["owner"] == "no"
lst.owner.session = None  # a broken model: the command still works, the voice is not known
with open(speaker_id.model_file(models), "wb") as file:
    file.write(b"broken")
lst.set_mode("followup", 60)
assert hear(voice(200, 1.5))["owner"] == "unknown"
lst = listener()
lst.confirm_until = time.monotonic() + 30
lst.set_mode("followup", 60)
assert "owner" not in hear(voice(200, 1.5))  # turned off, nothing is compared

# ---- called off: by the button, by muting, by nobody speaking; the old voiceprint stays
for reason, act in [("cancelled", lambda: lst.end_enrol("cancelled")), ("interrupted", lambda: lst.ptt_start()), ("silence", lambda: (setattr(lst, "mode_until", 0), lst.feed(quiet(1)[: jv.CHUNK])))]:
    lst = listener()
    lst.enrol()
    act()
    assert [data for event, data in events if event == "enrol"][-1] == {"step": 0, "ok": False, "reason": reason, "done": True}, (reason, events)
    assert lst.mode != "enrol" and os.path.exists(lst.owner.print_file)
lst = listener()
lst.muted = True
lst.enrol()
assert events[-1][1]["reason"] == "muted" and lst.mode == "wake"
print("ok")
