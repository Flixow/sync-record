import { h, setChildren } from "../lib/dom.js";
import type { DeviceSource } from "../lib/prejoin.js";
import { t } from "../i18n/index.js";
import { banner } from "./layout.js";

function selectOptions(select: HTMLSelectElement, devices: MediaDeviceInfo[], selected: string, fallback: string): void {
  const signature = JSON.stringify([devices.map((d) => [d.deviceId, d.label]), selected]);
  if (select.dataset.signature === signature) return;
  select.dataset.signature = signature;
  select.replaceChildren(
    ...devices.map((device, index) => {
      const option = h("option", { value: device.deviceId }, device.label || `${fallback} ${index + 1}`);
      option.selected = device.deviceId === selected;
      return option;
    }),
  );
}

/**
 * Camera picture, microphone and camera choice, the level meter and the optional headphones toggle: the device check of the pre-join
 * screen, of the lobby and of the room's setup card. The controls are created once and re-attached on every update, so focus and
 * an open dropdown survive the frequent updates; the level has its own cheap channel.
 */
export function devicePanel(source: DeviceSource): { el: HTMLElement; update: () => void; dispose: () => void } {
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

  const body = h("div", { class: "stack", "data-testid": "device-panel" });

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
      setChildren(
        body,
        source.permission === "denied" ? banner("error", t("setup.denied"), "permission-denied") : h("p", { class: "hint" }, t("setup.allowHint")),
        source.deviceError ? banner("error", source.deviceError) : null,
        source.permission === "denied" ? null : allowButton,
      );
      return;
    }
    selectOptions(micSelect, source.devices.mics, source.micId, t("setup.mic"));
    selectOptions(camSelect, source.devices.cameras, source.camId, t("setup.camera"));
    camCheck.checked = source.wantCamera;
    hpCheck.checked = source.headphones === "yes";
    if (preview.srcObject !== source.previewCamera) preview.srcObject = source.previewCamera;
    const hasCamera = source.devices.cameras.length > 0;
    const guessKey = source.guess.guess === "likely" && !source.headphonesAuto ? "hp.guess.found" : `hp.guess.${source.guess.guess}` as const;
    setChildren(
      body,
      source.deviceError ? banner("error", source.deviceError) : null,
      source.wantCamera && hasCamera ? preview : null,
      h("label", { for: "mic-select" }, t("setup.mic")),
      micSelect,
      meter,
      h("label", { class: "check", for: "want-camera" }, camCheck, h("span", {}, t("setup.recordCamera"))),
      hasCamera ? h("label", { for: "cam-select" }, t("setup.camera")) : h("p", { class: "hint" }, t("setup.noCameraFound")),
      hasCamera ? camSelect : null,
      h("label", { class: "check", for: "hp-toggle" }, hpCheck, h("span", {}, t("hp.toggle"))),
      h("p", { class: "hint", "data-testid": "hp-guess" }, t(guessKey, { device: source.guess.matched ?? "" })),
    );
  }

  update();
  return { el: body, update, dispose: stopLevel };
}
