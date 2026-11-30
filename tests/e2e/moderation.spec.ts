import { type Browser, expect, test } from "@playwright/test";
import { connectWithToken, liveKitMembers } from "../support/livekit-control.js";
import {
  RoomHarness,
  collectorCall,
  credentialsOf,
  endSession,
  expectCallTiles,
  expectRecordedTracks,
  expectRecording,
  expectConversationCard,
  joinCall,
  launchE2EBrowser,
  openPanel,
  participantByName,
  pidOf,
  prepareRecorder,
  removeE2EData,
  startTake,
  stopTake,
} from "../support/room-e2e.js";

// The host's moderation desk against the real server (ADR 0001, D3, D4, D6): the lobby, the lock, the four seats, removal. What the
// browser shows is checked next to what the collector and the media server answer, because a hidden button is not a lock.

let browser: Browser;
let rooms: RoomHarness;

test.setTimeout(360_000);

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

test("the lobby: a waiting guest can neither record nor call, the host admits one and denies another", async () => {
  const hostSeat = await rooms.createSession("Hanna");
  const { sessionId, page: host } = hostSeat;
  await openPanel(host, "people");
  await host.getByTestId("toggle-lobby").check();
  await expect(host.getByTestId("toggle-lobby")).toBeChecked();

  // ---- Bartek waits: the lobby screen is all he sees ----
  const bartekSeat = await rooms.joinAsGuest(hostSeat.invite, "Bartek");
  const { page: bartek } = bartekSeat;
  const bartekId = pidOf(2, "Bartek");
  await expect(bartek.getByTestId("membership-title")).toHaveText("Waiting to be let in");
  for (const hidden of ["call-join", "call-grid", "prepare-card", "start-recording", "take-card", "people-panel"]) {
    await expect(bartek.getByTestId(hidden), `${hidden} for somebody in the lobby`).toBeHidden();
  }
  await expect(host.getByTestId(`waiting-${bartekId}`)).toBeVisible();
  const { participantToken: waitingToken } = await credentialsOf(bartek, sessionId);
  expect((await collectorCall(waitingToken, sessionId, "POST", "/call-token")).body.error, "a call token for the lobby").toBe("not_admitted");
  expect((await collectorCall(waitingToken, sessionId, "POST", "/status", { state: "ready", kinds: [] })).status, "presence from the lobby").toBe(403);
  expect(await liveKitMembers(sessionId), "nobody but the host may be in the call").toEqual([]);

  // ---- the host admits him: he gets the conversation and joins it ----
  await host.getByTestId(`admit-${bartekId}`).click();
  await expect(bartek.getByTestId("call-leave")).toBeVisible({ timeout: 30_000 }); // admission from the lobby joins the conversation by itself
  await openPanel(bartek, "setup"); // nothing is missing, so the setup panel does not open by itself
  await expect(bartek.getByTestId("prepare-card")).toBeVisible();
  await expect(bartek.getByTestId("membership-title")).toBeHidden();
  await expect(host.getByTestId(`waiting-${bartekId}`)).toHaveCount(0);
  await expect(host.getByTestId(`roster-${bartekId}`)).toBeVisible();
  await prepareRecorder(host);
  await prepareRecorder(bartek);
  await openPanel(host, "people");
  await joinCall(host);
  await expect(bartek.getByTestId("call-leave")).toBeVisible();
  await expectCallTiles([host, bartek], 2);

  // ---- Celina waits and is denied: she is out, with the removed screen, and the host's list is empty again ----
  const celinaSeat = await rooms.joinAsGuest(hostSeat.invite, "Celina");
  const { page: celina } = celinaSeat;
  const celinaId = pidOf(3, "Celina");
  await expect(celina.getByTestId("membership-title")).toHaveText("Waiting to be let in");
  await host.getByTestId(`deny-${celinaId}`).click();
  await expect(celina.getByTestId("membership-title")).toHaveText("The host did not let you in", { timeout: 30_000 });
  await expect(celina.getByTestId("call-join")).toBeHidden();
  await expect(celina.getByTestId("prepare-card")).toBeHidden();
  await expect(host.getByTestId(`waiting-${celinaId}`)).toHaveCount(0);
  await expect(host.getByTestId("waiting-empty")).toBeVisible();
  const { participantToken: deniedToken } = await credentialsOf(celina, sessionId);
  expect((await collectorCall(deniedToken, sessionId, "POST", "/call-token")).status, "a call token for a denied guest").toBe(403);
  expect(rooms.uncaughtErrors).toEqual([]);
});

test("the lock: nobody new gets in, even with the invite link; a guest who is in can reload and stays", async () => {
  const hostSeat = await rooms.createSession("Hanna");
  const { page: host } = hostSeat;
  const { page: bartek } = await rooms.joinAsGuest(hostSeat.invite, "Bartek");
  await expectConversationCard(bartek);

  await openPanel(host, "people");
  await host.getByTestId("toggle-lock").check();
  await expect(host.getByTestId("toggle-lock")).toBeChecked();

  // a second holder of the invite link is refused with the reason ...
  const late = await rooms.tryJoin(hostSeat.invite, "Celina");
  await expect(late.page.getByTestId("join-error")).toContainText("The host locked this room", { timeout: 30_000 });
  await expect(late.page.getByTestId("session-id")).toHaveCount(0);

  // ... while the guest who is in comes back from a reload with the conversation (their own token is not an invite)
  await bartek.reload();
  await expectConversationCard(bartek, 30_000);
  await openPanel(bartek, "setup"); // nothing is missing, so the setup panel does not open by itself
  await expect(bartek.getByTestId("prepare-card")).toBeVisible();
  await expect(bartek.getByTestId("membership-title")).toBeHidden();

  // unlocked, the same link works for the second holder (the refusal was not remembered against them)
  await host.getByTestId("toggle-lock").uncheck();
  await expect(host.getByTestId("toggle-lock")).not.toBeChecked();
  await late.page.getByTestId("join-submit").click();
  await expect(late.page.getByTestId("session-id")).toBeVisible({ timeout: 30_000 });
  await expectConversationCard(late.page);
  expect(rooms.uncaughtErrors).toEqual([]);
});

test("four seats: a fifth person is refused, and comes in when the host removes one", async () => {
  const hostSeat = await rooms.createSession("Hanna");
  const { page: host } = hostSeat;
  const bartek = await rooms.joinAsGuest(hostSeat.invite, "Bartek");
  const celina = await rooms.joinAsGuest(hostSeat.invite, "Celina");
  const dawid = await rooms.joinAsGuest(hostSeat.invite, "Dawid");
  await openPanel(host, "people");
  await expect(host.getByTestId("seats")).toContainText("4 of 4 seats");
  for (const guest of [bartek, celina, dawid]) await expectConversationCard(guest.page);

  const fifth = await rooms.tryJoin(hostSeat.invite, "Ewa");
  await expect(fifth.page.getByTestId("join-error")).toContainText("The room is full (4 seats)", { timeout: 30_000 });
  await expect(fifth.page.getByTestId("session-id")).toHaveCount(0);

  // the host removes Dawid: his seat is free at once, the fifth person's next try works
  const dawidId = pidOf(4, "Dawid");
  await host.getByTestId(`roster-remove-${dawidId}`).click();
  await expect(host.getByTestId("seats")).toContainText("3 of 4 seats");
  await expect(dawid.page.getByTestId("membership-title")).toHaveText("You were removed from this session", { timeout: 30_000 });
  await fifth.page.getByTestId("join-submit").click();
  await expect(fifth.page.getByTestId("session-id")).toBeVisible({ timeout: 30_000 });
  await expectConversationCard(fifth.page);
  await expect(host.getByTestId("seats")).toContainText("4 of 4 seats");
  await expect(host.getByTestId(`roster-${pidOf(5, "Ewa")}`)).toBeVisible();
  await expect(host.getByTestId(`roster-${dawidId}`)).toHaveCount(0);
  expect(rooms.uncaughtErrors).toEqual([]);
});

test("removal: the call ends, what was recorded is kept and uploaded, and the removed guest cannot record or call again", async () => {
  const hostSeat = await rooms.createSession("Hanna");
  const { sessionId, page: host } = hostSeat;
  const { page: bartek } = await rooms.joinAsGuest(hostSeat.invite, "Bartek");
  const bartekId = pidOf(2, "Bartek");
  await prepareRecorder(host);
  await prepareRecorder(bartek);
  await joinCall(host);
  await joinCall(bartek);
  await expectCallTiles([host, bartek], 2);
  expect((await liveKitMembers(sessionId)).map((member) => member.identity).sort()).toEqual([pidOf(1, "Hanna"), bartekId].sort());

  await startTake(host);
  await expectRecording([host, bartek]);
  await bartek.waitForTimeout(8000);

  // what a client that kept its tokens still has after the removal
  const { participantToken } = await credentialsOf(bartek, sessionId);
  const cachedCall = await collectorCall(participantToken, sessionId, "POST", "/call-token");
  expect(cachedCall.status).toBe(200);
  const cachedLiveKitToken = String(cachedCall.body.token);

  // ---- the host removes him in the middle of the take ----
  await openPanel(host, "people");
  await host.getByTestId(`roster-remove-${bartekId}`).click();
  await expect(bartek.getByTestId("membership-title")).toHaveText("You were removed from this session", { timeout: 30_000 });
  await expect(bartek.getByTestId("membership-body")).toContainText("What you recorded so far is kept");
  await expect(bartek.getByTestId("call-leave")).toBeHidden();
  await expect(bartek.getByTestId("call-grid")).toBeHidden();
  await expect(bartek.getByTestId("rec-badge")).toBeHidden();
  await expect(bartek.getByTestId("prepare-card")).toBeHidden();
  await expect(bartek.getByTestId("start-recording")).toBeHidden();
  await expect(bartek.getByTestId("membership-upload")).toContainText("Your recording so far is uploaded", { timeout: 90_000 }); // the data survives the removal
  await expect(host.getByTestId(`roster-${bartekId}`)).toHaveCount(0);
  await expect(host.getByTestId("seats")).toContainText("1 of 4 seats");
  await expect.poll(async () => (await liveKitMembers(sessionId)).map((member) => member.identity), { message: "the media server no longer lists him" }).toEqual([pidOf(1, "Hanna")]);

  // ---- he cannot get back in: not through the collector, not through the page, and not with the token he cached ----
  expect((await collectorCall(participantToken, sessionId, "POST", "/call-token")).body.error, "a new call token").toBe("removed");
  const declare = await collectorCall(participantToken, sessionId, "POST", "/tracks", {
    trackId: "a1b2c3d4e5f60718",
    kind: "audio",
    mime: "audio/webm",
    settings: {},
    startClientMs: Date.now(),
    startCallClientMs: Date.now(),
    offsetMs: 0,
    rttMs: 10,
    clockSamples: [],
  });
  expect(declare.body.error, "a new recording").toBe("removed");
  expect((await collectorCall(participantToken, sessionId, "POST", "/status", { state: "ready", kinds: [] })).body.error, "presence").toBe("removed");
  await bartek.reload();
  await expect(bartek.getByTestId("membership-title")).toHaveText("You were removed from this session", { timeout: 30_000 });
  await expect(bartek.getByTestId("start-recording")).toBeHidden();
  await expect(bartek.getByTestId("call-join")).toBeHidden();

  // The cached call token is valid for two minutes: the media server lets it in, and the collector's sweep (every few seconds)
  // takes the removed person out again.
  const socket = await connectWithToken(cachedLiveKitToken);
  await expect.poll(async () => (await liveKitMembers(sessionId)).map((member) => member.identity), { message: "the cached token got in" }).toContain(bartekId);
  await expect.poll(async () => (await liveKitMembers(sessionId)).map((member) => member.identity), { timeout: 30_000, message: "the sweep removed him again" }).not.toContain(bartekId);
  await Promise.race([socket.closed, bartek.waitForTimeout(10_000)]);
  socket.close();

  // ---- the host stops and ends the session; the removed guest's recording so far is in the manifest as ok, with the participant's status ----
  await stopTake(host);
  await endSession(host, []);
  const manifest = await expectRecordedTracks(sessionId, { tracks: { Hanna: ["audio", "camera"], Bartek: ["audio", "camera"] }, minDurationSec: 4 });
  const removed = participantByName(manifest, "Bartek");
  expect(removed.status).toBe("removed");
  expect(removed.tracks.map((track) => track.endReason).sort()).toEqual(["removed", "removed"]);
  expect(participantByName(manifest, "Hanna").status).toBeUndefined();
  expect(rooms.uncaughtErrors).toEqual([]);
});
