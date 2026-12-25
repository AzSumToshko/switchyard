// The Pictures tab of a task: the preview before and after, and every picture the agent attached,
// made, or that was taken on request. Also a picture at full size, over everything.
import { useEffect, useState, type ReactNode } from "react";
import { IconButton } from "../../components/basics";
import { openDialog } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { formatAgo } from "../../lib/format";
import { pressKey } from "../../lib/keys";
import type { AnyTask, TaskImage } from "../../lib/types";

/** Pictures already read from the daemon, so a tab shown again does not read them again. */
export const shotCache = new Map<string, string>();

/** One picture under its label, read from the daemon unless it was read before. */
function Shot({ cacheKey, path, label, alt, failed, zoom }: { cacheKey: string; path: string; label: ReactNode; alt: string; failed: string; zoom?: string }) {
  const [src, setSrc] = useState<string | undefined>(() => shotCache.get(cacheKey));
  const [broken, setBroken] = useState(false);
  useEffect(() => {
    if (shotCache.has(cacheKey)) return;
    let gone = false;
    bridge.get<{ dataUrl: string }>(path).then((result) => { shotCache.set(cacheKey, result.dataUrl); if (!gone) setSrc(result.dataUrl); }).catch(() => { if (!gone) setBroken(true); });
    return () => { gone = true; };
  }, [cacheKey, path]);
  return (
    <div className="shot-box">
      <div className="muted">{label}</div>
      {broken ? <div className="note">{failed}</div>
        : zoom != null ? <img alt={alt} className="shot" role="button" tabIndex={0} title="Click to open full size" src={src} onClick={() => { if (src) openPicture(src, zoom); }} onKeyDown={pressKey(() => { if (src) openPicture(src, zoom); })} />
        : <img alt={alt} className="shot" src={src} />}
    </div>
  );
}

const FROM: Record<string, string> = { agent: "attached by the agent", page: "page", screen: "screen", file: "made by the agent" };

/** The old previewNodes. */
export function Pictures({ task }: { task: AnyTask }) {
  const view = (which: "before" | "after", label: string) => (task.shots?.[which]
    ? <Shot key={`${task.id}:${which}:${task.turns}`} cacheKey={`${task.id}:${which}:${task.turns}`} path={`/tasks/${task.id}/shot?which=${which}`} label={label} alt={`${label} the task`} failed="The screenshot could not be loaded." />
    : null);
  // Pictures the agent attached, ones taken on request, and the images it made: newest first.
  const picture = (image: TaskImage) => (
    <Shot key={`${task.id}:${image.file}`} cacheKey={`${task.id}:${image.file}`} path={`/tasks/${task.id}/image?file=${encodeURIComponent(image.file)}`} alt={image.caption || image.file} zoom={image.caption || image.file} failed="The picture could not be loaded."
      label={<>{image.caption || image.file}<span className="faint">{` · ${[FROM[image.source] ?? "", formatAgo(image.at)].filter(Boolean).join(" · ")}`}</span></>} />
  );
  const nodes = [view("before", "Before"), view("after", "After"), ...(task.images ?? []).slice().reverse().map(picture)].filter(Boolean);
  return nodes.length ? <>{nodes}</> : <div className="empty padding-30px-10px"><p>No pictures for this task.</p></div>;
}

/** A picture at full size, over everything. */
export function openPicture(src: string, caption: string): void {
  openDialog((close) => (
    <>
      <div className="dialog-head"><h1 className="grow truncate" id="dialog-title">{caption}</h1><IconButton icon="x" label="Close (Esc)" onClick={close} /></div>
      <div className="dialog-body picture-full"><img src={src} alt={caption} /></div>
    </>
  ), "wide");
}
