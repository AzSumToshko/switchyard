// The daemon's end of the line into a sandbox: a TCP connection to the helper there, opened with
// a proof that this is the daemon that started it (door.cs.txt is the other end).
import { createHmac } from "node:crypto";
import { connect, isIPv4 } from "node:net";
import { lineReader, type Link, type LinkEvents } from "../helper";
import { BackendError } from "../protocol";

/** What the helper's nonce, signed with the sandbox's token, comes to. The token itself is never sent. */
export const proof = (token: string, nonce: string) => createHmac("sha256", token).update(nonce).digest("hex");

/** A sandbox is on a network inside this computer. An address it gives that lies elsewhere is not followed. */
export function isPrivate(address: string): boolean {
  if (!isIPv4(address)) return false;
  const [a, b] = address.split(".").map(Number) as [number, number];
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168);
}

export class Refused extends BackendError {}

/** One try. Fails when nobody listens yet; as Refused when somebody does who does not take the token. */
export function dial(at: { address: string; port: number }, token: string, events: LinkEvents, ms = 5000): Promise<Link> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: at.address, port: at.port, noDelay: true });
    // A sandbox that is simply gone says no goodbye.
    socket.setKeepAlive(true, 5000);
    let open = false;
    let why = "the connection to it was closed";
    const fail = (err: Error) => {
      clearTimeout(timer);
      socket.destroy();
      reject(err);
    };
    const timer = setTimeout(() => fail(new Error("the helper did not answer")), ms);
    const line = (text: string) => {
      if (open) return events.line(text);
      let message: any;
      try {
        message = JSON.parse(text);
      } catch {
        return fail(new Error("something else answers there"));
      }
      if (message.event === "hello") socket.write(`${JSON.stringify({ op: "hello", proof: proof(token, String(message.nonce)) })}\n`);
      else if (message.event === "refused") fail(new Refused("The helper in the sandbox refused the connection: its token is another one."));
      else if (message.event === "welcome") {
        clearTimeout(timer);
        open = true;
        resolve({ write: (out) => void socket.write(out), end: () => void socket.destroy() });
      }
    };
    socket.on("data", lineReader(line));
    socket.on("error", (err) => {
      why = err.message;
      if (!open) fail(err);
    });
    socket.on("close", () => (open ? events.ended(why) : fail(new Error(why))));
  });
}
