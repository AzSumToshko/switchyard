"""Turns one 1024x1024 icon into every icon file the apps use.

    python tools/apply-icon.py app/icons/source/icon.png [app/icons/source/icon-mono.svg]

Writes the desktop icon (PNG and ICO), the tray icon, the Android launcher icons and, when a
single-colour SVG is given, the logo the interface draws beside its name.

Android 8 and later draw the launcher icon from the vectors in mobile/app/src/main/res/drawable
(ic_launcher_background, _foreground, _monochrome), which carry the same mark and are edited by
hand; the PNG sizes written here are for anything older.
"""

import shutil
import sys
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
SMALL_GROWTH = 1240
ANDROID = {"mdpi": 48, "hdpi": 72, "xhdpi": 96, "xxhdpi": 144, "xxxhdpi": 192}


def main() -> None:
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    source = Image.open(sys.argv[1]).convert("RGBA")
    if source.size != (1024, 1024):
        sys.exit(f"The icon has to be 1024x1024, not {source.size[0]}x{source.size[1]}.")
    # In the tray and the title bar the icon is drawn at 16 to 32 pixels, where the symbol needs
    # more of the tile than it does on a desktop: the same picture, with the symbol a fifth larger.
    grown = source.resize((SMALL_GROWTH, SMALL_GROWTH), Image.Resampling.LANCZOS)
    edge = (SMALL_GROWTH - 1024) // 2
    small = grown.crop((edge, edge, edge + 1024, edge + 1024))
    small.putalpha(source.getchannel("A"))
    sized = lambda size: (small if size <= 32 else source).resize((size, size), Image.Resampling.LANCZOS)

    icons = ROOT / "app" / "icons"
    source.save(icons / "icon.png")
    small.resize((64, 64), Image.Resampling.LANCZOS).save(icons / "tray.png")
    layers = [sized(size) for size in (256, 128, 64, 48, 32, 24, 16)]
    layers[0].save(icons / "icon.ico", append_images=layers[1:], sizes=[layer.size for layer in layers])
    for density, size in ANDROID.items():
        sized(size).save(ROOT / "mobile" / "app" / "src" / "main" / "res" / f"mipmap-{density}" / "ic_launcher.png")
    if len(sys.argv) > 2:
        shutil.copyfile(sys.argv[2], ROOT / "app" / "ui" / "img" / "logo.svg")
    print("icon applied:", ", ".join(["icon.png", "icon.ico", "tray.png", f"{len(ANDROID)} Android sizes"] + (["logo.svg"] if len(sys.argv) > 2 else [])))


if __name__ == "__main__":
    main()
