// Things that float above a window: dialogs, menus and toasts. They are opened by calling a
// function (openDialog, openMenu, toast) from anywhere, an event handler included, and drawn by
// one <OverlayHost /> at the root of the window.
import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { trapFocus } from "../lib/keys";
import { createStore, useStore } from "../lib/store";
import { Icon, type IconName } from "./icons";

interface DialogLayer { id: number; build: (close: () => void) => ReactNode; className: string; opener: HTMLElement | null; leaving?: boolean }
export interface MenuItem { label: string; icon?: IconName; danger?: boolean; disabled?: boolean; hint?: string; run: () => void }
export type MenuEntry = MenuItem | "-" | null | undefined | false;
interface MenuLayer { anchor: HTMLElement; items: (MenuItem | "-")[]; start?: boolean }
interface ToastItem { id: number; message: string; kind: "" | "error"; leaving?: boolean }

const layers = createStore({ dialogs: [] as DialogLayer[], menu: null as MenuLayer | null, toasts: [] as ToastItem[] });
let nextId = 1;
/** How long a dialog and a toast take to leave (desktop.css), in ms. They stay on the page meanwhile, not answering. */
const DIALOG_LEAVE_MS = 140;
const TOAST_LEAVE_MS = 180;

/** Closes a dialog: it fades out, leaves the page, and the focus goes back to what opened it. Closing it twice does nothing. */
function dismiss(id: number): void {
  const layer = layers.get().dialogs.find((other) => other.id === id);
  if (!layer || layer.leaving) return;
  layers.set((state) => ({ dialogs: state.dialogs.map((other) => (other.id === id ? { ...other, leaving: true } : other)) }));
  setTimeout(() => {
    layers.set((state) => ({ dialogs: state.dialogs.filter((other) => other.id !== id) }));
    // After the dialog has left the page, so the focus does not land on something that is going away.
    // Not when something took the focus meanwhile: a command chosen in one dialog may have opened
    // another (the palette opening a picker), and the keyboard belongs to that one now.
    setTimeout(() => { if (layer.opener?.isConnected && !dialogOpen() && (!document.activeElement || document.activeElement === document.body)) layer.opener.focus(); });
  }, DIALOG_LEAVE_MS);
}

// ---------------- dialogs ----------------

/**
 * Opens a dialog. `build` returns what is inside it and gets the function that closes it. State
 * that the dialog keeps belongs in a component of its own: openDialog((close) => <ReviewDialog close={close} />).
 * The first field marked autoFocus gets the focus; closing puts it back where it was.
 */
export function openDialog(build: (close: () => void) => ReactNode, extraClass = ""): { close: () => void } {
  const id = nextId++;
  // Opened from a dialog that is on its way out, the new one goes back to where that one came from.
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const leaving = active?.closest(".overlay.leaving") ? [...layers.get().dialogs].reverse().find((layer) => layer.leaving) : undefined;
  const opener = leaving ? leaving.opener : active;
  const close = () => dismiss(id);
  layers.set((state) => ({ dialogs: [...state.dialogs, { id, build, className: extraClass, opener }] }));
  return { close };
}

/** Whether a dialog is open: shortcuts of the page behind it do nothing meanwhile. One on its way out no longer counts. */
export const dialogOpen = (): boolean => layers.get().dialogs.some((layer) => !layer.leaving);
export const menuOpen = (): boolean => layers.get().menu !== null;
export const closeDialogs = (): void => layers.set({ dialogs: [] });

/** Asks before doing something that cannot be taken back. */
export function confirmAction(title: string, text: string, actionLabel: string, run: () => unknown): void {
  openDialog((close) => (
    <>
      <div className="dialog-body"><h1 id="dialog-title">{title}</h1><p className="muted">{text}</p></div>
      <div className="dialog-foot">
        <span className="grow" />
        <button onClick={close}>Cancel</button>
        <button className="primary" id="confirm-yes" autoFocus onClick={() => { close(); void run(); }}>{actionLabel}</button>
      </div>
    </>
  ), "confirm");
}

function Dialog({ layer }: { layer: DialogLayer }) {
  const box = useRef<HTMLDivElement>(null);
  const closeAndRestore = () => dismiss(layer.id);
  useEffect(() => {
    const el = box.current!;
    // Nothing inside asked for the focus: give it to the dialog, so Escape and Tab work at once.
    if (!el.contains(document.activeElement)) (el.querySelector<HTMLElement>("button, input, select, textarea, [tabindex]") ?? el).focus();
    // Closing puts the focus back on what opened the dialog (openDialog remembers it).
    return trapFocus(el, false);
  }, []);
  return (
    <div className={`overlay ${layer.leaving ? "leaving" : ""}`} onMouseDown={(event) => { if (event.target === event.currentTarget) closeAndRestore(); }}
      onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); closeAndRestore(); } }}>
      <div ref={box} className={`dialog ${layer.className}`} role="dialog" aria-modal="true" aria-labelledby="dialog-title" tabIndex={-1}>
        {layer.build(closeAndRestore)}
      </div>
    </div>
  );
}

// ---------------- menus ----------------

/** A small menu anchored under an element. Closes on choice, outside click or Escape. */
export function openMenu(anchor: HTMLElement, items: MenuEntry[], options: { /** The menu's left edge at the anchor's left, not its right edge at the anchor's right. */ start?: boolean } = {}): void {
  layers.set({ menu: { anchor, items: items.filter((item): item is MenuItem | "-" => Boolean(item)), start: options.start } });
}

function Menu({ layer }: { layer: MenuLayer }) {
  const box = useRef<HTMLDivElement>(null);
  const close = () => {
    layers.set({ menu: null });
    layer.anchor.focus?.();
  };
  useLayoutEffect(() => {
    const menu = box.current!;
    const at = layer.anchor.getBoundingClientRect();
    menu.style.top = `${Math.min(at.bottom + 4, window.innerHeight - menu.offsetHeight - 8)}px`;
    menu.style.left = `${Math.max(8, Math.min(layer.start ? at.left : at.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 8))}px`;
    menu.querySelector<HTMLElement>("button:not(:disabled)")?.focus();
    const outside = (event: MouseEvent) => { if (!menu.contains(event.target as Node)) close(); };
    const onKey = (event: KeyboardEvent) => {
      const buttons = [...menu.querySelectorAll<HTMLElement>("button:not(:disabled)")];
      const index = buttons.indexOf(document.activeElement as HTMLElement);
      if (event.key === "Escape") { event.stopPropagation(); close(); }
      else if (event.key === "ArrowDown") { event.preventDefault(); buttons[(index + 1) % buttons.length]?.focus(); }
      else if (event.key === "ArrowUp") { event.preventDefault(); buttons[(index - 1 + buttons.length) % buttons.length]?.focus(); }
    };
    document.addEventListener("mousedown", outside, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", outside, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [layer]);
  return (
    <div ref={box} className="menu" role="menu">
      {layer.items.map((item, index) => item === "-" ? <div key={index} className="sep" /> : (
        <button key={index} role="menuitem" className={item.danger ? "danger" : ""} disabled={item.disabled} title={item.hint ?? ""} onClick={() => { close(); item.run(); }}>
          {item.icon ? <Icon name={item.icon} /> : null}<span className="menu-label">{item.label}</span>
          {/* A short hint is a shortcut or a state and is worth seeing; a long one is an explanation and stays a tooltip. */}
          {item.hint && item.hint.length <= 22 ? <span className="menu-hint">{item.hint}</span> : null}
        </button>
      ))}
    </div>
  );
}

// ---------------- feedback ----------------

export function toast(message: string, kind: "" | "error" = ""): void {
  const id = nextId++;
  layers.set((state) => ({ toasts: [...state.toasts, { id, message, kind }] }));
  const shown = kind === "error" ? 6000 : 2600;
  setTimeout(() => layers.set((state) => ({ toasts: state.toasts.map((item) => (item.id === id ? { ...item, leaving: true } : item)) })), shown - TOAST_LEAVE_MS);
  setTimeout(() => layers.set((state) => ({ toasts: state.toasts.filter((item) => item.id !== id) })), shown);
}

/** What attempt() gives back: the action's result, or `true` when it has none; `undefined` when it failed. */
export type Attempted<T> = [T] extends [void | null | undefined] ? true | undefined : T | undefined;

/** Runs an action and reports failure as a toast instead of an unhandled rejection. */
export async function attempt<T>(action: () => T | Promise<T>, successMessage?: string): Promise<Attempted<T>> {
  try {
    const result = await action();
    if (successMessage) toast(successMessage);
    return (result ?? true) as Attempted<T>;
  } catch (err) {
    toast(String((err as Error)?.message ?? err), "error");
    return undefined as Attempted<T>;
  }
}

export async function copyText(text: string, what = "Copied"): Promise<void> {
  await attempt(() => navigator.clipboard.writeText(text), what);
}

// ---------------- the host ----------------

/** Draws whatever is open. One per window, anywhere inside its root. */
export function OverlayHost() {
  const { dialogs, menu, toasts } = useStore(layers, (state) => state);
  return createPortal(
    <>
      {dialogs.map((layer) => <Dialog key={layer.id} layer={layer} />)}
      {menu ? <Menu key={nextMenuKey(menu)} layer={menu} /> : null}
      {toasts.length ? <div className="toasts" role="status" aria-live="polite">{toasts.map((item) => <div key={item.id} className={`toast ${item.kind} ${item.leaving ? "leaving" : ""}`}>{item.message}</div>)}</div> : null}
    </>,
    document.body,
  );
}

const menuKeys = new WeakMap<MenuLayer, number>();
function nextMenuKey(menu: MenuLayer): number {
  if (!menuKeys.has(menu)) menuKeys.set(menu, nextId++);
  return menuKeys.get(menu)!;
}
