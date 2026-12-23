// Whether the user is using a window, from plain facts about the pointer, the front window and the
// last input. No clocks and no system calls, so every case can be tested.
import type { Box, UserState } from "./protocol";

/** Input this recent in the front window means the user is working in it. */
export const TYPING_MS = 3000;
/** Borrowing the pointer needs the user to have been still for this long, anywhere. */
export const BORROW_IDLE_MS = 1500;

export interface Occupied {
  /** The window's handle and those of its owner and open popups. */
  hwnds: number[];
  bounds: Box;
  minimized?: boolean;
}

const within = ([x, y]: [number, number], [l, t, w, h]: Box) => x >= l && x < l + w && y >= t && y < t + h;

/**
 * Why the agent has to wait before it acts in a window, or undefined when it may.
 *
 * Acting without the pointer: the window is taken while the pointer is on it (what is seen there;
 * a window wholly behind the user's own is not what the pointer is on), while it is in front and
 * was typed or clicked into in the last seconds, or while the user drags anything, which may be
 * dropped on it. Borrowing brings the window to the front and takes the pointer, so it asks for
 * more: the pointer outside its rectangle even when it is covered, and no input anywhere for a moment.
 */
export function userIn(user: UserState, window: Occupied, borrowing = false): string | undefined {
  if (user.buttons) return "the user is dragging something";
  const mine = (hwnds: number[]) => hwnds.some((hwnd) => hwnd !== 0 && window.hwnds.includes(hwnd));
  if (!window.minimized && within(user.pointer, window.bounds) && (borrowing || mine(user.over))) return "the user's pointer is over the window";
  if (mine(user.over)) return "the user's pointer is over the window";
  if (mine(user.foreground) && user.idleMs < TYPING_MS) return "the user is working in the window";
  if (borrowing && user.idleMs < BORROW_IDLE_MS) return "the user is typing or moving the mouse";
  return undefined;
}

/** One at a time, in the order they asked. Whoever gives up waiting leaves the line. */
export class Lock {
  private line: Array<{ key: string; go: () => void }> = [];
  /** Who has it now. */
  holder: string | undefined;

  async run<T>(key: string, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    await this.take(key, signal);
    try {
      return await work();
    } finally {
      this.give();
    }
  }

  private take(key: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.holder === undefined) {
      this.holder = key;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const quit = () => {
        this.line = this.line.filter((entry) => entry !== mine);
        reject(signal!.reason);
      };
      const mine = {
        key,
        go: () => {
          signal?.removeEventListener("abort", quit);
          resolve();
        },
      };
      signal?.addEventListener("abort", quit, { once: true });
      this.line.push(mine);
    });
  }

  private give(): void {
    const next = this.line.shift();
    this.holder = next?.key;
    next?.go();
  }
}
