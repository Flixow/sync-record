import { layoutCall, SpeakerTracker, trackOrder, type Arrangement } from "../lib/call-layout.js";
import { callTiles, gridColumns, type CallTile, type VideoSource } from "../lib/call-model.js";
import type { CallPrefs } from "../lib/call-prefs.js";
import { h, placeChildren, setChildren } from "../lib/dom.js";
import { meterFraction, type SourceLevel } from "../lib/mic-report.js";
import type { Room } from "../lib/room.js";
import { t } from "../i18n/index.js";
import { banner } from "./layout.js";
import { icon } from "./icons.js";
import type { LaneNotice } from "./notice-lane.js";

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
  /** The card in the middle of the stage while nobody else is here (with the invite link for the host) or the connection is lost. */
  invite: HTMLElement;
  /** Notes about this person's microphone and camera in the conversation, for the notice lane (the room view orders them). */
  notices: Record<"mutedByHost" | "joinedMuted" | "micRecorded" | "cameraRecorded" | "noCamera", LaneNotice>;
  /** Errors of the conversation and the blocked sound, which ask for attention now: shown over the stage. */
  alerts: HTMLElement;
  update: () => void;
  dispose: () => void;
}

/**
 * The conversation on the stage of the room page: before somebody joins, one "Join the conversation" button; then the tiles in the
 * viewer's layout (see `call-layout.ts`) with a bar for the person who presents. Tile elements (and the videos in them) live as long
 * as the tile does and are never moved: the layout is CSS (`order`, `data-role`), so a picture does not flicker when somebody starts
 * speaking or the layout changes. In the floating layout one picture fills the window and the others float over it, your own one
 * last (bottom right, the picture-in-picture). The controls (mute, camera, share, leave) are the dock's (`call-toolbar.ts`).
 * `inviteLink` is the host's invite link, or null for somebody who has none to give.
 */
export function callStage(room: Room, prefs: CallPrefs, inviteLink: () => string | null): CallStage {
  // `call-join` is the button of the old page and stays the id of the button; `join-conversation` names its label, so a test can click either.
  const joinLabel = h("span", { "data-testid": "join-conversation" });
  const joinButton = h("button", { type: "button", class: "btn btn-primary btn-large", "data-testid": "call-join", onclick: () => void room.joinConversation() }, joinLabel);
  const joinHint = h("p", { class: "stage-join-hint" });
  const joinMessages = h("div", { class: "banners" });
  const joinPanel = h("div", { class: "stage-join glass" }, h("h2", {}, t("call.title")), joinHint, joinButton, joinMessages);

  // Nobody else here: a card over your own picture says so and offers the invite link; it also says when the connection is lost.
  // The card comes and goes with `hidden`, and a live region that has just appeared is not read out: the words go to `statusVoice`,
  // which is always rendered with the stage.
  const status = h("p", { class: "invite-title", "data-testid": "call-status" });
  const statusVoice = h("p", { class: "sr-only", role: "status", "data-testid": "call-status-voice" });
  const inviteBody = h("p", { class: "invite-body" });
  const copyLabel = h("span", {}, t("room.invite.copy"));
  let copiedTimer: number | null = null;
  const inviteCopy = h(
    "button",
    {
      type: "button",
      class: "btn btn-primary",
      "data-testid": "invite-copy",
      onclick: () => {
        const link = inviteLink();
        if (link === null) return;
        void navigator.clipboard.writeText(link).then(() => {
          copyLabel.textContent = t("room.invite.copied");
          if (copiedTimer !== null) window.clearTimeout(copiedTimer);
          copiedTimer = window.setTimeout(() => (copyLabel.textContent = t("room.invite.copy")), 2000);
        });
      },
    },
    icon("link"),
    copyLabel,
  );
  const invite = h("div", { class: "stage-invite glass", "data-testid": "call-invite" }, h("span", { class: "invite-icon", "aria-hidden": "true" }, icon("people")), status, inviteBody, inviteCopy);

  const soundButton = h("button", { type: "button", class: "btn btn-small", "data-testid": "call-sound", onclick: () => void room.call?.enableAudio() }, t("call.sound"));
  const soundBlocked = h("div", { class: "banner banner-warn" }, h("p", {}, t("call.soundBlocked")), soundButton);
  const alerts = h("div", { class: "stage-messages" });
  const note = (testId: string, text: string): HTMLElement => h("p", { class: "lane-note", role: "status", "data-testid": testId }, text);
  const mutedByHost = h("div", { class: "banner banner-info", role: "status", "data-testid": "call-muted-by-host" }, t("call.muted.byHost"));
  const joinedMuted = h("div", { class: "banner banner-info", role: "status", "data-testid": "call-joined-muted" }, t("call.joinedMuted"));
  const micRecorded = note("call-mic-recorded", t("call.stillRecorded.mic"));
  const cameraRecorded = note("call-camera-recorded", t("call.stillRecorded.camera"));
  const noCamera = note("call-no-camera", t("call.noCamera"));
  const notices: CallStage["notices"] = {
    mutedByHost: { el: mutedByHost, title: () => t("lane.call.mutedByHost"), tone: "info", icon: "micOff" },
    joinedMuted: { el: joinedMuted, title: () => t("lane.call.joinedMuted"), tone: "info", icon: "micOff" },
    micRecorded: { el: micRecorded, title: () => t("lane.call.micRecorded"), tone: "info", icon: "micOff" },
    cameraRecorded: { el: cameraRecorded, title: () => t("lane.call.cameraRecorded"), tone: "info", icon: "cameraOff" },
    noCamera: { el: noCamera, title: () => t("lane.call.noCamera"), tone: "info", icon: "cameraOff" },
  };
  for (const quiet of [invite, mutedByHost, joinedMuted, micRecorded, cameraRecorded, noCamera]) quiet.hidden = true;
  const presenterStop = h("button", { type: "button", class: "btn btn-small", "data-testid": "presenter-stop", onclick: () => void room.stopSharing() }, t("call.presenter.stop"));
  const presenterBar = h("div", { class: "presenter-bar glass", role: "status", "data-testid": "presenter-bar" }, icon("present"), h("span", {}, t("call.presenter.title")), presenterStop);
  const grid = h("div", { class: "call-grid", role: "list", "aria-label": t("call.grid"), "data-testid": "call-grid" });
  const el = h("div", { class: "call-stage" }, joinPanel, grid, presenterBar, statusVoice);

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

  /**
   * Puts the arrangement on the tiles: CSS variables and data attributes on the grid, a `data-role` and an `order` on each tile.
   * `own` is the viewer's own camera tile: it goes first in the strip, which in the floating layout is the corner nearest the dock.
   */
  function apply(arrangement: Arrangement, own: string | null): void {
    grid.dataset.arrangement = arrangement.kind;
    grid.dataset.count = String(tiles.size);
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
    const strip = own !== null && arrangement.strip.includes(own) ? [own, ...arrangement.strip.filter((key) => key !== own)] : arrangement.strip;
    strip.forEach((key, index) => {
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
    const alone = call.state === "connected" && call.members.length <= 1;
    const reconnecting = call.state === "reconnecting";
    invite.hidden = !(alone || reconnecting);
    invite.dataset.state = reconnecting ? "reconnecting" : "alone";
    const said = reconnecting ? t("call.state.reconnecting") : alone ? t("call.alone.title") : "";
    if (status.textContent !== said) status.textContent = statusVoice.textContent = said;
    const hostInvite = alone && room.isHost && inviteLink() !== null;
    inviteBody.hidden = !hostInvite;
    inviteBody.textContent = hostInvite ? t(room.session.settings.lobby ? "call.alone.lobby" : "call.alone.invite") : "";
    inviteCopy.hidden = !hostInvite;
    setChildren(joinMessages, room.permission === "denied" && !inCall ? banner("error", t("call.denied"), "call-denied") : null, !inCall && call.error ? banner("error", call.error, "call-error") : null);
    setChildren(alerts, inCall && call.error ? banner("error", call.error, "call-error") : null, inCall && call.audioBlocked ? soundBlocked : null);
    mutedByHost.hidden = !(inCall && call.micMuted && call.micMutedByHost);
    // Only when the echo policy joined this person muted: muting yourself is your own choice and needs no explanation.
    joinedMuted.hidden = !(inCall && call.micMuted && call.micJoinedMuted && room.mode === "recorded");
    // A toggle in the conversation never touches the recording: while one runs, say so.
    micRecorded.hidden = !(inCall && call.micMuted && recordingKinds.includes("audio"));
    cameraRecorded.hidden = !(inCall && call.cameraMuted && call.hasCamera && recordingKinds.includes("camera"));
    noCamera.hidden = !(inCall && !call.hasCamera && room.permission === "granted" && room.mode === "recorded");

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
    apply(layoutCall({ tiles: wanted, mode: prefs.mode, pinned: prefs.pinned, speaker: speaker.active, shareOrder }), wanted.find((tile) => tile.kind === "camera" && tile.member.local)?.key ?? null);
  }

  return {
    el,
    invite,
    notices,
    alerts,
    update,
    dispose: () => {
      offOwnPeak();
      offRemote?.();
      if (timer !== null) window.clearTimeout(timer);
      if (copiedTimer !== null) window.clearTimeout(copiedTimer);
    },
  };
}
