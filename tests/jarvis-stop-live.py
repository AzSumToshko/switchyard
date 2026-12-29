"""Live check of interrupting, with the real Whisper and the real voice detector. The "microphone" gets
Jarvis's own reply as loud as loudspeakers make it, at the speed it is spoken: that must never stop it.
Then another voice says "stop": into headphones, where only the user is heard, that must work; over
loudspeakers Whisper often writes down only the louder voice, so there it is only counted.
Everything is synthesised into memory; nothing is played."""
import importlib.util
import os
import sys
import threading
import time

import numpy as np

spec = importlib.util.spec_from_file_location("jarvis_voice", sys.argv[1])
jv = importlib.util.module_from_spec(spec)
sys.modules["jarvis_voice"] = jv
spec.loader.exec_module(jv)
sys.stdout.reconfigure(encoding="utf-8")
events = []
jv.emit = lambda event, **data: events.append((event, data, time.monotonic()))
models = os.path.join(os.path.expanduser("~"), ".switchyard", "voice", "models")
jv.add_cuda_dirs()
voices = jv.Voice("piper", {}, {"bg": "bg_BG-dimitar-medium", "en": "en_GB-alan-medium"}, models)
whisper = jv.Recognizer(models, "large-v3-turbo", "auto", ["bg", "en"])


def spoken(text, lang, loud=1.0):
    audio, rate = voices._piper(text, lang)
    n = int(len(audio) * jv.SAMPLE_RATE / rate)
    return loud * np.interp(np.linspace(0, len(audio) - 1, n), np.arange(len(audio)), audio).astype(np.float32)


class Speaking:
    def __init__(self):
        self.end = threading.Event()

    def speak(self, text, lang):
        self.end.wait(30)
        return "fake"

    def stop(self):
        self.end.set()


REPLIES = {"en": "Three are running: the invoice export, the checkout rewrite and the payment library. One of them needs your approval.",
           "bg": "Работят три задачи: експортът на фактури, новата страница за плащане и обновяването на библиотеката. Едната чака одобрение."}
#          the reply, how loud it comes back, the user's words and the voice they are in, and when
CASES = [("en", 0.35, None, "", 0), ("bg", 0.35, None, "", 0),
         ("en", 0, "Спри!", "bg", 1.0), ("bg", 0, "Stop!", "en", 1.0), ("en", 0, "Каталина, спри!", "bg", 1.0), ("bg", 0, "Тихо!", "bg", 1.0),
         ("en", 0.35, "Спри!", "bg", 2.0), ("bg", 0.35, "Stop!", "en", 2.0), ("en", 0.05, "Стоп!", "bg", 2.0)]
over_speakers = []
for lang, echo, words, lang2, at in CASES:
    events.clear()
    lst = jv.Listener(jv.parse_args(["--models-dir", models, "--no-chimes"]), whisper, Speaking())
    for loop in (lst.worker, lst.speaker):
        threading.Thread(target=loop, daemon=True).start()
    lst.out.put(("say", REPLIES[lang], lang, 0, None))
    while not lst.speaking:
        time.sleep(0.01)
    heard = spoken(REPLIES[lang], lang, echo)
    if words:
        over = spoken(words, lang2, 0.8)
        start = int(at * jv.SAMPLE_RATE)
        heard[start:start + len(over)] += over[: len(heard) - start]
    began = time.monotonic()
    for index in range(0, len(heard) - jv.CHUNK + 1, jv.CHUNK):
        lst.feed(heard[index:index + jv.CHUNK])
        time.sleep(max(0, began + index / jv.SAMPLE_RATE - time.monotonic()))
        if any(event[0] == "interrupted" for event in events):
            break
    time.sleep(0.5)
    stops = [event for event in events if event[0] == "interrupted"]
    others = [event[0] for event in events if event[0] in ("wake", "final", "error")]
    where = f"echo at {echo}" if echo else "headphones"
    print(f"{lang} reply, {where}, {f'{words!r} said' if words else 'nobody else speaks'}: {f'stopped {stops[0][2] - began - at:.1f} s after the word began, heard {stops[0][1]['text']!r}' if stops else 'went on'}")
    assert not others, others
    if words is None:
        assert not stops, "it stopped itself"
    elif echo:
        over_speakers.append(bool(stops))
    else:
        assert stops, "the user was not heard"
    lst.interrupt("app")
print(f"over loudspeakers it was heard {sum(over_speakers)} of {len(over_speakers)} times")
print("ok")
