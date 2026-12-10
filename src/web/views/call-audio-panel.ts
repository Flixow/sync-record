import { MIC_GAIN_MAX_PERCENT, MIC_GAIN_MIN_PERCENT } from "../lib/call-audio-graph.js";
import { VOLUME_MAX_PERCENT, VOLUME_MIN_PERCENT } from "../lib/call-audio-prefs.js";
import type { Call } from "../lib/call.js";
import { h, placeChildren } from "../lib/dom.js";
import { t } from "../i18n/index.js";

interface SliderRow {
  el: HTMLElement;
  input: HTMLInputElement;
  name: HTMLElement;
  value: HTMLElement;
}

/** One labelled range input. `onChange` gets the percentage the person chose. */
function sliderRow(testId: string, min: number, max: number, step: number, onChange: (percent: number) => void): SliderRow {
  const name = h("span");
  // Same width for every label so the sliders line up; set through the style object, which a strict content security policy allows.
  name.style.flex = "0 0 11rem";
  const value = h("output", { class: "hint" });
  value.style.minWidth = "3rem";
  const input = h("input", { type: "range", min, max, step, "data-testid": testId });
  input.addEventListener("input", () => onChange(Number(input.value)));
  return { el: h("label", { class: "row" }, name, input, value), input, name, value };
}

/** Shows a value without moving the thumb the person is dragging (the call reports every change back). */
function show(row: SliderRow, percent: number): void {
  if (document.activeElement !== row.input) row.input.value = String(percent);
  row.value.textContent = `${percent}%`;
}

/**
 * The sound settings of the conversation: the noise suppressor and the volume of the microphone the others hear, and how loud each of
 * them is on this side. Self-contained on purpose: it needs only a way to reach the `Call` (which the room creates later than its page),
 * so the conversation page can place it anywhere (card, popover). The microphone controls act on what the call sends; the recorded
 * microphone is never touched.
 */
export function callAudioPanel(getCall: () => Call | null): { el: HTMLElement; update: (inCall: boolean) => void } {
  const mic = sliderRow("call-mic-gain", MIC_GAIN_MIN_PERCENT, MIC_GAIN_MAX_PERCENT, 10, (percent) => getCall()?.setMicGain(percent));
  const master = sliderRow("call-volume-master", VOLUME_MIN_PERCENT, VOLUME_MAX_PERCENT, 5, (percent) => getCall()?.setMasterVolume(percent));
  mic.name.textContent = t("call.audio.mic");
  master.name.textContent = t("call.audio.master");
  const micHint = h("p", { class: "hint" }, t("call.audio.mic.hint"));
  const micUnavailable = h("p", { class: "hint", role: "status", "data-testid": "call-mic-gain-unavailable" }, t("call.audio.mic.unavailable"));
  const volumeHint = h("p", { class: "hint" }, t("call.audio.volume.hint"));
  // Wrapped by its label, without an id: the panel can be placed more than once on a page.
  const denoiseCheck = h("input", { type: "checkbox", "data-testid": "call-denoise" });
  denoiseCheck.addEventListener("change", () => getCall()?.setNoiseSuppression(denoiseCheck.checked));
  const denoiseLabel = h("label", { class: "check" }, denoiseCheck, h("span", {}, t("call.audio.denoise")));
  const denoiseHint = h("p", { class: "hint" }, t("call.audio.denoise.hint"));
  const denoiseUnavailable = h("p", { class: "hint", role: "status", "data-testid": "call-denoise-unavailable" }, t("call.audio.denoise.unavailable"));
  /** By identity: two people can have the same name. */
  const people = new Map<string, SliderRow>();
  const peopleBox = h("div", { class: "stack" });
  const el = h(
    "div",
    { class: "stack", role: "group", "aria-label": t("call.audio.title"), "data-testid": "call-audio" },
    h("strong", {}, t("call.audio.title")),
    denoiseLabel,
    denoiseHint,
    denoiseUnavailable,
    mic.el,
    micHint,
    micUnavailable,
    master.el,
    peopleBox,
    volumeHint,
  );

  function update(inCall: boolean): void {
    const call = getCall();
    el.hidden = !inCall || call === null;
    if (!inCall || call === null) return;
    denoiseCheck.checked = call.noiseSuppression && call.noiseSuppressionAvailable;
    denoiseCheck.disabled = !call.noiseSuppressionAvailable;
    denoiseUnavailable.hidden = call.noiseSuppressionAvailable;
    show(mic, call.micGainPercent);
    mic.input.disabled = !call.micGainAvailable;
    micUnavailable.hidden = call.micGainAvailable;
    show(master, call.masterVolumePercent);
    const others = call.members.filter((member) => !member.local);
    const keep = new Set(others.map((member) => member.identity));
    for (const [identity, row] of people) {
      if (keep.has(identity)) continue;
      row.el.remove();
      people.delete(identity);
    }
    const rows = others.map((member) => {
      let row = people.get(member.identity);
      if (!row) {
        const name = member.name;
        row = sliderRow(`call-volume-${member.identity}`, VOLUME_MIN_PERCENT, VOLUME_MAX_PERCENT, 5, (percent) => getCall()?.setParticipantVolume(name, percent));
        row.name.textContent = name;
        people.set(member.identity, row);
      }
      show(row, call.participantVolumePercent(member.name));
      return row.el;
    });
    placeChildren(peopleBox, rows);
  }

  return { el, update };
}
