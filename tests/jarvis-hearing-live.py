"""Live check of the hint with names: the real Whisper on sentences spoken by the offline voices, into
memory and not aloud. No microphone. Run by jarvis-service.test.ts with SWITCHYARD_LIVE_VOICE=1.
Unrelated sentences must come out without a single name; sentences with names are printed both ways."""
import importlib.util
import os
import sys
import time

import numpy as np

spec = importlib.util.spec_from_file_location("jarvis_voice", sys.argv[1])
jv = importlib.util.module_from_spec(spec)
sys.modules["jarvis_voice"] = jv
spec.loader.exec_module(jv)
sys.stdout.reconfigure(encoding="utf-8")

models = os.path.join(os.path.expanduser("~"), ".switchyard", "voice", "models")
NAMES = ["Switchyard", "Claude", "Codex", "Cursor", "storefront", "billing-api", "wake-relay", "docs", "portfolio", "office-infra"]
UNRELATED = {
    "en": ["What is the weather like in Sofia tomorrow?", "Please call my mother before dinner.", "The train leaves from platform nine at half past six.", "I think we should paint the kitchen green.", "Did the parcel arrive this morning?", "Yes.", "The clouds are low over the mountain today.", "How long do I boil the eggs?"],
    "bg": ["Какво ще бъде времето утре в София?", "Обади се на майка ми преди вечеря.", "Влакът тръгва от девети коловоз в шест и половина.", "Мисля, че трябва да боядисаме кухнята в зелено.", "Пристигна ли пратката тази сутрин?", "Да.", "Колко време се варят яйцата?", "Купи хляб и мляко на връщане."],
}
RELATED = {
    "en": ["Ask Claude to fix the tests in storefront.", "Stop the Codex task in billing-api."],
    "bg": ["Кажи на Кодекс да поправи тестовете.", "Спри задачата на Клод."],
}

jv.add_cuda_dirs()
voice = jv.Voice("piper", {}, {"bg": "bg_BG-dimitar-medium", "en": "en_GB-alan-medium"}, models)


def spoken(text, lang):
    made = voice._piper_voice(voice.piper_voices[lang])
    audio = np.concatenate([chunk.audio_float_array for chunk in made.synthesize(text)])
    rate = made.config.sample_rate
    n = int(len(audio) * jv.SAMPLE_RATE / rate)
    audio = np.interp(np.linspace(0, len(audio) - 1, n), np.arange(len(audio)), audio).astype(np.float32)
    return np.concatenate([np.zeros(4800, np.float32), audio, np.zeros(8000, np.float32)])


whisper = jv.Recognizer(models, "large-v3-turbo", "auto", ["bg", "en"])
print(f"{whisper.device}, loaded in {whisper.load_ms} ms")
wanted = {word for name in NAMES for word in jv.normalise(name.replace("-", " "))}
plain_ms, hinted_ms, invented = [], [], []
for lang, sentences in UNRELATED.items():
    for sentence in sentences:
        audio = spoken(sentence, lang)
        t0 = time.perf_counter()
        plain, _ = whisper.transcribe(audio)
        t1 = time.perf_counter()
        hinted, _ = whisper.transcribe(audio, names=NAMES)
        t2 = time.perf_counter()
        plain_ms.append((t1 - t0) * 1000)
        hinted_ms.append((t2 - t1) * 1000)
        if set(jv.normalise(hinted)) & wanted - set(jv.normalise(plain)):
            invented.append((plain, hinted))
for noise in (np.zeros(16000, np.float32), np.random.default_rng(1).normal(0, 0.02, 32000).astype(np.float32)):
    text, _ = whisper.transcribe(noise, names=NAMES)
    if set(jv.normalise(text)) & wanted:
        invented.append(("(noise)", text))
for lang, sentences in RELATED.items():
    for sentence in sentences:
        audio = spoken(sentence, lang)
        print(f"{sentence}  plain: {whisper.transcribe(audio)[0]}  with names: {whisper.transcribe(audio, names=NAMES)[0]}")
print(f"median {np.median(plain_ms):.0f} ms plain, {np.median(hinted_ms):.0f} ms with names")
assert not invented, invented
print("ok")
