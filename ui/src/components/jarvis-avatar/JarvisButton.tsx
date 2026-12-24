// The picture of Jarvis as a button, the same in the sidebar and on the screen: a click mutes it
// or lets it listen again, holding it down is "hold to talk".
import { useRef, type PointerEvent } from "react";
import { bridge } from "../../lib/bridge";
import { useName } from "../../lib/voice";
import { JarvisAvatar } from "./JarvisAvatar";
import type { Avatar } from "./state";

/** Pressed longer than this it is a hold, not a click. */
const HOLD_MS = 280;
/** Moved further than this while pressed it is a drag. */
const DRAG_PX = 5;

interface Props {
  avatar: Avatar;
  size: number;
  /** Whether there is a service to talk to. */
  live: boolean;
  muted: boolean;
  onMute: () => void;
  /** Dragging moves something (Jarvis's window): called once, when a press turns into a drag. */
  onDrag?: () => void;
}

export function JarvisButton({ avatar, size, live, muted, onMute, onDrag }: Props) {
  const name = useName();
  const press = useRef<{ x: number; y: number; timer: ReturnType<typeof setTimeout>; held: boolean } | null>(null);
  const talk = (on: boolean) => void bridge.post("/voice/ptt", { on }).catch(() => {});
  /** Ends a press and says whether it had become a hold. */
  const end = (): boolean => {
    const was = press.current;
    if (!was) return true;
    clearTimeout(was.timer);
    press.current = null;
    if (was.held) talk(false);
    return was.held;
  };
  const down = (event: PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    end();
    event.currentTarget.setPointerCapture(event.pointerId);
    const now = { x: event.screenX, y: event.screenY, held: false, timer: setTimeout(() => { if (live && !muted) { now.held = true; talk(true); } }, HOLD_MS) };
    press.current = now;
  };
  const move = (event: PointerEvent) => {
    const was = press.current;
    if (!was || was.held || !onDrag || Math.hypot(event.screenX - was.x, event.screenY - was.y) < DRAG_PX) return;
    end();
    onDrag();
  };
  const action = !live ? "" : muted ? "Click to let her listen again." : "Click to mute her, hold down to talk.";
  return (
    <button className="jarvis-button" title={`${name}: ${avatar.words}. ${action}`.trim()} aria-label={`${name}: ${avatar.words}. ${live ? (muted ? "Listen again" : "Stop listening") : ""}`.trim()} aria-disabled={!live}
      onPointerDown={down} onPointerMove={move} onPointerCancel={() => void end()}
      onPointerUp={() => { if (press.current && !end() && live) onMute(); }}
      // The pointer is dealt with above; a click with no pointer behind it comes from the keyboard.
      onClick={(event) => { if (event.detail === 0 && live) onMute(); }}>
      <JarvisAvatar avatar={avatar} size={size} />
    </button>
  );
}
