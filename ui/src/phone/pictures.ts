// Pictures added to a task or a message on the phone. Each is made smaller here first (which also
// leaves out where it was taken) and sent to the computer in pieces, as its requests stay small.
import { createStore } from "../lib/store";
import { api, message } from "./api";
import { shell, toast } from "./state";

export const MOST_PICTURES = 6;
const LONGEST_SIDE = 1600;
const PIECE = 180_000;

export interface Picture { key: number; /** A copy on the phone, for the small preview. */ url: string; id?: string; state: "sending" | "ready" | "failed"; note?: string; file: Blob }
/** By what they belong to: "new", or a task's id. */
export const pictures = createStore<Record<string, Picture[]>>({});
let next = 1;

/** The Android app opens the gallery only once it says it can (window.SwitchyardApp.picksFiles). In a browser it always works. */
export const canPick = (): boolean => !shell || shell.picksFiles?.() === true;

const change = (where: string, key: number, fields: Partial<Picture>) => pictures.set((all) => ({ [where]: (all[where] ?? []).map((one) => (one.key === key ? { ...one, ...fields } : one)) }));

async function smaller(file: Blob): Promise<string> {
  const image = await createImageBitmap(file).catch(() => { throw new Error("This picture cannot be read."); });
  const scale = Math.min(1, LONGEST_SIDE / Math.max(image.width, image.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(image.width * scale));
  canvas.height = Math.max(1, Math.round(image.height * scale));
  const context = canvas.getContext("2d")!;
  // A picture with see-through parts would turn black there.
  context.fillStyle = "white";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  image.close();
  const address = canvas.toDataURL("image/jpeg", 0.85);
  return address.slice(address.indexOf(",") + 1);
}

async function send(where: string, one: Picture): Promise<void> {
  change(where, one.key, { state: "sending", note: undefined });
  try {
    const data = await smaller(one.file);
    let id: string | undefined;
    for (let at = 0; at < data.length; at += PIECE) ({ id } = await api<{ id: string }>("POST", "/pictures", { id, data: data.slice(at, at + PIECE), last: at + PIECE >= data.length }));
    change(where, one.key, { state: "ready", id });
  } catch (err) {
    change(where, one.key, { state: "failed", note: message(err) });
  }
}

export function addPictures(where: string, files: Blob[]): void {
  const have = pictures.get()[where] ?? [];
  const room = MOST_PICTURES - have.length;
  if (files.length > room) toast(`At most ${MOST_PICTURES} pictures at once.`);
  const added = files.slice(0, Math.max(0, room)).map((file): Picture => ({ key: next++, url: URL.createObjectURL(file), state: "sending", file }));
  pictures.set({ [where]: [...have, ...added] });
  // One after another: the computer takes only a few at a time.
  void added.reduce((before, one) => before.then(() => send(where, one)), Promise.resolve());
}
export const sendAgain = (where: string, one: Picture): void => void send(where, one);
export function dropPicture(where: string, key: number): void {
  const one = pictures.get()[where]?.find((picture) => picture.key === key);
  if (one) URL.revokeObjectURL(one.url);
  pictures.set((all) => ({ [where]: (all[where] ?? []).filter((picture) => picture.key !== key) }));
}
export const clearPictures = (where: string): void => { for (const one of pictures.get()[where] ?? []) dropPicture(where, one.key); };

/** The ids to send along; undefined when there are none, and null (with a word to the user) while one has not arrived. */
export function picturesOf(where: string): string[] | undefined | null {
  const all = pictures.get()[where] ?? [];
  if (!all.length) return undefined;
  if (all.some((one) => one.state === "sending")) { toast("A picture is still being sent. Try again in a moment."); return null; }
  if (all.some((one) => one.state === "failed")) { toast("A picture did not arrive. Send it again or remove it."); return null; }
  return all.map((one) => one.id!);
}
