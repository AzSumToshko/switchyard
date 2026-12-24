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
