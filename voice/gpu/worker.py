"""Speaks with one of the voices that need PyTorch and an NVIDIA card (OmniVoice-BG, GovorBG).

A process of its own, in an environment of its own (pyproject.toml beside this file): the speech
service (../engines.py) starts it when such a voice is first used and talks to it over its pipes.

  arguments  the pack, and the folder of the models. OmniVoice speaks in the voices of its pack's
             "voices" (each a recording made here, by another of the voices, and what it says)
  stdin      one JSON object a line: {text, lang, voice, steps?}
  stdout     for each a line of JSON, {rate, samples} followed by that many 32-bit floats, or {error};
             the first line is {ready} or {error}

It opens no connection: the libraries are told to stay offline. The files are checked against the
listing right before they are loaded, because one of the models brings its own code. When stdin closes
(the service went away) it ends.
"""

import json
import os
import shutil
import sys

# Before anything imports them: these libraries read their settings when they are loaded.
# USE_HUB_KERNELS: since transformers 5.25 a model fetches faster parts of itself from the internet
# and runs them unless told not to; both voices work without them.
os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1", USE_HUB_KERNELS="NO")

SEED = 7  # the same for every sentence, or each would be said by a slightly different woman


def omnivoice(model_dir: str, voices_dir: str):
    import soundfile as sf
    import torch
    import transformers.modeling_utils

    # On loading, the model would fetch faster parts from the internet and run them. It works without.
    transformers.modeling_utils.PreTrainedModel.set_use_kernels = lambda *_args, **_more: None
    from omnivoice import OmniVoice

    model = OmniVoice.from_pretrained(model_dir, device_map="cuda:0", dtype=torch.float16, use_kernels=False)
    prompts: dict[str, object] = {}

    def speak(text: str, lang: str, voice: str, steps: int):
        if voice not in prompts:
            sound, rate = sf.read(os.path.join(voices_dir, f"{voice}.wav"), dtype="float32")
            with open(os.path.join(voices_dir, f"{voice}.txt"), encoding="utf-8") as file:
                prompts[voice] = model.create_voice_clone_prompt(ref_audio=(torch.from_numpy(sound)[None], rate), ref_text=file.read())
        torch.manual_seed(SEED)
        return model.generate(text=text, language=lang, voice_clone_prompt=prompts[voice], num_step=steps)[0], 24_000

    return speak


def zonos(model_dir: str, _voices_dir: str):
    import torch
    from transformers import AutoModel

    # Its own code comes with the model, at a fixed version and checked like every other file.
    model = AutoModel.from_pretrained(model_dir, trust_remote_code=True, dtype=torch.float16, use_kernels=False).to("cuda").eval()

    def speak(text: str, lang: str, voice: str, _steps: int):
        with torch.inference_mode():
            made = model.generate(text=text, language="bg" if lang == "bg" else "en_us", voice=voice, seed=SEED, text_normalization=False)
        return made.waveform.squeeze().float().cpu().numpy(), int(made.sampling_rate)

    return speak


def main() -> int:
    # What the libraries print must not end up between the answers.
    out = os.fdopen(os.dup(sys.stdout.fileno()), "wb")
    os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
    sys.stdin.reconfigure(encoding="utf-8")

    def answer(head: dict, body: bytes = b"") -> None:
        out.write(json.dumps(head).encode() + b"\n" + body)
        out.flush()

    try:
        import numpy as np
        import torch
        import transformers  # noqa: F401 - slow to load, so before the check and not between it and the loading

        # Last on the path, so nothing beside packs.py can stand in for a library.
        sys.path.append(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
        import packs

        pack, models_dir = sys.argv[1], sys.argv[2]
        home = packs.folder(models_dir, pack)
        # The library runs a copy it makes of a model's code. An earlier copy is not the one that is checked.
        shutil.rmtree(os.path.join(home, "cache", "modules"), ignore_errors=True)
        packs.check(models_dir, pack)
        speak = {"omnivoice": omnivoice, "zonos": zonos}[pack](os.path.join(home, "model"), os.path.join(home, "voices"))
    except Exception as err:  # noqa: BLE001 - told to the service, which says it to the user
        answer({"error": f"{type(err).__name__}: {err}"[:400]})
        return 1
    answer({"ready": True})
    for line in sys.stdin:
        try:
            asked = json.loads(line)
            audio, rate = speak(asked["text"], asked["lang"], asked["voice"], int(asked.get("steps") or 32))
            audio = np.asarray(audio, dtype="<f4").reshape(-1)
            answer({"rate": rate, "samples": len(audio)}, audio.tobytes())
            # What the sentence needed is given back: the speech model and the screen share the card.
            torch.cuda.empty_cache()
        except Exception as err:  # noqa: BLE001 - one sentence that cannot be said must not end the voice
            answer({"error": f"{type(err).__name__}: {err}"[:400]})
    return 0


if __name__ == "__main__":
    sys.exit(main())
