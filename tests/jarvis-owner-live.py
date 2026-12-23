"""Live check of the voice check with its real model (27 MB, fetched into a temporary folder when voice
has none yet) on sentences spoken by the two offline voices, into memory and not aloud."""
import importlib.util
import os
import sys
import tempfile
import time

import numpy as np

spec = importlib.util.spec_from_file_location("jarvis_voice", sys.argv[1])
jv = importlib.util.module_from_spec(spec)
sys.modules["jarvis_voice"] = jv
spec.loader.exec_module(jv)
sys.path.insert(0, os.path.dirname(sys.argv[1]))
import speaker_id  # noqa: E402

sys.stdout.reconfigure(encoding="utf-8")
installed = os.path.join(os.path.expanduser("~"), ".switchyard", "voice", "models")
models = installed if os.path.isfile(speaker_id.model_file(installed)) else os.environ.get("SPEAKER_MODELS") or tempfile.mkdtemp()
speaker_id.download(models)
voices = jv.Voice("piper", {}, {"bg": "bg_BG-dimitar-medium", "en": "en_GB-alan-medium"}, installed)
SAY = {
    "en": (["Jarvis, what are my agents working on right now, and what needs me?", "Yes, stop the export and start the tests in the storefront project.", "Jarvis, remind me tomorrow at nine to look at the report from Claude."], "Yes, please do it now.", "Yes."),
    "bg": (["Джарвис, какво работят агентите ми в момента и какво ме чака?", "Да, спри експорта и пусни тестовете в проекта за магазина.", "Джарвис, напомни ми утре в девет да прегледам отчета от Клод."], "Да, моля те, направи го сега.", "Да."),
}


def spoken(text, lang):
    audio, rate = voices._piper(text, lang)
    n = int(len(audio) * jv.SAMPLE_RATE / rate)
    audio = np.interp(np.linspace(0, len(audio) - 1, n), np.arange(len(audio)), audio).astype(np.float32)
    # A quiet room around it, as the microphone hears.
    clip = np.concatenate([np.zeros(5000, np.float32), audio, np.zeros(11000, np.float32)])
    return clip + np.random.default_rng(1).normal(0, 0.002, len(clip)).astype(np.float32)


for lang, other in (("en", "bg"), ("bg", "en")):
    owner = speaker_id.Owner(models, os.path.join(tempfile.mkdtemp(), "owner.npy"))
    learned = []
    for phrase in SAY[lang][0]:
        problem, numbers = owner.problem(spoken(phrase, lang), learned)
        assert problem is None, (phrase, problem)
        learned.append(numbers)
    owner.save(learned)
    longer, short = SAY[lang][1:]
    started = time.perf_counter()
    own = owner.judge(spoken(longer, lang))
    took = (time.perf_counter() - started) * 1000
    theirs = owner.judge(spoken(SAY[other][1], other))
    print(f"{lang}: the owner's longer yes {own}, the other voice {theirs}, a bare yes {owner.judge(spoken(short, lang))} ({speaker_id.speech_seconds(spoken(short, lang)):.2f} s); {took:.0f} ms")
    assert own[0] == "yes" and theirs[0] == "no" and owner.judge(spoken(short, lang))[0] == "short"
print("ok")
