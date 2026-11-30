import { commit, newHistory, redo, sameEdl, undo, type Edl, type History } from "../../shared/edl.js";
import { Autosave, type SaveStatus } from "./autosave.js";
import type { EdlBackend, EdlFile } from "./project-api.js";

export { RETRY_DELAY_MS, SAVE_DELAY_MS, type SaveStatus } from "./autosave.js";

/**
 * The edit of one project in the browser: the undo history, the revision it was last saved at and the saving itself.
 * Components read `edl` and listen with `subscribe`; they change it with `apply`, `undo` and `redo`.
 */
export class EditState {
  private history: History;
  private saved: Edl;
  private revision: number;
  private trimmed: EdlFile["autoTrim"];
  private readonly listeners = new Set<() => void>();
  private readonly autosave: Autosave;

  constructor(
    private readonly backend: EdlBackend,
    /** Length of the project timeline in ms; cuts are clipped to it. */
    readonly durationMs: number,
    initial: EdlFile,
  ) {
    this.history = newHistory({ removed: initial.removed });
    this.saved = this.history.present;
    this.revision = initial.rev;
    this.trimmed = initial.autoTrim;
    this.autosave = new Autosave(
      {
        isSaved: () => sameEdl(this.history.present, this.saved),
        store: async () => {
          const sent = this.history.present;
          const file = await this.backend.saveEdl(this.revision, sent.removed);
          this.revision = file.rev;
          this.trimmed = file.autoTrim;
          this.saved = sent;
        },
        // the server's edit wins; the local history, built on a stale one, is dropped
        reload: async () => {
          const file = await this.backend.edl();
          this.history = newHistory({ removed: file.removed });
          this.saved = this.history.present;
          this.revision = file.rev;
          this.trimmed = file.autoTrim;
        },
      },
      () => this.emit(),
    );
  }

  get edl(): Edl {
    return this.history.present;
  }

  /** Revision of the saved file this state was last in step with. */
  get rev(): number {
    return this.revision;
  }

  /** The cut the server made by itself when the recordings were prepared (the wait before the second participant), if it did. It may have been restored since: look at `edl`. */
  get autoTrim(): EdlFile["autoTrim"] {
    return this.trimmed;
  }

  get status(): SaveStatus {
    return this.autosave.status;
  }

  /** True after the server's edit replaced the local one (someone saved another version meanwhile); cleared by the next change. */
  get conflict(): boolean {
    return this.autosave.conflict;
  }

  get canUndo(): boolean {
    return this.history.past.length > 0;
  }

  get canRedo(): boolean {
    return this.history.future.length > 0;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Makes `next` the edit; an unchanged value is not recorded. */
  apply(next: Edl): void {
    this.move(commit(this.history, next));
  }

  undo(): void {
    this.move(undo(this.history));
  }

  redo(): void {
    this.move(redo(this.history));
  }

  /**
   * Takes over a newer saved version when this copy has no unsaved change: the server writes the automatic trim when the
   * recordings are prepared, which can be after the page opened the cut list. An edit in progress is left alone (its save would
   * meet the conflict check instead).
   */
  async pull(): Promise<void> {
    if (this.autosave.busy || !sameEdl(this.history.present, this.saved)) return;
    const file = await this.backend.edl();
    if (file.rev <= this.revision || this.autosave.busy || !sameEdl(this.history.present, this.saved)) return;
    this.history = newHistory({ removed: file.removed });
    this.saved = this.history.present;
    this.revision = file.rev;
    this.trimmed = file.autoTrim;
    this.emit();
  }

  /** Saves now when there is something unsaved; resolves when nothing is left to save (or the save failed). */
  flush(): Promise<void> {
    return this.autosave.flush();
  }

  /** Last chance while the page is being left: one request that may outlive it. */
  saveOnLeave(): void {
    if (this.autosave.busy || sameEdl(this.history.present, this.saved)) return;
    this.autosave.cancelTimer();
    void this.backend.saveEdl(this.revision, this.history.present.removed, true).catch(() => undefined);
  }

  /** Saves what is pending and stops the timers; the listeners stay registered by their owners. */
  dispose(): void {
    this.autosave.dispose();
    this.listeners.clear();
  }

  private move(history: History): void {
    if (history === this.history) return;
    this.history = history;
    this.autosave.changed();
  }

  private emit(): void {
    for (const listener of [...this.listeners]) listener();
  }
}
