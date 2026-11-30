import { LAYOUT_MODES, type LayoutMode } from "../lib/call-layout.js";
import type { CallPrefs } from "../lib/call-prefs.js";
import { h } from "../lib/dom.js";
import type { Room } from "../lib/room.js";
import { t } from "../i18n/index.js";
import { callAudioPanel } from "./call-audio-panel.js";
import { icon, type IconName } from "./icons.js";
import { popover } from "./popover.js";
import { studioPanel } from "./studio-panel.js";

const MODE_ICON: Record<LayoutMode, IconName> = { auto: "auto", grid: "grid", spotlight: "spotlight", sidebar: "sidebar" };

export interface CallControls {
  /** The buttons of the conversation (devices, mute, camera, share, sound, layout, more, leave), for the middle of the toolbar. */
  el: HTMLElement;
  update: () => void;
  /** Opens the devices popover when it is closed (the take banner's "Finish preparing", and once while the setup is incomplete). */
  openSetup: () => void;
  dispose: () => void;
}

/** A round icon button: the name is for readers and the tooltip, the icon is only decoration. */
function iconButton(testId: string, classes: string, onclick: () => void): HTMLButtonElement {
  return h("button", { type: "button", class: `tb-btn ${classes}`.trim(), "data-testid": testId, onclick });
}

/** Sets the icon and the accessible name of an icon button without rebuilding it, so a press and a focus survive. */
function face(button: HTMLButtonElement, name: IconName, label: string): void {
  if (button.dataset.icon !== name) {
    button.dataset.icon = name;
    button.replaceChildren(icon(name));
  }
  button.setAttribute("aria-label", label);
  button.title = label;
}

/**
 * The controls of the conversation as an icon toolbar: mute and camera with a device menu each, one screen share toggle, the layout
 * menu, a "more" menu (the explanations that used to sit above the controls, plus what the room adds), and leave in red. Every
 * control keeps its test id; the share toggle is `share-screen` while nothing is shared and `stop-sharing` while it is.
 * Ctrl/Cmd+D toggles the microphone and Ctrl/Cmd+E the camera, as in other conversation tools.
 * `setupBody` is the content of the devices popover. `moreItems` are added to the "more" menu (the host's "End session").
 */
export function callControls(room: Room, prefs: CallPrefs, setupBody: HTMLElement, moreItems: readonly Node[]): CallControls {
  const muteButton = iconButton("call-mute", "", () => void room.call?.toggleMic());
  const cameraButton = iconButton("call-camera", "", () => void room.call?.toggleCamera());
  const shareButton = iconButton("share-screen", "", () => {
    const stopping = room.screenControls.stop;
    void (stopping ? room.stopSharing() : room.shareScreen()).then(() => shareButton.focus());
  });
  const leaveButton = iconButton("call-leave", "tb-leave", () => void room.call?.leave());

  // The device setup (microphone and camera choice, level, headphones, storage) is one popover of its own; it works before the call too.
  const setupButton = iconButton("call-devices", "", () => setupMenu.toggle(setupButton));
  setupButton.setAttribute("aria-haspopup", "dialog");
  setupButton.setAttribute("aria-expanded", "false");
  face(setupButton, "setup", t("call.devices"));
  const setupMenu = popover(t("call.devices"), h("div", { class: "popover-wide popover-tall" }, setupBody), setupButton);

  const layoutButton = iconButton("call-layout", "", () => layoutMenu.toggle(layoutButton));
  layoutButton.setAttribute("aria-haspopup", "dialog");
  layoutButton.setAttribute("aria-expanded", "false");
  const modeItems = new Map<LayoutMode, HTMLButtonElement>();
  for (const mode of LAYOUT_MODES) {
    const item = h(
      "button",
      {
        type: "button",
        class: "menu-item",
        "data-testid": `layout-${mode}`,
        onclick: () => {
          prefs.setMode(mode);
          layoutMenu.close();
        },
      },
      icon(MODE_ICON[mode]),
      h("span", {}, t(`call.layout.${mode}`)),
    );
    modeItems.set(mode, item);
  }
  const unpinItem = h("button", { type: "button", class: "menu-item", "data-testid": "layout-unpin", onclick: () => {
    if (prefs.pinned !== null) prefs.togglePin(prefs.pinned);
    layoutMenu.close();
  } }, icon("pin"), h("span", {}, t("call.unpinAll")));
  const layoutMenu = popover(t("call.layout.title"), h("div", { class: "menu" }, ...modeItems.values(), unpinItem), layoutButton);

  // Sound settings (microphone gain and listening volumes) live in a popover of their own, next to the layout menu.
  const audio = callAudioPanel(() => room.call);
  const audioButton = iconButton("call-audio-menu", "", () => audioMenu.toggle(audioButton));
  audioButton.setAttribute("aria-haspopup", "dialog");
  audioButton.setAttribute("aria-expanded", "false");
  face(audioButton, "volume", t("call.audio.title"));
  const audioMenu = popover(t("call.audio.title"), h("div", { class: "popover-wide" }, audio.el), audioButton);

  // The studio (ADR 0001, D17): the host's studio and everybody's seat, one popover next to the layout menu.
  const studio = studioPanel(room);
  const studioButton = iconButton("call-studio", "", () => studioMenu.toggle(studioButton));
  studioButton.setAttribute("aria-haspopup", "dialog");
  studioButton.setAttribute("aria-expanded", "false");
  face(studioButton, "studio", t("studio.title"));
  const studioMenu = popover(t("studio.title"), h("div", { class: "popover-wide popover-tall" }, studio.el), studioButton);

  const infoCall = h("p", { class: "hint" });
  const infoShare = h("p", { class: "hint", "data-testid": "screen-share-state" });
  const infoShareHint = h("p", { class: "hint" }, t("rec.screen.hint"));
  const moreButton = iconButton("call-more", "", () => moreMenu.toggle(moreButton));
  moreButton.setAttribute("aria-haspopup", "dialog");
  moreButton.setAttribute("aria-expanded", "false");
  face(moreButton, "more", t("call.more"));
  const moreMenu = popover(t("call.more"), h("div", { class: "stack", "data-testid": "more-menu" }, infoCall, infoShare, infoShareHint, ...moreItems), moreButton);

  const menus = [setupMenu, audioMenu, layoutMenu, studioMenu, moreMenu];
  const el = h("div", { class: "tb-group glass", role: "group", "aria-label": t("call.group") }, setupMenu.el, muteButton, cameraButton, shareButton, audioMenu.el, layoutMenu.el, studioMenu.el, moreMenu.el, leaveButton);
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
  function update(): void {
    const call = room.call;
    const inCall = call !== null && (call.state === "connected" || call.state === "reconnecting");
    const callOnly = room.mode === "callOnly";
    for (const node of [muteButton, cameraButton, audioMenu.el, layoutMenu.el, leaveButton]) node.hidden = !inCall;
    studioMenu.el.hidden = !room.isActive || room.mode === "unsupported";
    if (studioMenu.el.hidden) studioMenu.close();
    studioButton.dataset.on = String(room.studioChoice !== null);
    face(studioButton, "studio", `${t("studio.title")}: ${room.session.settings.studio === null ? t("studio.none") : t(`studio.name.${room.session.settings.studio}`)}`);
    studio.update();
    // A menu that was open when the call ended must not come back open. Only that moment closes them: outside a call the "more" menu
    // (it holds "End session") is opened by hand, and a state change of the room, which comes every few hundred ms, must not shut it.
    if (wasInCall && !inCall) for (const menu of [audioMenu, layoutMenu, moreMenu]) menu.close();
    wasInCall = inCall;
    if (call) {
      face(muteButton, call.micMuted ? "micOff" : "mic", t(call.micMuted ? "call.unmute" : "call.mute"));
      muteButton.dataset.off = String(call.micMuted);
      face(cameraButton, call.cameraMuted ? "cameraOff" : "camera", t(call.cameraMuted ? "call.cameraOn" : "call.cameraOff"));
      cameraButton.dataset.off = String(call.cameraMuted);
      cameraButton.disabled = !call.hasCamera;
    }
    // Choosing and checking the devices is the recorded device's business: it picks the microphone and camera that are recorded and sent.
    setupMenu.el.hidden = room.mode !== "recorded";
    setupButton.dataset.attention = String(room.mode === "recorded" && room.phase === "setup" && room.missingToStartKeys.length > 0);
    if (setupMenu.el.hidden) setupMenu.close();

    const controls = room.screenControls;
    shareButton.hidden = !room.canShareScreen; // a phone has no screen to share: no button that cannot work
    shareButton.disabled = !controls.share && !controls.stop;
    shareButton.dataset.testid = controls.stop ? "stop-sharing" : "share-screen";
    shareButton.dataset.on = String(controls.stop);
    const shareText = t(controls.stop ? (callOnly ? "share.on.callOnly" : "share.on") : controls.share ? (callOnly ? "share.off.callOnly" : "share.off") : "share.needJoin");
    face(shareButton, "present", t(controls.stop ? "rec.screen.stop" : "rec.screen.share"));
    shareButton.title = `${t(controls.stop ? "rec.screen.stop" : "rec.screen.share")}: ${shareText}`;
    infoShare.textContent = shareText;
    infoShareHint.hidden = callOnly;
    infoCall.textContent = t(callOnly ? "call.hint.callOnly" : "call.hint");

    audio.update(inCall);
    face(layoutButton, MODE_ICON[prefs.mode], `${t("call.layout.title")}: ${t(`call.layout.${prefs.mode}`)}`);
    for (const [mode, item] of modeItems) item.setAttribute("aria-pressed", String(prefs.mode === mode));
    unpinItem.hidden = prefs.pinned === null;
  }

  return {
    el,
    update,
    openSetup: () => {
      if (!setupMenu.el.hidden && setupMenu.panel.hidden) setupMenu.toggle(setupButton);
    },
    dispose: () => {
      document.removeEventListener("keydown", onKey);
      for (const menu of menus) menu.close();
    },
  };
}
