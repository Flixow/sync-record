import { isLayoutMode, type LayoutMode } from "./call-layout.js";

const MODE_KEY = "syncrecord.callLayout";
const pinKey = (sid: string): string => `syncrecord.callPin.${sid}`;

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // the choice lasts until the page is closed
  }
}

/**
 * What this viewer chose for the conversation stage: the layout mode and the pinned tile. Both are the viewer's own and stay in
 * this browser: nothing is sent to the others, and nothing here changes what is recorded.
 */
export class CallPrefs {
  mode: LayoutMode;
  pinned: string | null;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly sid: string) {
    const stored = read(MODE_KEY);
    this.mode = isLayoutMode(stored) ? stored : "auto";
    this.pinned = read(pinKey(sid));
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  setMode(mode: LayoutMode): void {
    this.mode = mode;
    write(MODE_KEY, mode);
    this.changed();
  }

  /** Pins `key`; pinning the pinned tile again unpins it. */
  togglePin(key: string): void {
    this.pinned = this.pinned === key ? null : key;
    write(pinKey(this.sid), this.pinned);
    this.changed();
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }
}
