// What the interface remembers on this device between runs (the inspector's width, the last
// folder, saved templates): small JSON values in the browser's local storage.
export const saved = {
  get<T>(key: string, fallback: T): T {
    try {
      const raw = localStorage.getItem(key);
      return raw == null ? fallback : ((JSON.parse(raw) as T | null) ?? fallback);
    } catch {
      return fallback;
    }
  },
  set(key: string, value: unknown): void {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // storage that is full or switched off only means the choice is not remembered
    }
  },
};
