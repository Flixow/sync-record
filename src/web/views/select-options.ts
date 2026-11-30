import { h } from "../lib/dom.js";

/** Fills a device `<select>`; does nothing when the devices and the choice are the same as last time, so an open dropdown survives updates. */
export function selectOptions(select: HTMLSelectElement, devices: MediaDeviceInfo[], selected: string, fallback: string): void {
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
