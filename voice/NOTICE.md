# Notices for Catalina's speech service

## Voice check (`speaker_id.py`)

`speaker_id.py` is based on `src/ultron/voice_id.py` of Open Ultron
(https://github.com/codeWithNitish01/OpenUltron, commit 0c8f905), licensed under the Apache
License, Version 2.0. The licence text is in `LICENSE-openultron.txt`. The file was changed for
Switchyard; its first lines say how. Open Ultron's own notice says:

> Ultron (Open Ultron)
> Copyright 2026 Nitish (https://github.com/codeWithNitish01)
>
> This software is a derivative work based on OpenJarvis
> (https://github.com/open-jarvis/OpenJarvis), used under the Apache License, Version 2.0.
>
> OpenJarvis
> Copyright The OpenJarvis Authors and contributors.
> Developed at Hazy Research and the Scaling Intelligence Lab, Stanford University.

Switchyard is not affiliated with or endorsed by Open Ultron, OpenJarvis or Stanford University.

## Speaker model (downloaded when voice is installed, not part of this repository)

The voice check uses the WeSpeaker ResNet34 speaker model trained on VoxCeleb
(`voxceleb_resnet34_LM.onnx`, https://huggingface.co/Wespeaker/wespeaker-voxceleb-resnet34-LM), by
the WeSpeaker authors (https://github.com/wenet-e2e/wespeaker), licensed under Creative Commons
Attribution 4.0 (https://creativecommons.org/licenses/by/4.0/). It is used unmodified.

## Voices and speech models to download (not part of this repository)

These are fetched only when somebody presses Download in Settings, each from the address in
`packs.json`, and are kept in `~/.switchyard/voice/models/packs`. Where a pack came with a licence
file, it is kept beside the model.

- **Glas BG** (https://huggingface.co/monydochev/bgmtts2), copyright 2026 Mony Dochev, MIT. Unmodified.
- **Supertonic 3** (https://huggingface.co/Supertone/supertonic-3), copyright Supertone Inc. The code
  is under the MIT licence, the model under the BigScience Open RAIL-M licence, which forbids some uses
  (its section on use restrictions lists them). Unmodified.
- **OmniVoice-BG** (https://huggingface.co/preslaff/omnivoice-bg), based on OmniVoice
  (https://github.com/k2-fsa/OmniVoice), Apache License 2.0. Unmodified. The part that turns its
  output into sound is the Higgs Audio 2 tokenizer by Boson AI, under the Boson Higgs Audio 2 Community
  License, which is free but not an open source licence: above 100,000 yearly users it needs an
  agreement with Boson AI. Built with Higgs Materials licensed from Boson AI USA, Inc., Copyright Boson
  AI USA, Inc., All Rights Reserved and Meta Llama 3 licensed under the Meta Llama 3 Community License,
  Copyright Meta Platforms, Inc., All Right Reserved.
- **GovorBG voices** (https://huggingface.co/sk4l/GovorBG-TTS-ZONOS3-Mini), based on ZONOS3-Mini,
  copyright 2026 Zyphra, Inc. The model is under the Apache License 2.0, its code under the MIT licence
  with the parts its `NOTICE` lists. Unmodified.
- **GovorBG speech recognition** (https://huggingface.co/sk4l/GovorBG-Parakeet-0.6B-NeMo) by sk4l, based
  on Parakeet (https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3) by NVIDIA, both under Creative Commons
  Attribution 4.0 (https://creativecommons.org/licenses/by/4.0/). **Changed for Switchyard**: it was
  converted to ONNX and its numbers were stored in 8 bits, so it runs on a processor. `SOURCE.txt` in
  the pack names the model and the revision it was made from. It runs with onnx-asr
  (https://github.com/istupakov/onnx-asr), MIT.

The packages the voices for the graphics card run with are named in `gpu/uv.lock`, PyTorch (BSD) above
all.
