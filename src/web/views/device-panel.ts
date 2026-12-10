import { h, placeChildren } from "../lib/dom.js";
import type { DeviceSource } from "../lib/prejoin.js";
import { t } from "../i18n/index.js";
import { banner } from "./layout.js";
import { selectOptions } from "./select-options.js";

/**
 * Camera picture, microphone and camera choice, the level meter and the optional headphones toggle: the device check of the pre-join
 * screen, of the lobby and of the room's devices popover. The page updates the panel many times a second in a call and on every device
 * change, so the controls and their labels are created once and an update only puts in or takes out what changed: a control that is
 * moved or taken out of the page loses focus and closes its open dropdown. The level has its own cheap channel. With `previewSlot` the
 * camera picture goes there (the pre-join screen shows it across the window) and the slot says in `data-preview` whether it has one; else
 * it is the panel's first part.
 */
export function devicePanel(source: DeviceSource, previewSlot?: HTMLElement): { el: HTMLElement; update: () => void; dispose: () => void } {
  const micSelect = h("select", { id: "mic-select", "data-testid": "mic-select" });
  micSelect.addEventListener("change", () => void source.selectMic(micSelect.value));
  const camSelect = h("select", { id: "cam-select", "data-testid": "cam-select" });
  camSelect.addEventListener("change", () => void source.selectCamera(camSelect.value));
  const camCheck = h("input", { type: "checkbox", id: "want-camera", "data-testid": "want-camera" });
  camCheck.addEventListener("change", () => void source.setWantCamera(camCheck.checked));
  const hpCheck = h("input", { type: "checkbox", id: "hp-toggle", "data-testid": "hp-toggle" });
  hpCheck.addEventListener("change", () => source.setHeadphones(hpCheck.checked ? "yes" : "no"));
  const meterFill = h("div", { class: "meter-fill" });
  const meter = h("div", { class: "meter", role: "meter", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": "0", "aria-label": t("setup.level"), "data-testid": "mic-level" }, meterFill);
  const preview = h("video", { class: "preview", playsinline: true, autoplay: true, "data-testid": "camera-preview" });
  preview.muted = true;
  const allowButton = h("button", { type: "button", class: "btn btn-primary", "data-testid": "allow-media", onclick: () => void source.requestPermissions() }, t("setup.allow"));
  const allowHint = h("p", { class: "hint" }, t("setup.allowHint"));
  const deniedBanner = banner("error", t("setup.denied"), "permission-denied");
  const micLabel = h("label", { for: "mic-select" }, t("setup.mic"));
  const camCheckLabel = h("label", { class: "check", for: "want-camera" }, camCheck, h("span", {}, t("setup.recordCamera")));
  const camLabel = h("label", { for: "cam-select" }, t("setup.camera"));
  const noCamera = h("p", { class: "hint" }, t("setup.noCameraFound"));
  const hpCheckLabel = h("label", { class: "check", for: "hp-toggle" }, hpCheck, h("span", {}, t("hp.toggle")));
  const hpGuess = h("p", { class: "hint", "data-testid": "hp-guess" });
  const hpBox = h("div", { class: "hp-box" }, hpCheckLabel, hpGuess);

  const body = h("div", { class: "stack", "data-testid": "device-panel" });

  // The error banner is made again only when its text changes, so the alert is not announced again on every update.
  let errorBanner: HTMLElement | null = null;
  const errorFor = (text: string | null): HTMLElement | null => {
    if (!text) return (errorBanner = null);
    if (errorBanner?.textContent !== text) errorBanner = banner("error", text);
    return errorBanner;
  };

  let ariaAt = 0;
  const stopLevel = source.onLevel((level) => {
    const percent = Math.round(level * 100);
    meterFill.style.width = `${percent}%`;
    const now = performance.now();
    if (now - ariaAt >= 250) {
      ariaAt = now;
      meter.setAttribute("aria-valuenow", String(percent));
    }
  });

  function update(): void {
    if (source.permission !== "granted") {
      const denied = source.permission === "denied";
      placeChildren(body, [denied ? deniedBanner : allowHint, errorFor(source.deviceError), denied ? null : allowButton].filter((element) => element !== null));
      showPreview(false);
      return;
    }
    selectOptions(micSelect, source.devices.mics, source.micId, t("setup.mic"));
    selectOptions(camSelect, source.devices.cameras, source.camId, t("setup.camera"));
    camCheck.checked = source.wantCamera;
    hpCheck.checked = source.headphones === "yes";
    if (preview.srcObject !== source.previewCamera) preview.srcObject = source.previewCamera;
    const hasCamera = source.devices.cameras.length > 0;
    const showing = source.wantCamera && hasCamera;
    showPreview(showing);
    const guessKey = source.guess.guess === "likely" && !source.headphonesAuto ? "hp.guess.found" : `hp.guess.${source.guess.guess}` as const;
    const guessText = t(guessKey, { device: source.guess.matched ?? "" });
    if (hpGuess.textContent !== guessText) hpGuess.textContent = guessText;
    placeChildren(
      body,
      [
        errorFor(source.deviceError),
        showing && !previewSlot ? preview : null,
        micLabel,
        micSelect,
        meter,
        camCheckLabel,
        hasCamera ? camLabel : noCamera,
        hasCamera ? camSelect : null,
        hpBox,
      ].filter((element) => element !== null),
    );
  }

  /** The picture in the slot of the pre-join screen: put there once and left alone, so the video does not restart on every update. */
  function showPreview(showing: boolean): void {
    if (!previewSlot) return;
    previewSlot.dataset.preview = String(showing);
    if (showing && preview.parentElement !== previewSlot) previewSlot.prepend(preview);
    if (!showing && preview.parentElement === previewSlot) preview.remove();
  }

  update();
  return { el: body, update, dispose: stopLevel };
}
