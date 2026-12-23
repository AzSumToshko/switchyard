"""The speech service's handling of an agent's question, without a microphone, a model or a sound:
the audio is made up, and "speech" is simply audio that is not silent. Run by extras-voice.test.ts
with the voice's own Python when voice is installed. Prints "ok" at the end."""
import importlib.util
import sys
import time

import numpy as np

spec = importlib.util.spec_from_file_location("jarvis_voice", sys.argv[1])
jv = importlib.util.module_from_spec(spec)
sys.modules["jarvis_voice"] = jv
spec.loader.exec_module(jv)

events = []
jv.emit = lambda event, **data: events.append((event, data))


class LoudIsSpeech:
    def reset(self):
        pass

    def __call__(self, chunk):
        return 1.0 if float(np.abs(chunk).max()) > 0.1 else 0.0


class Heard:
    text = "blue, please"

    def transcribe(self, audio, beam=1, lang=None, max_length=224):
        self.lang = lang
        return self.text, lang or "en"


class Quiet:
    said = []

    def speak(self, text, lang):
        self.said.append(text)
        return "fake"

    def stop(self):
        pass


jv.Vad = LoudIsSpeech
args = jv.parse_args(["--followup-seconds", "6"])
heard, voice = Heard(), Quiet()


def listener():
    events.clear()
    made = jv.Listener(args, heard, voice)
    made.mode = "wake"
    return made


def feed(lst, loud, seconds):
    for _ in range(int(seconds * 1000 / jv.CHUNK_MS)):
        lst.feed(np.full(jv.CHUNK, 0.5 if loud else 0.0, dtype=np.float32))


def work(lst):
    while not lst.work.empty():
        lst.handle(*lst.work.get())


def answers():
    return [data for event, data in events if event == "answer"]


# The question is spoken, and what is said next is the answer and never a command.
lst = listener()
lst.ask("q1", "Which colour?", "en", 5, "en")
assert voice.said == ["Which colour?"] and lst.mode == "answer", (voice.said, lst.mode)
lst.deaf_until = 0
feed(lst, True, 1)
feed(lst, False, 1.0)
assert lst.work.empty(), "a pause for thought must not end the answer"
feed(lst, True, 0.5)
feed(lst, False, 2)
assert lst.mode == "hold"
work(lst)
assert answers() == [{"id": "q1", "text": "blue, please", "lang": "en", "reason": "answered"}], answers()
assert heard.lang == "en" and lst.mode == "wake" and lst.answer is None
assert not [e for e in events if e[0] in ("final", "wake")]

# Nobody answers.
lst = listener()
lst.ask("q2", "", "en", 5, None)
lst.deaf_until = 0
lst.mode_until = time.monotonic() - 1
feed(lst, False, 0.1)
assert answers()[0]["reason"] == "silence" and lst.mode == "wake"

# A noise that holds no words: it listens on.
lst = listener()
lst.ask("q3", "", "en", 5, None)
lst.deaf_until = 0
heard.text = ""
feed(lst, True, 1)
feed(lst, False, 2)
work(lst)
assert lst.mode == "answer" and not answers()
heard.text = "yes"
feed(lst, True, 1)
feed(lst, False, 2)
work(lst)
assert answers()[0]["text"] == "yes"

# Holding the talk button takes the turn back for Jarvis; so do calling it off and muting.
lst = listener()
lst.ask("q4", "", "en", 5, None)
lst.ptt_start()
assert answers()[0]["reason"] == "interrupted" and lst.ptt
lst = listener()
lst.ask("q5", "", "en", 5, None)
lst.cancel_ask("q5")
assert answers()[0]["reason"] == "cancelled" and lst.mode == "wake"
lst = listener()
lst.cancel_ask("q6")
said = len(voice.said)
lst.ask("q6", "Not said any more", "en", 5, None)
assert answers()[0]["reason"] == "cancelled" and len(voice.said) == said
lst = listener()
lst.muted = True
lst.ask("q7", "", "en", 5, None)
assert answers()[0]["reason"] == "muted"

# After an agent's words Jarvis does not listen on; after its own it does.
lst = listener()
lst.say("The build is done", "en", 0, "a1")
assert ("spoken", {"engine": "fake", "id": "a1"}) in events and lst.mode == "wake"
lst.say("Hello", "en")
assert lst.mode == "followup"
print("ok")
