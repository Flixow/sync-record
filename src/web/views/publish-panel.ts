import { MIN_CHAPTERS, type ChapterIssue } from "../../shared/chapters.js";
import { refreshChapterBlock } from "../../shared/publish.js";
import { copyField } from "../lib/clipboard.js";
import { h, setChildren } from "../lib/dom.js";
import type { ChaptersReport, ProjectApi, ProjectState, PublishDraftReport } from "../lib/project-api.js";
import { t } from "../i18n/index.js";
import { banner } from "./layout.js";
import type { ModelPlace, ModelPlaceView, ResultUse } from "../../shared/model-results.js";
import { formatWhen, modelControl } from "./model-control.js";
import { thumbnailSection } from "./thumbnail-section.js";

export interface PublishPanelHooks {
  /** Runs a call that changes the project or reads from it: shows its error and refreshes the page's state. */
  run: (action: () => Promise<unknown>) => Promise<void>;
}

export interface PublishPanel {
  el: HTMLElement;
  /** The page's latest state: the transcript status, the thumbnail jobs and whether there is a picture. */
  update(state: ProjectState): void;
  /** The cut may have changed since the chapters and the draft were read: read them again (a read, never a request to the model). */
  refresh(): void;
  dispose(): void;
}

/** What a failed request says: that the result kept before stays, or (nothing kept) that the rules' result is what there is. */
function failedText(view: ModelPlaceView, fallback: "pj.pub.chapters.llm.failed" | "pj.pub.llm.failed"): string {
  return view.kept === null ? t(fallback) : t("model.failedKept", { when: formatWhen(view.kept.createdAtMs) });
}

function issueText(issue: ChapterIssue): string {
  switch (issue.code) {
    case "too-few":
      return t("pj.pub.issue.tooFew", { min: MIN_CHAPTERS, count: issue.count });
    case "bad-start":
      return t("pj.pub.issue.badStart", { n: issue.chapter });
    case "no-title":
      return t("pj.pub.issue.noTitle", { n: issue.chapter });
    case "first-not-zero":
      return t("pj.pub.issue.firstNotZero");
    case "not-ascending":
      return t("pj.pub.issue.notAscending", { n: issue.chapter, prev: issue.chapter - 1 });
    case "too-close":
      return t("pj.pub.issue.tooClose", { n: issue.chapter, prev: issue.chapter - 1 });
    case "last-too-short":
      return t("pj.pub.issue.lastTooShort");
  }
}

function readonlyInput(value: string, testId: string, label: string): HTMLInputElement {
  const input = h("input", { type: "text", readonly: true, "data-testid": testId, "aria-label": label });
  input.value = value;
  return input;
}

function readonlyArea(value: string, rows: number, testId: string, label: string): HTMLTextAreaElement {
  const area = h("textarea", { class: "pub-text", readonly: true, rows: String(rows), "data-testid": testId, "aria-label": label });
  area.value = value;
  return area;
}

/** A button that copies a read-only field and says so for a moment. */
function copyButton(field: HTMLInputElement | HTMLTextAreaElement, testId: string, label: string): HTMLButtonElement {
  const button = h(
    "button",
    {
      type: "button",
      class: "btn btn-small",
      "data-testid": testId,
      onclick: () =>
        void copyField(field).then((copied) => {
          if (!copied) return;
          button.textContent = t("pj.pub.copied");
          window.setTimeout(() => {
            button.textContent = label;
          }, 1500);
        }),
    },
    label,
  );
  return button;
}

/**
 * Publishing helpers: the chapters of the edited program as YouTube wants them, a draft title and description, and the
 * thumbnail (thumbnail-section.ts). Everything is made on the server from the transcript and the recording; the local
 * language model is only asked by the buttons that name it, one request per click (model-control.ts).
 */
export function publishPanel(api: ProjectApi, hooks: PublishPanelHooks): PublishPanel {
  let ready = false;
  let picture = false;
  let chapters: ChaptersReport | null = null;
  let chaptersKey = "";
  let draft: PublishDraftReport | null = null;
  let drafting = false;
  let titling = false;
  let disposed = false;

  const needTranscript = h("p", { class: "hint", "data-testid": "pj-pub-need-transcript", hidden: true }, t("pj.pub.needTranscript"));

  // chapters
  const chaptersHost = h("div", { class: "stack", "data-testid": "pj-pub-chapters" });
  const refreshButton = h("button", { type: "button", class: "btn btn-small", "data-testid": "pj-pub-chapters-refresh", disabled: true, onclick: () => void hooks.run(loadAll) }, t("pj.pub.chapters.refresh"));

  async function loadChapters(): Promise<void> {
    chapters = await api.chapters();
    if (!disposed) renderChapters();
  }

  const loadAll = async (): Promise<void> => {
    await Promise.all([loadChapters(), loadDraft()]);
    thumbnail.reload();
  };

  /** The person's choice between the model's kept result and the rules' result of a place, or throwing the kept one away: no request to the model. */
  const choose = (place: ModelPlace, use: ResultUse, reload: () => Promise<void>): void => void hooks.run(async () => { await api.useResult(place, use); await reload(); });
  const throwAway = (place: ModelPlace, reload: () => Promise<void>): void => void hooks.run(async () => { await api.discardResult(place); await reload(); });

  // the chapter titles by the language model: one request per click
  const chaptersModel = modelControl("chapters", "pj-pub-chapters-llm", () => titleChapters(), { onUse: (use) => choose("chapters", use, loadChapters), onDiscard: () => throwAway("chapters", loadChapters) });

  function titleChapters(): void {
    titling = true;
    chaptersModel.allow(ready, true);
    void hooks.run(async () => {
      try {
        chapters = await api.titleChapters();
      } finally {
        titling = false;
        if (!disposed) {
          chaptersModel.allow(ready, false);
          renderChapters();
        }
      }
    });
  }

  function renderChapters(): void {
    const report = chapters;
    if (!report) {
      setChildren(chaptersHost);
      return;
    }
    chaptersModel.show(report.model);
    const note = report.llmAsked ? banner(report.llmUsed ? "info" : "warn", report.llmUsed ? t("pj.pub.chapters.llm.used") : failedText(report.model, "pj.pub.chapters.llm.failed"), "pj-pub-chapters-llm-note") : null;
    note?.setAttribute("data-state", report.llmUsed ? "used" : "failed");
    const text = readonlyArea(report.text, Math.min(12, Math.max(3, report.chapters.length)), "pj-pub-chapters-text", t("pj.pub.chapters"));
    setChildren(
      chaptersHost,
      note,
      report.chapters.length === 0 ? h("p", { class: "hint", "data-testid": "pj-pub-chapters-none" }, t("pj.pub.chapters.none")) : text,
      report.validation.ok
        ? banner("ok", t("pj.pub.chapters.ok"), "pj-pub-chapters-ok")
        : h("div", { class: "banner banner-warn", role: "status", "data-testid": "pj-pub-chapters-issues" }, h("p", {}, t("pj.pub.chapters.bad")), h("ul", {}, ...report.validation.issues.map((issue) => h("li", { "data-code": issue.code }, issueText(issue))))),
      report.chapters.length === 0 ? null : h("div", { class: "row" }, copyButton(text, "pj-pub-chapters-copy", t("pj.pub.chapters.copy"))),
    );
  }

  // title and description
  const draftButton = h("button", { type: "button", class: "btn btn-primary", "data-testid": "pj-pub-draft", disabled: true, onclick: () => makeDraft(false) }, t("pj.pub.draft.make"));
  const draftModel = modelControl("draft", "pj-pub-llm", () => makeDraft(true), {
    onUse: (use) => choose("draft", use, loadDraft),
    onDiscard: () =>
      throwAway("draft", async () => {
        // the rules' draft takes its place on the page: one request, not to the model
        draft = await api.publishDraft(false);
        if (!disposed) renderDraft();
      }),
  });
  const draftHost = h("div", { class: "stack", "data-testid": "pj-pub-draft-result" });

  /** What the server keeps of the draft: shown after a reload; with nothing kept, the draft on the page (if any) stays and only the estimate is updated. */
  async function loadDraft(): Promise<void> {
    const read = await api.readDraft();
    if (disposed) return;
    draft = read.draft !== null || draft === null ? read : followCut(draft, read);
    renderDraft();
  }

  /**
   * Nothing is kept, so the server has no draft to give: the one on the page (the rules') stays, and its chapter block follows the cut as it is now, the way the
   * server does it for a kept draft. When the block cannot be rebuilt safely the draft is marked and Copy of its description is blocked.
   */
  function followCut(shown: PublishDraftReport, read: PublishDraftReport): PublishDraftReport {
    if (shown.draft === null) return { ...shown, model: read.model };
    const rebuilt = refreshChapterBlock(shown.draft.description, shown.chapters, read.chapters, shown.language);
    if (rebuilt.status === "blocked") return { ...shown, model: read.model, chapterBlock: { status: "blocked", reason: rebuilt.reason } };
    return {
      ...shown,
      draft: { ...shown.draft, description: rebuilt.description },
      chapters: read.chapters,
      validation: read.validation,
      model: read.model,
      chapterBlock: rebuilt.status === "updated" || shown.chapterBlock.status === "updated" ? { status: "updated", reason: null } : { status: "current", reason: null },
    };
  }

  function makeDraft(model: boolean): void {
    drafting = true;
    draftButton.disabled = true;
    draftModel.allow(ready, true);
    renderDraft();
    void hooks.run(async () => {
      try {
        // asking for the rules' draft while the model's kept one is selected is choosing the rules' result: say so to the server, so the page and the file agree
        if (!model && draft?.model.kept?.use === "model") await api.useResult("draft", "rules");
        draft = await api.publishDraft(model);
      } finally {
        drafting = false;
        if (!disposed) {
          draftButton.disabled = !ready;
          draftModel.allow(ready, false);
          renderDraft();
        }
      }
    });
  }

  function renderDraft(): void {
    if (drafting) {
      setChildren(draftHost, h("p", { class: "hint", "data-testid": "pj-pub-drafting" }, t("pj.pub.draft.working")));
      return;
    }
    const result = draft;
    if (result) draftModel.show(result.model);
    if (!result || result.draft === null) {
      setChildren(draftHost);
      return;
    }
    const llm = result.llmUsed ? "used" : "failed";
    const tags = readonlyInput(result.draft.tags.join(", "), "pj-pub-tags", t("pj.pub.tags"));
    const note = result.llmAsked ? banner(llm === "used" ? "info" : "warn", llm === "used" ? t("pj.pub.llm.used") : failedText(result.model, "pj.pub.llm.failed"), "pj-pub-llm-note") : null;
    note?.setAttribute("data-state", llm);
    const blocked = result.chapterBlock.status === "blocked";
    setChildren(
      draftHost,
      note,
      h("h5", {}, t("pj.pub.titles")),
      ...result.draft.titles.map((title) => {
        const input = readonlyInput(title, "pj-pub-title", t("pj.pub.titles"));
        return h("div", { class: "row pub-row" }, input, copyButton(input, "pj-pub-title-copy", t("pj.pub.copy")));
      }),
      h("h5", {}, t("pj.pub.description")),
      blocked ? descriptionBlocked(result.chapterBlock.reason) : descriptionShown(result),
      result.draft.tags.length === 0 ? null : h("h5", {}, t("pj.pub.tags")),
      result.draft.tags.length === 0 ? null : h("div", { class: "row pub-row" }, tags, copyButton(tags, "pj-pub-tags-copy", t("pj.pub.tags.copy"))),
    );
  }

  /** The description with the chapter block of the cut as it is now, and Copy. A kept draft says its block was rebuilt in the line of its model control; a draft with no kept result says it here. */
  function descriptionShown(result: PublishDraftReport): HTMLElement {
    const description = readonlyArea(result.draft?.description ?? "", 10, "pj-pub-description", t("pj.pub.description"));
    return h(
      "div",
      { class: "stack" },
      result.chapterBlock.status === "updated" && result.model.kept === null ? h("p", { class: "hint", "data-testid": "pj-pub-draft-times" }, t("pj.pub.draft.times")) : null,
      description,
      h("div", { class: "row" }, copyButton(description, "pj-pub-description-copy", t("pj.pub.copy"))),
    );
  }

  /** The chapter block cannot be rebuilt safely: no text to copy from, Copy is off, the reason in words and a new draft on offer. */
  function descriptionBlocked(reason: "changed" | "too-long" | null): HTMLElement {
    const why = h("div", { class: "banner banner-warn", role: "status", id: "pj-pub-draft-blocked", "data-testid": "pj-pub-draft-blocked", "data-reason": reason ?? "" }, h("p", {}, t("pj.pub.draft.blocked")), h("p", {}, t(reason === "too-long" ? "pj.pub.draft.blocked.long" : "pj.pub.draft.blocked.changed")), h("p", {}, t("pj.pub.draft.blocked.offer")));
    const off = h("button", { type: "button", class: "btn btn-small", disabled: true, "aria-describedby": "pj-pub-draft-blocked", "data-testid": "pj-pub-description-copy" }, t("pj.pub.copy"));
    const rules = h("button", { type: "button", class: "btn btn-small", "data-testid": "pj-pub-draft-blocked-rules", disabled: !ready, onclick: () => makeDraft(false) }, t("pj.pub.draft.blocked.rules"));
    return h("div", { class: "stack" }, why, h("div", { class: "row" }, off, rules));
  }

  // thumbnail
  const thumbnail = thumbnailSection(api, { run: hooks.run, title: () => draft?.draft?.titles[0] });

  function update(next: ProjectState): void {
    ready = next.project.transcript.status === "done";
    picture = next.project.sources.some((source) => source.hasVideo && (source.kind === "camera" || source.kind === "screen"));
    needTranscript.hidden = ready;
    refreshButton.disabled = !ready;
    draftButton.disabled = !ready || drafting;
    chaptersModel.configure(next.settings);
    chaptersModel.allow(ready, titling);
    draftModel.configure(next.settings);
    draftModel.allow(ready, drafting);
    if (ready) {
      const at = String(next.project.transcript.atMs);
      if (at !== chaptersKey) {
        chaptersKey = at;
        void hooks.run(loadAll);
      }
    }
    thumbnail.update(next, ready, picture);
  }

  renderChapters();
  renderDraft();

  const el = h(
    "div",
    { class: "stack", "data-testid": "pj-publish" },
    h("p", { class: "hint" }, t("pj.pub.lead")),
    needTranscript,
    h("div", { class: "ex-block", "data-testid": "pj-pub-chapters-block" }, h("div", { class: "row" }, h("h4", {}, t("pj.pub.chapters")), refreshButton), h("p", { class: "hint" }, t("pj.pub.chapters.hint")), chaptersModel.el, chaptersHost),
    h(
      "div",
      { class: "ex-block", "data-testid": "pj-pub-draft-block" },
      h("h4", {}, t("pj.pub.draft")),
      h("div", { class: "row" }, draftButton),
      draftModel.el,
      draftHost,
    ),
    thumbnail.el,
  );

  return {
    el,
    update,
    refresh() {
      if (ready) void hooks.run(() => Promise.all([loadChapters(), loadDraft()]));
    },
    dispose() {
      disposed = true;
      thumbnail.dispose();
      el.replaceChildren();
    },
  };
}
