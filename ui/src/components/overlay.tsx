// Things that float above a window: dialogs, menus and toasts. They are opened by calling a
// function (openDialog, openMenu, toast) from anywhere, an event handler included, and drawn by
// one <OverlayHost /> at the root of the window.
import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { trapFocus } from "../lib/keys";
import { createStore, useStore } from "../lib/store";
import { Icon, type IconName } from "./icons";

interface DialogLayer { id: number; build: (close: () => void) => ReactNode; className: string; opener: HTMLElement | null }
export interface MenuItem { label: string; icon?: IconName; danger?: boolean; disabled?: boolean; hint?: string; run: () => void }
export type MenuEntry = MenuItem | "-" | null | undefined | false;
interface MenuLayer { anchor: HTMLElement; items: (MenuItem | "-")[]; start?: boolean }
interface ToastItem { id: number; message: string; kind: "" | "error" }

const layers = createStore({ dialogs: [] as DialogLayer[], menu: null as MenuLayer | null, toasts: [] as ToastItem[] });
let nextId = 1;

// ---------------- dialogs ----------------

/**
 * Opens a dialog. `build` returns what is inside it and gets the function that closes it. State
 * that the dialog keeps belongs in a component of its own: openDialog((close) => <ReviewDialog close={close} />).
 * The first field marked autoFocus gets the focus; closing puts it back where it was.
 */
export function openDialog(build: (close: () => void) => ReactNode, extraClass = ""): { close: () => void } {
  const id = nextId++;
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const close = () => {
    if (!layers.get().dialogs.some((layer) => layer.id === id)) return;
    layers.set((state) => ({ dialogs: state.dialogs.filter((layer) => layer.id !== id) }));
    // After the dialog has left the page, so the focus does not land on something that is going away.
    setTimeout(() => { if (opener?.isConnected) opener.focus(); });
  };
  layers.set((state) => ({ dialogs: [...state.dialogs, { id, build, className: extraClass, opener }] }));
  return { close };
}

/** Whether a dialog is open: shortcuts of the page behind it do nothing meanwhile. */
export const dialogOpen = (): boolean => layers.get().dialogs.length > 0;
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
  const close = () => layers.set((state) => ({ dialogs: state.dialogs.filter((other) => other.id !== layer.id) }));
  const closeAndRestore = () => {
    close();
    setTimeout(() => { if (layer.opener?.isConnected) layer.opener.focus(); });
  };
  useEffect(() => {
    const el = box.current!;
    // Nothing inside asked for the focus: give it to the dialog, so Escape and Tab work at once.
    if (!el.contains(document.activeElement)) (el.querySelector<HTMLElement>("button, input, select, textarea, [tabindex]") ?? el).focus();
    // Closing puts the focus back on what opened the dialog (openDialog remembers it).
    return trapFocus(el, false);
  }, []);
  return (
    <div className="overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) closeAndRestore(); }}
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
          {item.icon ? <Icon name={item.icon} /> : null}{item.label}
        </button>
      ))}
    </div>
  );
}

// ---------------- feedback ----------------

export function toast(message: string, kind: "" | "error" = ""): void {
  const id = nextId++;
  layers.set((state) => ({ toasts: [...state.toasts, { id, message, kind }] }));
  setTimeout(() => layers.set((state) => ({ toasts: state.toasts.filter((item) => item.id !== id) })), kind === "error" ? 6000 : 2600);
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
      {toasts.length ? <div className="toasts" role="status" aria-live="polite">{toasts.map((item) => <div key={item.id} className={`toast ${item.kind}`}>{item.message}</div>)}</div> : null}
    </>,
    document.body,
  );
}

const menuKeys = new WeakMap<MenuLayer, number>();
function nextMenuKey(menu: MenuLayer): number {
  if (!menuKeys.has(menu)) menuKeys.set(menu, nextId++);
  return menuKeys.get(menu)!;
}
