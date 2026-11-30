import { layoutCall, SpeakerTracker, trackOrder, type Arrangement } from "../lib/call-layout.js";
import { callTiles, gridColumns, type CallTile, type VideoSource } from "../lib/call-model.js";
import type { CallPrefs } from "../lib/call-prefs.js";
import { h, placeChildren, setChildren } from "../lib/dom.js";
import { meterFraction, type SourceLevel } from "../lib/mic-report.js";
import type { Room } from "../lib/room.js";
import { t } from "../i18n/index.js";
import { banner } from "./layout.js";
import { icon } from "./icons.js";

interface TileView {
  el: HTMLElement;
  video: HTMLVideoElement;
  initial: HTMLElement;
  avatarNote: HTMLElement;
  caption: HTMLElement;
  pin: HTMLButtonElement;
  /** The level meter (the host's view only): a thin bar in the corner whose fill is scaled, so a reading never changes the layout. */
  meter: HTMLElement;
  meterFill: HTMLElement;
  /** The fill now shown, 0..1; falls slowly so a short peak can be seen. */
  meterShown: number;
  attached: VideoSource | null;
}

/** How far the shown level falls per reading (about ten a second). */
const METER_FALL = 0.08;

export interface CallStage {
  /** The picture area: the tiles of the conversation, or the "join" panel before somebody is in. */
  el: HTMLElement;
  /** "Nobody else is here yet" and the other states of the connection, as a live region. */
  status: HTMLElement;
  /** Errors and notes about the conversation, shown over the stage. */
  messages: HTMLElement;
  update: () => void;
  dispose: () => void;
}

/**
 * The conversation on the stage of the room page: before somebody joins, one "Join the conversation" button; then the tiles in the
 * viewer's layout (see `call-layout.ts`) with a bar for the person who presents. Tile elements (and the videos in them) live as long
 * as the tile does and are never moved: the layout is CSS (`order`, `data-role`), so a picture does not flicker when somebody starts
 * speaking or the layout changes. The controls (mute, camera, share, leave) are the toolbar's (`call-toolbar.ts`).
 */
export function callStage(room: Room, prefs: CallPrefs): CallStage {
  // `call-join` is the button of the old page and stays the id of the button; `join-conversation` names its label, so a test can click either.
  const joinLabel = h("span", { "data-testid": "join-conversation" });
  const joinButton = h("button", { type: "button", class: "btn btn-primary btn-large", "data-testid": "call-join", onclick: () => void room.joinConversation() }, joinLabel);
  const joinHint = h("p", { class: "stage-join-hint" });
  const joinMessages = h("div", { class: "banners" });
  const joinPanel = h("div", { class: "stage-join glass" }, h("h2", {}, t("call.title")), joinHint, joinButton, joinMessages);

  const status = h("p", { class: "stage-status glass", role: "status", "data-testid": "call-status" });
  const messages = h("div", { class: "stage-messages" });
  const soundButton = h("button", { type: "button", class: "btn btn-small", "data-testid": "call-sound", onclick: () => void room.call?.enableAudio() }, t("call.sound"));
  const presenterStop = h("button", { type: "button", class: "btn btn-small", "data-testid": "presenter-stop", onclick: () => void room.stopSharing() }, t("call.presenter.stop"));
  const presenterBar = h("div", { class: "presenter-bar glass", role: "status", "data-testid": "presenter-bar" }, icon("present"), h("span", {}, t("call.presenter.title")), presenterStop);
  const grid = h("div", { class: "call-grid", role: "list", "aria-label": t("call.grid"), "data-testid": "call-grid" });
  const el = h("div", { class: "call-stage" }, joinPanel, grid, presenterBar);

  const tiles = new Map<string, TileView>();
  const tracker = new SpeakerTracker();
  let shareOrder: string[] = [];
  let timer: number | null = null;

  function tileView(tile: CallTile): TileView {
    const cached = tiles.get(tile.key);
    if (cached) return cached;
    const video = h("video", { playsinline: true, autoplay: true, muted: true });
    video.muted = true; // the sound of a remote participant comes from the call's own audio elements
    const initial = h("strong");
    const avatarNote = h("small");
    const caption = h("figcaption", { class: "call-caption glass" });
    const pin = h("button", { type: "button", class: "call-tile-pin glass", "data-testid": `call-pin-${tile.key.replace(":", "-")}`, onclick: () => prefs.togglePin(tile.key) }, icon("pin"));
    const meterFill = h("span", { class: "call-meter-fill" });
    const meter = h("span", { class: "call-meter", role: "img", hidden: true, "data-testid": `call-meter-${tile.member.identity}` }, meterFill);
    const view: TileView = {
      el: h(
        "figure",
        { class: `call-tile call-tile-${tile.kind}`, role: "listitem", "data-testid": `call-tile-${tile.kind}-${tile.member.identity}` },
        video,
        h("div", { class: "call-avatar", "aria-hidden": "true" }, initial, avatarNote),
        meter,
        caption,
        pin,
      ),
      video,
      initial,
      avatarNote,
      caption,
      pin,
      meter,
      meterFill,
      meterShown: 0,
      attached: null,
    };
    tiles.set(tile.key, view);
    return view;
  }

  function updateTile(tile: CallTile): HTMLElement {
    const view = tileView(tile);
    if (view.attached !== tile.video) {
      view.attached?.detach(view.video);
      tile.video?.attach(view.video);
      view.attached = tile.video;
    }
    const { member } = tile;
    const mine = member.local;
    const host = room.roster.find((entry) => entry.participantId === member.identity)?.host === true;
    const micAlert = room.isHost && room.micAlerts.some((alert) => alert.participantId === member.identity);
    const name = tile.kind === "screen" ? t("call.tile.screen", { name: member.name }) : member.name;
    view.el.dataset.video = String(tile.video !== null);
    view.el.dataset.speaking = String(member.speaking);
    view.el.dataset.pinned = String(prefs.pinned === tile.key);
    view.initial.textContent = (member.name.trim()[0] ?? "?").toUpperCase();
    view.avatarNote.textContent = tile.kind === "camera" ? t("call.tile.noCamera") : "";
    const pinned = prefs.pinned === tile.key;
    view.pin.setAttribute("aria-pressed", String(pinned));
    view.pin.setAttribute("aria-label", t(pinned ? "call.unpin" : "call.pin", { name }));
    view.pin.title = t(pinned ? "call.unpin" : "call.pin", { name });
    // Levels are the host's tool (decision Q7): a guest sees no meter and no warning on any tile.
    const level: SourceLevel | null = room.isHost && tile.kind === "camera" ? (mine ? localLevel() : room.call?.sourceLevel(member.identity) ?? { kind: "unknown" }) : null;
    const metering = level !== null && member.micOn;
    view.meter.hidden = !metering;
    if (metering) {
      const kind = level.kind === "muted" ? "unknown" : level.kind;
      view.meter.dataset.level = kind;
      const label = t(`level.aria.${kind}`);
      if (view.meter.getAttribute("aria-label") !== label) view.meter.setAttribute("aria-label", label); // only on a change: a screen reader must not hear ten updates a second
    } else {
      view.meterShown = 0;
      view.meterFill.style.transform = "scaleY(0)";
    }
    const warning = metering && !mine && level !== null && (level.kind === "quiet" || level.kind === "silent" || level.kind === "clipping") ? level.kind : null;
    view.el.dataset.sourceLevel = warning ?? "";
    setChildren(
      view.caption,
      h("span", {}, name),
      warning ? h("span", { class: "tag call-tag-warn", "data-testid": `call-level-${member.identity}` }, t(`level.tag.${warning}`)) : null,
      mine && tile.kind === "camera" ? h("span", { class: "tag" }, t("call.tile.you")) : null,
      host && tile.kind === "camera" ? h("span", { class: "tag" }, t("call.tile.host")) : null,
      micAlert && tile.kind === "camera" ? h("span", { class: "tag tag-warn", "data-testid": `call-micalert-${member.identity}` }, t("mic.alert.tag")) : null,
      !member.micOn && tile.kind === "camera" ? h("span", { class: "tag call-tag-muted", "data-testid": `call-muted-${member.identity}` }, t("call.tile.muted")) : null,
    );
    return view.el;
  }

  /** The host's own microphone as the policy of their own client reads it (their tile has no report). */
  function localLevel(): SourceLevel {
    return { kind: room.micLevelState, peakDb: Number.NEGATIVE_INFINITY };
  }

  /** Draws one reading on the tile of `identity`; readings for a tile that has no visible meter are dropped. */
  function drawLevel(identity: string, peakDb: number): void {
    const view = tiles.get(`${identity}:camera`);
    if (!view || view.meter.hidden) return;
    view.meterShown = Math.max(meterFraction(peakDb), view.meterShown - METER_FALL);
    view.meterFill.style.transform = `scaleY(${view.meterShown.toFixed(2)})`;
  }

  const offOwnPeak = room.onPeak((peakDb) => drawLevel(room.creds.participantId, peakDb));
  let offRemote: (() => void) | null = null;
  let remoteOf: unknown = null;

  /** Puts the arrangement on the tiles: CSS variables and data attributes on the grid, a `data-role` and an `order` on each tile. */
  function apply(arrangement: Arrangement): void {
    grid.dataset.arrangement = arrangement.kind;
    if (arrangement.kind === "grid") {
      const count = arrangement.order.length;
      const columns = gridColumns(count);
      grid.style.setProperty("--call-cols", String(columns));
      grid.style.setProperty("--call-cols-narrow", String(count <= 2 ? 1 : 2));
      grid.style.setProperty("--call-rows", String(Math.max(1, Math.ceil(count / columns))));
      delete grid.dataset.side;
      arrangement.order.forEach((key, index) => {
        const view = tiles.get(key);
        if (!view) return;
        view.el.dataset.role = "tile";
        view.el.style.order = String(index);
      });
      return;
    }
    grid.dataset.side = arrangement.side;
    grid.dataset.strips = String(arrangement.strip.length);
    grid.style.setProperty("--strip-count", String(Math.max(1, arrangement.strip.length)));
    const main = tiles.get(arrangement.main);
    if (main) {
      main.el.dataset.role = "main";
      main.el.style.order = "0";
    }
    arrangement.strip.forEach((key, index) => {
      const view = tiles.get(key);
      if (!view) return;
      view.el.dataset.role = "strip";
      view.el.style.order = String(index + 1);
    });
  }

  /** The pictures this page has shown at some time. */
  const seen = new Set<string>();

  function update(): void {
    const call = room.call;
    if (!call) return;
    if (remoteOf !== call) {
      offRemote?.();
      remoteOf = call;
      offRemote = call.onLevel(drawLevel);
    }
    const inCall = call.state === "connected" || call.state === "reconnecting";
    const connecting = call.state === "connecting";
    // A device that is not recorded has no recording to prepare and nothing to promise about one.
    const callOnly = room.mode === "callOnly";
    const recordingKinds = room.recordingKinds;
    joinPanel.hidden = inCall;
    joinHint.textContent = t(callOnly ? "call.joinHint.callOnly" : "call.joinHint");
    joinButton.disabled = connecting || room.mode === "unsupported";
    joinLabel.textContent = connecting ? t("call.joining") : t("call.join");
    grid.hidden = !inCall;
    presenterBar.hidden = !(inCall && room.screenControls.stop);
    status.textContent = inCall ? (call.state === "reconnecting" ? t("call.state.reconnecting") : call.members.length <= 1 ? t(room.isHost ? "call.alone.host" : "call.alone") : "") : "";
    setChildren(joinMessages, room.permission === "denied" && !inCall ? banner("error", t("call.denied"), "call-denied") : null, !inCall && call.error ? banner("error", call.error, "call-error") : null);
    setChildren(
      messages,
      inCall && call.error ? banner("error", call.error, "call-error") : null,
      inCall && call.micMuted && call.micMutedByHost ? banner("info", t("call.muted.byHost"), "call-muted-by-host") : null,
      // Only when the echo policy joined this person muted: muting yourself is your own choice and needs no explanation.
      inCall && call.micMuted && call.micJoinedMuted && room.mode === "recorded" ? banner("info", t("call.joinedMuted"), "call-joined-muted") : null,
      // A toggle in the conversation never touches the recording: while one runs, say so next to the control.
      inCall && call.micMuted && recordingKinds.includes("audio") ? h("p", { class: "stage-chip glass", "data-testid": "call-mic-recorded" }, t("call.stillRecorded.mic")) : null,
      inCall && call.cameraMuted && call.hasCamera && recordingKinds.includes("camera") ? h("p", { class: "stage-chip glass", "data-testid": "call-camera-recorded" }, t("call.stillRecorded.camera")) : null,
      inCall && !call.hasCamera && room.permission === "granted" && room.mode === "recorded" ? h("p", { class: "stage-chip glass" }, t("call.noCamera")) : null,
      inCall && call.audioBlocked ? h("div", { class: "banner banner-warn" }, h("p", {}, t("call.soundBlocked")), soundButton) : null,
    );

    const wanted = inCall ? callTiles(call.members) : [];
    const keep = new Set(wanted.map((tile) => tile.key));
    // A pin on a picture that was there and is gone (a share that ended, somebody who left) ends with it; it must not come back on its own.
    for (const key of keep) seen.add(key);
    if (inCall && prefs.pinned !== null && seen.has(prefs.pinned) && !keep.has(prefs.pinned)) {
      prefs.togglePin(prefs.pinned); // the change of the pin updates the stage again
      return;
    }
    for (const [key, view] of tiles) {
      if (keep.has(key)) continue;
      view.attached?.detach(view.video);
      view.el.remove();
      tiles.delete(key);
      tracker.drop(key);
    }
    shareOrder = trackOrder(
      shareOrder,
      wanted.filter((tile) => tile.kind === "screen").map((tile) => tile.key),
    );
    // The viewer's own voice never makes their own picture dominant.
    const speaking = wanted.filter((tile) => tile.kind === "camera" && tile.member.speaking && !tile.member.local).map((tile) => tile.key);
    const speaker = tracker.update(performance.now(), speaking);
    if (timer !== null) window.clearTimeout(timer);
    timer = speaker.pendingMs === null ? null : window.setTimeout(update, speaker.pendingMs + 20);

    placeChildren(
      grid,
      wanted.map((tile) => updateTile(tile)),
    );
    apply(layoutCall({ tiles: wanted, mode: prefs.mode, pinned: prefs.pinned, speaker: speaker.active, shareOrder }));
  }

  return {
    el,
    status,
    messages,
    update,
    dispose: () => {
      offOwnPeak();
      offRemote?.();
      if (timer !== null) window.clearTimeout(timer);
    },
  };
}
