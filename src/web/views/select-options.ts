import { h, placeChildren } from "../lib/dom.js";

/**
 * Puts the options `first` and then one option per device into `select`. The option of every device that is still there is kept (only
 * new devices get an option, gone ones lose theirs), so an open dropdown stays open and keeps its place while a device comes or goes.
 */
export function placeDeviceOptions(select: HTMLSelectElement, devices: MediaDeviceInfo[], label: (device: MediaDeviceInfo, index: number) => string, first: HTMLOptionElement[] = []): void {
  const existing = new Map([...select.options].map((option) => [option.value, option]));
  for (const option of first) existing.delete(option.value);
  placeChildren(select, [
    ...first,
    ...devices.map((device, index) => {
      const option = existing.get(device.deviceId) ?? h("option", { value: device.deviceId });
      existing.delete(device.deviceId); // one option per entry, also if two devices share an id
      const text = label(device, index);
      if (option.textContent !== text) option.textContent = text;
      return option;
    }),
  ]);
}

/** Fills a device `<select>` and marks the chosen device; does nothing when the devices and the choice are the same as last time. */
export function selectOptions(select: HTMLSelectElement, devices: MediaDeviceInfo[], selected: string, fallback: string): void {
  const signature = JSON.stringify([devices.map((d) => [d.deviceId, d.label]), selected]);
  if (select.dataset.signature === signature) return;
  select.dataset.signature = signature;
  placeDeviceOptions(select, devices, (device, index) => device.label || `${fallback} ${index + 1}`);
  for (const option of select.options) option.selected = option.value === selected;
}
