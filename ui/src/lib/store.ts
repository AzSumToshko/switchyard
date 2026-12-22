// A small store: one object of state, replaced (never mutated) on every change, and components
// that redraw when the part they read changes. Enough for this interface; no library needed.
import { useRef, useSyncExternalStore } from "react";

export interface Store<T> {
  get(): T;
  /** Merges the given fields in. A function gets the current state and returns the fields to change. */
  set(change: Partial<T> | ((state: T) => Partial<T>)): void;
  subscribe(listener: () => void): () => void;
}

export function createStore<T extends object>(initial: T): Store<T> {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => state,
    set(change) {
      const fields = typeof change === "function" ? change(state) : change;
      let changed = false;
      for (const key of Object.keys(fields) as (keyof T)[]) if (!Object.is(state[key], fields[key])) changed = true;
      if (!changed) return;
      state = { ...state, ...fields };
      for (const listener of [...listeners]) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

const same = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((item, index) => Object.is(item, b[index]));
};

/**
 * Reads a part of a store and redraws the component when that part changes. A selector may
 * return a new array each time (`[state.a, state.b]`): it is compared item by item.
 */
export function useStore<T, R>(store: Store<T>, select: (state: T) => R): R {
  const last = useRef<{ value: R } | null>(null);
  const read = () => {
    const next = select(store.get());
    if (last.current && same(last.current.value, next)) return last.current.value;
    last.current = { value: next };
    return next;
  };
  return useSyncExternalStore(store.subscribe, read, read);
}

// ---------------- the clock ----------------

const clock = { now: Date.now(), listeners: new Map<() => void, number>(), timer: 0 as unknown as ReturnType<typeof setInterval> | 0 };

function tick() {
  const now = Date.now();
  clock.now = now;
  for (const [listener, every] of [...clock.listeners]) if (every <= 1000 || Math.floor(now / every) !== Math.floor((now - 1000) / every)) listener();
}

/**
 * The current time, redrawing the component every `everyMs` (a second by default): for durations
 * that count up and "5m ago" labels that would otherwise go stale. One timer serves every caller.
 */
export function useNow(everyMs = 1000): number {
  return useSyncExternalStore(
    (listener) => {
      clock.listeners.set(listener, everyMs);
      if (!clock.timer) clock.timer = setInterval(tick, 1000);
      return () => {
        clock.listeners.delete(listener);
        if (!clock.listeners.size && clock.timer) { clearInterval(clock.timer); clock.timer = 0; }
      };
    },
    () => {
      // The clock only runs while something watches it. Read after a quiet spell it would still show
      // the time it stopped at, so it is set again here (to the second, so that it does not change
      // between two readings in one draw).
      if (!clock.timer) clock.now = Math.floor(Date.now() / 1000) * 1000;
      return everyMs <= 1000 ? clock.now : Math.floor(clock.now / everyMs) * everyMs;
    },
  );
}
