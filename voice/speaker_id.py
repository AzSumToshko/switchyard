"""Whether a voice is the owner's, for Jarvis's speech service.

Based on src/ultron/voice_id.py of Open Ultron (https://github.com/codeWithNitish01/OpenUltron),
Copyright 2026 Nitish, licensed under the Apache License, Version 2.0 (LICENSE-openultron.txt).

Changed for Switchyard: the features are computed as there, and the length of the speech nearly so
(from a tenth of the loudest part instead of 15%, which missed the softer syllables); the rest is new.
A voice that cannot be judged (too short, no model, no voiceprint, an error) is never taken for the
owner's, where Open Ultron lets it through. Silence around the words is cut off first. The model is
fetched with the standard library, from one fixed revision, and the voiceprint is made from
clips that have to sound like one person.

The model is WeSpeaker's ResNet34 trained on VoxCeleb (CC BY 4.0, see NOTICE.md), run with
onnxruntime on the processor. The voiceprint is 256 numbers in one file on this computer. No sound
is kept: a clip is dropped once its numbers are taken.
"""

from __future__ import annotations

import hashlib
import os
import urllib.request

import numpy as np

SR = 16_000
MODEL_FILE = "voxceleb_resnet34_LM.onnx"
MODEL_URL = ("https://huggingface.co/Wespeaker/wespeaker-voxceleb-resnet34-LM/resolve/"
             "f0c48c298fd835726c27956a5d617bad7115627e/" + MODEL_FILE)
MODEL_SHA256 = "7bb2f06e9df17cdf1ef14ee8a15ab08ed28e8d0ef5054ee135741560df2ec068"
MODEL_BYTES = 26_530_309

# Open Ultron measured 0.36 to 0.54 for the owner over a desktop microphone, and about 0.1 for others.
THRESHOLD = 0.3
MIN_SECONDS = 0.8  # of speech: a bare "yes" is shorter, and says too little about a voice
ENROL_SECONDS = 1.5  # of speech in each phrase that is read aloud


def model_file(models_dir: str) -> str:
    return os.path.join(models_dir, "speaker", MODEL_FILE)


def _checksum(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as file:
        while block := file.read(1 << 20):
            digest.update(block)
    return digest.hexdigest()


def download(models_dir: str) -> None:
    """Fetches the model unless it is there; a file that is not exactly the expected one is not kept."""
    path = model_file(models_dir)
    if os.path.isfile(path) and _checksum(path) == MODEL_SHA256:
        return
    os.makedirs(os.path.dirname(path), exist_ok=True)
    part = path + ".part"
    try:
        request = urllib.request.Request(MODEL_URL, headers={"User-Agent": "switchyard"})
        with urllib.request.urlopen(request, timeout=60) as answer, open(part, "wb") as file:
            got = 0
            while block := answer.read(1 << 18):
                got += len(block)
                if got > MODEL_BYTES:
                    break
                file.write(block)
        if _checksum(part) != MODEL_SHA256:
            raise RuntimeError("the voice check's model is not the expected file, so it was not kept")
        os.replace(part, path)
    finally:
        if os.path.exists(part):
            os.remove(part)


def _mel_bank() -> np.ndarray:
    """Kaldi's 80 triangular mel filters over 256 FFT bins (20 Hz to 8 kHz)."""

    def mel(f):
        return 1127.0 * np.log(1.0 + np.asarray(f) / 700.0)

    edges = np.linspace(mel(20.0), mel(SR / 2), 82)
    bins = mel(np.arange(256) * SR / 512)
    lo, mid, hi = edges[:-2, None], edges[1:-1, None], edges[2:, None]
    up = (bins - lo) / (mid - lo)
    down = (hi - bins) / (hi - mid)
    return np.maximum(0.0, np.minimum(up, down))  # (80, 256)


_BANK = _mel_bank()


def fbank(audio: np.ndarray) -> np.ndarray:
    """(frames, 80) log-mel features, mean-normalised, like Kaldi's and WeSpeaker's."""
    x = audio.astype(np.float64) * 32768.0
    n = 1 + (len(x) - 400) // 160
    frames = x[np.arange(400)[None, :] + 160 * np.arange(n)[:, None]]
    frames -= frames.mean(axis=1, keepdims=True)
    frames[:, 1:] -= 0.97 * frames[:, :-1].copy()
    frames[:, 0] *= 0.03
    window = (0.5 - 0.5 * np.cos(2 * np.pi * np.arange(400) / 399)) ** 0.85
    power = np.abs(np.fft.rfft(frames * window, 512)) ** 2
    feats = np.log(np.maximum(power[:, :256] @ _BANK.T, 1.19e-7))
    return (feats - feats.mean(axis=0)).astype(np.float32)


def _loud(audio: np.ndarray) -> np.ndarray:
    """For each 20 ms, whether there is voice in it: above a tenth of the loudest."""
    frames = audio[: len(audio) // 320 * 320].reshape(-1, 320)
    if not len(frames):
        return np.zeros(0, dtype=bool)
    rms = np.sqrt((frames.astype(np.float64) ** 2).mean(axis=1))
    return rms > 0.10 * rms.max() if rms.max() > 1e-4 else np.zeros(len(rms), dtype=bool)


def speech_seconds(audio: np.ndarray) -> float:
    return float(_loud(audio).sum() * 0.02)


def trimmed(audio: np.ndarray) -> np.ndarray:
    """The clip without the silence around it, which would be judged as part of the voice."""
    loud = np.flatnonzero(_loud(audio))
    if not len(loud):
        return audio[:0]
    return audio[max(0, loud[0] - 5) * 320: (loud[-1] + 6) * 320]


class Owner:
    """The owner's voiceprint and the comparison with it."""

    def __init__(self, models_dir: str, print_file: str):
        self.models_dir = models_dir
        self.print_file = print_file
        self.session = None

    def embed(self, audio: np.ndarray) -> np.ndarray:
        """256 numbers of length one that stand for the voice in a clip."""
        if self.session is None:
            import onnxruntime

            path = model_file(self.models_dir)
            if not os.path.isfile(path):
                raise RuntimeError("the voice check's model is not downloaded")
            opts = onnxruntime.SessionOptions()
            opts.intra_op_num_threads = 2
            opts.log_severity_level = 4
            self.session = onnxruntime.InferenceSession(path, providers=["CPUExecutionProvider"], sess_options=opts)
        out = np.asarray(self.session.run(None, {"feats": fbank(trimmed(audio))[None]})[0][0], dtype=np.float64)
        return out / np.linalg.norm(out)

    def known(self) -> np.ndarray | None:
        """Read each time: it is one small file, and once it is deleted it must be gone at once."""
        if not os.path.isfile(self.print_file):
            return None
        saved = np.load(self.print_file, allow_pickle=False)
        return saved if saved.shape == (256,) and np.isfinite(saved).all() else None

    def judge(self, audio: np.ndarray) -> tuple[str, float | None]:
        """"yes" or "no" with the likeness, or why there is no answer: "short" or "unknown"."""
        owner = self.known()
        if owner is None:
            return "unknown", None
        if speech_seconds(audio) < MIN_SECONDS:
            return "short", None
        likeness = float(self.embed(audio) @ owner)
        return ("yes" if likeness >= THRESHOLD else "no"), likeness

    def problem(self, audio: np.ndarray, before: list[np.ndarray]) -> tuple[str | None, np.ndarray | None]:
        """Why a phrase read aloud cannot be used, or its numbers."""
        if speech_seconds(audio) < ENROL_SECONDS:
            return "short", None
        voice = self.embed(audio)
        if before and float(voice @ np.mean(before, axis=0)) < THRESHOLD:
            return "different", None  # someone else, or a noise
        return None, voice

    def save(self, voices: list[np.ndarray]) -> None:
        mean = np.mean(voices, axis=0)
        os.makedirs(os.path.dirname(self.print_file), exist_ok=True)
        part = self.print_file + ".part.npy"
        np.save(part, mean / np.linalg.norm(mean))
        os.replace(part, self.print_file)
