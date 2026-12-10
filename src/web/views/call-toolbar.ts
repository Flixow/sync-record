import { LAYOUT_MODES, type LayoutMode } from "../lib/call-layout.js";
import type { CallPrefs } from "../lib/call-prefs.js";
import { h } from "../lib/dom.js";
import type { Room } from "../lib/room.js";
import { t, type MessageKey } from "../i18n/index.js";
import { callAudioPanel } from "./call-audio-panel.js";
import { icon, type IconName } from "./icons.js";
import { popover } from "./popover.js";
import { studioPanel } from "./studio-panel.js";

const MODE_ICON: Record<LayoutMode, IconName> = { auto: "auto", grid: "grid", spotlight: "spotlight", sidebar: "sidebar" };

export interface CallControls {
  /** The controls of the conversation for the dock: microphone and camera with the devices menu, share, sound, studio, more. */
  el: HTMLElement;
  /** Leave the conversation: the dock's last item, after the panels. */
  leave: HTMLButtonElement;
  update: () => void;
  /** Opens the devices popover when it is closed (the take banner's "Finish preparing", and once while the setup is incomplete). */
  openSetup: () => void;
  dispose: () => void;
}

/**
 * A dock item: an icon over a short label. The label names the control; `aria-label` (set by `face`) says what a press does now,
 * as before the dock had labels (ADR 0001, D16: the accessible names and their state stay).
 */
export function dockButton(testId: string, classes: string, label: MessageKey, onclick: () => void): HTMLButtonElement {
  return h(
    "button",
    { type: "button", class: `dock-btn ${classes}`.trim(), "data-testid": testId, onclick },
    h("span", { class: "dock-icon" }),
    h("span", { class: "dock-label", "aria-hidden": "true" }, t(label)),
  );
}

/**
 * Sets the icon, the accessible name and (for a toggle whose label says its state) the visible label of a dock item without rebuilding
 * it, so a press and a focus survive. The name always contains the visible label (WCAG 2.5.3), so a voice command of what is on screen works.
 */
export function face(button: HTMLButtonElement, name: IconName, label: string, visible?: string): void {
  if (button.dataset.icon !== name) {
    button.dataset.icon = name;
    button.querySelector(".dock-icon")?.replaceChildren(icon(name));
  }
  const text = button.querySelector(".dock-label");
  if (visible !== undefined && text && text.textContent !== visible) text.textContent = visible;
  button.setAttribute("aria-label", label);
  button.title = label;
}

/**
 * The controls of the conversation in the floating dock (S-1127, direction B): microphone and camera, each with a caret that opens
 * the devices menu, one screen share toggle, sound, studio, a "more" menu (the layout, the explanations that used to sit above the
 * controls, plus what the room adds) and leave in red. Every control keeps its test id; the share toggle is `share-screen` while
 * nothing is shared and `stop-sharing` while it is. Outside the conversation the devices menu has an item of its own.
 * On a phone the dock keeps only what fits; the "more" menu then also holds the devices, sound and studio (CSS `menu-narrow`).
 * Ctrl/Cmd+D toggles the microphone and Ctrl/Cmd+E the camera, as in other conversation tools.
 * `setupBody` is the content of the devices popover. `moreItems` are added to the "more" menu (the host's "End session").
 */
export function callControls(room: Room, prefs: CallPrefs, setupBody: HTMLElement, moreItems: readonly Node[]): CallControls {
  const muteButton = dockButton("call-mute", "", "tb.label.mic", () => void room.call?.toggleMic());
  const cameraButton = dockButton("call-camera", "", "tb.label.camera", () => void room.call?.toggleCamera());
  const shareButton = dockButton("share-screen", "dock-share", "tb.label.share", () => {
    const stopping = room.screenControls.stop;
    void (stopping ? room.stopSharing() : room.shareScreen()).then(() => shareButton.focus());
  });
  const leaveButton = dockButton("call-leave", "dock-leave", "tb.label.leave", () => void room.call?.leave());

  // The device setup (microphone and camera choice, level, headphones, storage) is one popover; it works before the call too. In the
  // conversation it opens from the carets of the microphone and the camera; outside it, its own button is a whole dock item.
  const setupButton = dockButton("call-devices", "dock-devices", "tb.label.devices", () => setupMenu.toggle(setupButton));
  setupButton.append(h("span", { class: "dock-caret-icon", "aria-hidden": "true" }, icon("chevronDown")));
  const cameraCaret = h(
    "button",
    { type: "button", class: "dock-caret", "data-testid": "call-devices-camera", "aria-label": t("tb.devices.camera"), title: t("tb.devices.camera"), "aria-haspopup": "dialog", "aria-expanded": "false", onclick: () => setupMenu.toggle(cameraCaret) },
    icon("chevronDown"),
  );
  setupButton.setAttribute("aria-haspopup", "dialog");
  setupButton.setAttribute("aria-expanded", "false");
  face(setupButton, "setup", t("call.devices"));
  const micGroup = h("div", { class: "dock-split" }, muteButton, setupButton);
  const cameraGroup = h("div", { class: "dock-split" }, cameraButton, cameraCaret);
  const setupMenu = popover(t("call.devices"), h("div", { class: "popover-wide popover-tall" }, setupBody), micGroup, cameraGroup);
  setupMenu.el.classList.add("dock-pair");

  // Sound settings (microphone gain and listening volumes) live in a popover of their own.
  const audio = callAudioPanel(() => room.call);
  const audioButton = dockButton("call-audio-menu", "dock-wide", "tb.label.sound", () => audioMenu.toggle(audioButton));
  audioButton.setAttribute("aria-haspopup", "dialog");
  audioButton.setAttribute("aria-expanded", "false");
  face(audioButton, "volume", t("call.audio.title"));
  const audioMenu = popover(t("call.audio.title"), h("div", { class: "popover-wide" }, audio.el), audioButton);

  // The studio (ADR 0001, D17): the host's studio and everybody's seat.
  const studio = studioPanel(room);
  const studioButton = dockButton("call-studio", "dock-wide", "tb.label.studio", () => studioMenu.toggle(studioButton));
  studioButton.setAttribute("aria-haspopup", "dialog");
  studioButton.setAttribute("aria-expanded", "false");
  face(studioButton, "studio", t("studio.title"));
  const studioMenu = popover(t("studio.title"), h("div", { class: "popover-wide popover-tall" }, studio.el), studioButton);

  // The layout is a choice of the "more" menu: the floating layout is the default and few people change it.
  const modeItems = new Map<LayoutMode, HTMLButtonElement>();
  for (const mode of LAYOUT_MODES) {
    const item = h("button", { type: "button", class: "menu-item", "data-testid": `layout-${mode}`, onclick: () => prefs.setMode(mode) }, icon(MODE_ICON[mode]), h("span", {}, t(`call.layout.${mode}`)));
    modeItems.set(mode, item);
  }
  const unpinItem = h("button", { type: "button", class: "menu-item", "data-testid": "layout-unpin", onclick: () => {
    if (prefs.pinned !== null) prefs.togglePin(prefs.pinned);
  } }, icon("pin"), h("span", {}, t("call.unpinAll")));
  const layoutSection = h("section", { class: "menu-section", "data-testid": "layout-menu", "aria-label": t("call.layout.title") }, h("h3", {}, t("tb.more.layout")), h("div", { class: "menu" }, ...modeItems.values(), unpinItem));

  const infoCall = h("p", { class: "hint" });
  const infoShare = h("p", { class: "hint", "data-testid": "screen-share-state" });
  const infoShareHint = h("p", { class: "hint" }, t("rec.screen.hint"));
  const moreButton = dockButton("call-more", "", "tb.label.more", () => moreMenu.toggle(moreButton));
  moreButton.setAttribute("aria-haspopup", "dialog");
  moreButton.setAttribute("aria-expanded", "false");
  face(moreButton, "more", t("call.more"));
  // On a phone the dock has no room for these; the "more" menu opens them instead (hidden on a wide window by CSS). Sound and studio
  // leave the dock already on a mid-size window (`menu-mid`); the devices keep their caret there.
  const narrowItem = (testId: string, name: IconName, label: MessageKey, open: () => void, mid = false): HTMLButtonElement =>
    h("button", { type: "button", class: mid ? "menu-item menu-narrow menu-mid" : "menu-item menu-narrow", "data-testid": testId, onclick: open }, icon(name), h("span", {}, t(label)));
  const narrowSetup = narrowItem("more-devices", "setup", "tb.label.devices", () => setupMenu.toggle(moreButton));
  const narrowAudio = narrowItem("more-sound", "volume", "tb.label.sound", () => audioMenu.toggle(moreButton), true);
  const narrowStudio = narrowItem("more-studio", "studio", "tb.label.studio", () => studioMenu.toggle(moreButton), true);
  const moreMenu = popover(
    t("call.more"),
    h("div", { class: "stack", "data-testid": "more-menu" }, h("div", { class: "menu" }, narrowSetup, narrowAudio, narrowStudio), layoutSection, infoCall, infoShare, infoShareHint, ...moreItems),
    moreButton,
  );
  // A choice in the menu is done with it: the menu closes after the item did its work (also an item that opened another menu).
  moreMenu.panel.addEventListener("click", (event) => {
    if (event.target instanceof Element && event.target.closest(".menu-item")) moreMenu.close();
  });

  const menus = [setupMenu, audioMenu, studioMenu, moreMenu];
  const el = h("div", { class: "dock-group", role: "group", "aria-label": t("call.group") }, setupMenu.el, shareButton, audioMenu.el, studioMenu.el, moreMenu.el);
  face(leaveButton, "leave", t("call.leave"));

  const onKey = (event: KeyboardEvent): void => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.repeat) return;
    const key = event.key.toLowerCase();
    if (key !== "d" && key !== "e") return;
    // Typing in a field is never a shortcut (on a Mac Ctrl+D and Ctrl+E edit the text).
    if (event.target instanceof HTMLElement && event.target.closest("input, textarea, select, [contenteditable]:not([contenteditable=false])")) return;
    const call = room.call;
    if (!call?.connected) return;
    if (key === "e" && !call.hasCamera) return;
    event.preventDefault();
    void (key === "d" ? call.toggleMic() : call.toggleCamera());
  };
  document.addEventListener("keydown", onKey);

  let wasInCall = false;
  let setupOffered = false;
  function update(): void {
    const call = room.call;
    const inCall = call !== null && (call.state === "connected" || call.state === "reconnecting");
    const callOnly = room.mode === "callOnly";
    for (const node of [muteButton, cameraButton, audioMenu.el, layoutSection, leaveButton]) node.hidden = !inCall;
    narrowAudio.hidden = !inCall;
    studioMenu.el.hidden = !room.isActive || room.mode === "unsupported";
    narrowStudio.hidden = studioMenu.el.hidden;
    if (studioMenu.el.hidden) studioMenu.close();
    studioButton.dataset.on = String(room.studioChoice !== null);
    face(studioButton, "studio", `${t("studio.title")}: ${room.session.settings.studio === null ? t("studio.none") : t(`studio.name.${room.session.settings.studio}`)}`);
    studio.update();
    // A menu that was open when the call ended must not come back open. Only that moment closes them: outside a call the "more" menu
    // (it holds "End session") is opened by hand, and a state change of the room, which comes every few hundred ms, must not shut it.
    if (wasInCall && !inCall) for (const menu of [audioMenu, moreMenu]) menu.close();
    wasInCall = inCall;
    if (call) {
      face(muteButton, call.micMuted ? "micOff" : "mic", t(call.micMuted ? "call.unmute" : "call.mute"));
      muteButton.dataset.off = String(call.micMuted);
      face(cameraButton, call.cameraMuted ? "cameraOff" : "camera", t(call.cameraMuted ? "call.cameraOn" : "call.cameraOff"));
      cameraButton.dataset.off = String(call.cameraMuted);
      cameraButton.disabled = !call.hasCamera;
    }
    // Choosing and checking the devices is the recorded device's business: it picks the microphone and camera that are recorded and sent.
    setupOffered = room.mode === "recorded";
    setupButton.hidden = !setupOffered;
    narrowSetup.hidden = !setupOffered;
    setupButton.dataset.caret = String(inCall);
    cameraCaret.hidden = !(setupOffered && inCall);
    setupButton.dataset.attention = String(setupOffered && room.phase === "setup" && room.missingToStartKeys.length > 0);
    if (!setupOffered) setupMenu.close();

    const controls = room.screenControls;
    shareButton.hidden = !room.canShareScreen; // a phone has no screen to share: no button that cannot work
    shareButton.disabled = !controls.share && !controls.stop;
    shareButton.dataset.testid = controls.stop ? "stop-sharing" : "share-screen";
    shareButton.dataset.on = String(controls.stop);
    const shareText = t(controls.stop ? (callOnly ? "share.on.callOnly" : "share.on") : controls.share ? (callOnly ? "share.off.callOnly" : "share.off") : "share.needJoin");
    face(shareButton, "present", t(controls.stop ? "rec.screen.stop" : "rec.screen.share"), t(controls.stop ? "tb.label.shareStop" : "tb.label.share"));
    shareButton.title = `${t(controls.stop ? "rec.screen.stop" : "rec.screen.share")}: ${shareText}`;
    infoShare.textContent = shareText;
    infoShareHint.hidden = callOnly;
    infoCall.textContent = t(callOnly ? "call.hint.callOnly" : "call.hint");

    audio.update(inCall);
    for (const [mode, item] of modeItems) item.setAttribute("aria-pressed", String(prefs.mode === mode));
    unpinItem.hidden = prefs.pinned === null;
  }

  return {
    el,
    leave: leaveButton,
    update,
    openSetup: () => {
      if (setupOffered && setupMenu.panel.hidden) setupMenu.toggle(setupButton);
    },
    dispose: () => {
      document.removeEventListener("keydown", onKey);
      for (const menu of menus) menu.close();
    },
  };
}
