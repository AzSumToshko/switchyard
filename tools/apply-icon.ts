// Turns one 1024x1024 icon into every icon file the apps use.
//
// Usage: bun tools/apply-icon.ts app/icons/source/icon.png [app/icons/source/icon-mono.svg] [--out <folder>]
//
// Writes the desktop icon (app/icons/icon.png and icon.ico), the tray icon (app/icons/tray.png),
// the Android launcher icons (mobile/app/src/main/res/mipmap-*/ic_launcher.png) and, when a
// single-colour SVG is given, the logo the interface draws beside its name
// (ui/src/assets/img/logo.svg). With --out the same paths are written under that folder instead of
// the repository, to look at the result without replacing anything.
//
// Android 8 and later draw the launcher icon from the vectors in mobile/app/src/main/res/drawable
// (ic_launcher_background, _foreground, _monochrome), which carry the same mark and are edited by
// hand; the PNG sizes written here are for anything older.
//
// Needs nothing but bun: the PNG reading and writing, the resizing and the ICO writing are in
// tools/lib/image.ts. The source has to be an ordinary 8-bit RGB or RGBA PNG, not interlaced.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { crop, decodePng, encodeIco, encodePng, resize, type Image } from "./lib/image.ts";

const USAGE = `Turns one 1024x1024 icon into every icon file the apps use.

    bun tools/apply-icon.ts app/icons/source/icon.png [app/icons/source/icon-mono.svg] [--out <folder>]

Writes the desktop icon (PNG and ICO), the tray icon, the Android launcher icons and, when a
single-colour SVG is given, the logo the interface draws beside its name. With --out they are
written under that folder instead of the repository.`;

const SMALL_GROWTH = 1240;
const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];
const ANDROID: Record<string, number> = { mdpi: 48, hdpi: 72, xhdpi: 96, xxhdpi: 144, xxxhdpi: 192 };

/** Everything made from the source picture, as paths inside the repository and the bytes that go there. */
export function applyIcon(source: Image): Map<string, Uint8Array> {
  if (source.width !== 1024 || source.height !== 1024) throw new Error(`The icon has to be 1024x1024, not ${source.width}x${source.height}.`);
  // In the tray and the title bar the icon is drawn at 16 to 32 pixels, where the symbol needs
  // more of the tile than it does on a desktop: the same picture, with the symbol a fifth larger.
  // The enlarged picture is cut back to its middle and given the outline (the alpha) of the
  // original, so the tile keeps its size and shape and only what is on it grows.
  const edge = (SMALL_GROWTH - 1024) / 2;
  const small = crop(resize(source, SMALL_GROWTH, SMALL_GROWTH), edge, edge, 1024, 1024);
  for (let i = 3; i < small.data.length; i += 4) small.data[i] = source.data[i]!;
  const sized = (size: number) => resize(size <= 32 ? small : source, size, size);

  const files = new Map<string, Uint8Array>();
  files.set("app/icons/icon.png", encodePng(source));
  files.set("app/icons/tray.png", encodePng(resize(small, 64, 64)));
  files.set("app/icons/icon.ico", encodeIco(ICO_SIZES.map(sized)));
  for (const [density, size] of Object.entries(ANDROID)) {
    files.set(`mobile/app/src/main/res/mipmap-${density}/ic_launcher.png`, encodePng(sized(size)));
  }
  return files;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let root = join(import.meta.dir, "..");
  const at = args.indexOf("--out");
  if (at !== -1) {
    const folder = args[at + 1];
    if (!folder) {
      console.error(USAGE);
      process.exit(1);
    }
    root = folder;
    args.splice(at, 2);
  }
  const [iconPath, monoPath] = args;
  if (!iconPath || args.length > 2) {
    console.error(USAGE);
    process.exit(1);
  }

  let files: Map<string, Uint8Array>;
  try {
    files = applyIcon(decodePng(readFileSync(iconPath)));
    if (monoPath) files.set("ui/src/assets/img/logo.svg", readFileSync(monoPath));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  for (const [path, content] of files) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  console.log("icon applied:", ["icon.png", "icon.ico", "tray.png", `${Object.keys(ANDROID).length} Android sizes`, ...(monoPath ? ["logo.svg"] : [])].join(", "));
}
