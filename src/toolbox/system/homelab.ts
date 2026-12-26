// The user's homelab, if they have one: the ssh name it answers to, and the Wi-Fi network on which
// that name is found without Tailscale. Both come from the settings (Advanced); nobody's home network
// is built in, and with no Wi-Fi set the tools only say how the homelab can be reached.

export interface Homelab {
  /** The ssh name (a Host in ~/.ssh/config). */
  host: string;
  /** The Wi-Fi network (its saved profile name) on which `host` is found without Tailscale; "" for none. */
  wifi: string;
}

let read: () => Partial<Homelab> | undefined = () => undefined;

/** Where the settings are read from, live: the daemon passes its config. */
export function useHomelab(source: () => Partial<Homelab> | undefined): void {
  read = source;
}

export function homelab(): Homelab {
  const given = read() ?? {};
  return { host: String(given.host ?? "").trim() || "home", wifi: String(given.wifi ?? "").trim() };
}
