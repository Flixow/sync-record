import { type Browser, type Page, expect, test } from "@playwright/test";
import { RoomHarness, joinCall, launchE2EBrowser, openSetup, prepareRecorder, removeE2EData } from "../support/room-e2e.js";

// S-1141: the microphone dropdown of the device panel closed right after the click, as if something pressed Tab. The panel re-built
// its children on every update of the page, and a <select> that leaves the document loses focus and its open list. These specs open
// the dropdown while the level meter runs and the browser reports device changes several times a second (a Bluetooth headset that
// switches profiles does that), pick another microphone with the keyboard, and check that the choice took effect and focus stayed.

let browser: Browser;
let rooms: RoomHarness;

test.setTimeout(240_000);

test.beforeAll(async () => {
  browser = await launchE2EBrowser();
});

test.afterAll(async () => {
  await browser?.close();
  await removeE2EData();
});

test.beforeEach(() => {
  rooms = new RoomHarness(browser);
});

test.afterEach(async () => {
  await rooms.finish();
});

/** Label of the microphone that comes and goes during the storm. */
const CHURN_LABEL = "Hocus Pocus (Bluetooth)";

interface Churn {
  /** Audio device ids the page asked `getUserMedia` for, in order ("" for no device constraint). */
  micRequests: string[];
  /** `devicechange` events fired so far. */
  ticks: number;
  start: () => void;
}
type ChurnWindow = Window & { __churn?: Churn };

/**
 * Runs before the app. Records which microphone the page opens, and `start()` fires `devicechange` every 100 ms while a microphone
 * that is not a real device appears and disappears at the end of the list (enumerateDevices answers with it on every other event).
 */
function installDeviceChurn(): void {
  const devices = navigator.mediaDevices;
  const enumerate = devices.enumerateDevices.bind(devices);
  const getUserMedia = devices.getUserMedia.bind(devices);
  let extra = false;
  const churn: Churn = {
    micRequests: [],
    ticks: 0,
    start: () => {
      window.setInterval(() => {
        extra = !extra;
        churn.ticks += 1;
        devices.dispatchEvent(new Event("devicechange"));
      }, 100);
    },
  };
  (window as ChurnWindow).__churn = churn;
  devices.enumerateDevices = async () => {
    const list = await enumerate();
    if (!extra) return list;
    const ghost = { deviceId: "s1141-ghost", groupId: "s1141-ghost", kind: "audioinput", label: "Hocus Pocus (Bluetooth)", toJSON: () => ({}) };
    return [...list, ghost as MediaDeviceInfo];
  };
  devices.getUserMedia = async (constraints) => {
    const audio = constraints?.audio;
    if (audio) {
      const id = typeof audio === "object" && audio.deviceId && typeof audio.deviceId === "object" && "exact" in audio.deviceId ? String(audio.deviceId.exact) : "";
      churn.micRequests.push(id);
    }
    return getUserMedia(constraints);
  };
}

interface Watch {
  /** `blur` events of the select while it should have kept focus. */
  blurs: number;
  /** Times the select was taken out of the document. */
  detaches: number;
  /** `devicechange` events fired while watching. */
  ticks: number;
  focusedAtEnd: boolean;
  /** The control's list is open at the end (`:open`, which the suite's Chromium has). */
  openAtEnd: boolean;
}

/** Watches a control for `ms` while the storm runs: how often it lost focus or left the document, and whether its list is still open. */
async function watchControl(page: Page, testId: string, ms: number): Promise<Watch> {
  return page.evaluate(
    ({ testId, ms }) =>
      new Promise<Watch>((resolve) => {
        const select = document.querySelector(`[data-testid="${testId}"]`) as HTMLElement;
        const ticksAtStart = (window as ChurnWindow).__churn?.ticks ?? 0;
        let blurs = 0;
        let detaches = 0;
        const onBlur = (): void => {
          blurs += 1;
        };
        select.addEventListener("blur", onBlur);
        const observer = new MutationObserver((records) => {
          for (const record of records) for (const node of record.removedNodes) if (node === select) detaches += 1;
        });
        observer.observe(document.body, { childList: true, subtree: true });
        window.setTimeout(() => {
          select.removeEventListener("blur", onBlur);
          observer.disconnect();
          const ticks = ((window as ChurnWindow).__churn?.ticks ?? 0) - ticksAtStart;
          resolve({ blurs, detaches, ticks, focusedAtEnd: document.activeElement === select, openAtEnd: select.matches(":open") });
        }, ms);
      }),
    { testId, ms },
  );
}

const micOptions = (page: Page): Promise<{ value: string; label: string }[]> =>
  page.getByTestId("mic-select").evaluate((select) => [...(select as HTMLSelectElement).options].map((option) => ({ value: option.value, label: option.label })));

/**
 * The person clicks the microphone dropdown and looks at it for two seconds while the storm runs, then picks the next microphone with
 * the arrow key and Enter. Focus and the open list must survive, the page must open the picked microphone, and the device list must
 * still follow the devices (the extra microphone shows up) without taking the choice back.
 */
async function pickNextMicDuringStorm(page: Page): Promise<void> {
  const select = page.getByTestId("mic-select");
  await expect(select).toBeVisible();
  await expect.poll(async () => (await micOptions(page)).length, { message: "the fake devices give at least two microphones" }).toBeGreaterThanOrEqual(2);
  const before = await select.inputValue();
  const options = (await micOptions(page)).filter((option) => option.label !== CHURN_LABEL);
  const next = options[options.findIndex((option) => option.value === before) + 1] ?? options[0];
  if (!next || next.value === before) throw new Error(`no other microphone to pick: ${JSON.stringify(options)}`);

  // The level meter runs (the fake microphone beeps) and the storm of device changes starts.
  await expect.poll(() => page.getByTestId("mic-level").getAttribute("aria-valuenow"), { message: "the level meter moves" }).not.toBe("0");
  await page.evaluate(() => (window as ChurnWindow).__churn?.start());
  await expect.poll(() => page.evaluate(() => (window as ChurnWindow).__churn?.ticks ?? 0)).toBeGreaterThan(3);

  await select.click();
  const watch = await watchControl(page, "mic-select", 2_000);
  expect(watch.ticks, "device changes fired while the list was open").toBeGreaterThan(5);
  expect(watch, "the open microphone list keeps focus, stays in the document and stays open").toEqual({ blurs: 0, detaches: 0, ticks: watch.ticks, focusedAtEnd: true, openAtEnd: true });

  // The extra microphone shows up while the list is open: device updates still reach it.
  await expect.poll(async () => (await micOptions(page)).some((option) => option.label === CHURN_LABEL), { timeout: 5_000 }).toBe(true);

  // Arrow to the next real microphone (the extra one, when present, is last) and confirm.
  const steps = options.indexOf(next) - options.findIndex((option) => option.value === before);
  for (let i = 0; i < Math.abs(steps); i += 1) await page.keyboard.press(steps > 0 ? "ArrowDown" : "ArrowUp");
  await page.keyboard.press("Enter");

  await expect(select).toHaveValue(next.value);
  await expect.poll(() => page.evaluate(() => (window as ChurnWindow).__churn?.micRequests.at(-1)), { message: "the page opened the picked microphone" }).toBe(next.value);
  // The storm goes on: the choice and focus stay.
  const after = await watchControl(page, "mic-select", 1_000);
  expect(after.ticks).toBeGreaterThan(3);
  expect(after, "focus stays on the microphone choice after the pick").toEqual({ blurs: 0, detaches: 0, ticks: after.ticks, focusedAtEnd: true, openAtEnd: after.openAtEnd });
  await expect(select).toHaveValue(next.value);
}

test("the pre-join microphone list stays open and takes the pick while devices change and the meter runs", async () => {
  const hostSeat = await rooms.createSession("Hanna");
  const context = await rooms.newContext("en");
  await context.addInitScript(installDeviceChurn);
  const page = await context.newPage();
  await page.goto(hostSeat.invite);
  await expect(page.getByTestId("mic-level")).toBeVisible();
  await pickNextMicDuringStorm(page);
});

test("in the call, the devices popover's lists stay open, take the pick and keep focus while devices change", async () => {
  const { page } = await rooms.createSession("Hanna", "en", { init: [installDeviceChurn] });
  await prepareRecorder(page);
  await joinCall(page);
  await openSetup(page);
  await pickNextMicDuringStorm(page);

  // The camera list of the same panel and the headphone test button under it keep focus too (the storm still runs).
  await page.getByTestId("cam-select").click();
  const camera = await watchControl(page, "cam-select", 1_000);
  expect(camera, "the open camera list keeps focus, stays in the document and stays open").toEqual({ blurs: 0, detaches: 0, ticks: camera.ticks, focusedAtEnd: true, openAtEnd: true });
  await page.keyboard.press("Escape"); // closes the camera list only
  await page.getByTestId("hp-test").focus();
  const hpTest = await watchControl(page, "hp-test", 1_000);
  expect([hpTest.blurs, hpTest.detaches, hpTest.focusedAtEnd], "the headphone test button keeps focus").toEqual([0, 0, true]);
});
