import "./styles.css";
import "./styles-shorts-range.css";
import "./styles-shorts-stage.css";
import "./styles-shorts-board.css";
import { ApiError, SessionApi, forgetCredentials, loadCredentials, saveCredentials, type StoredCredentials } from "./lib/api.js";
import { inviteOpensJoinForm } from "./lib/invite-reentry.js";
import { MediaTokenKeeper } from "./lib/media-token.js";
import { LocalRecording } from "./lib/opfs.js";
import { takeHandedOffChoice } from "./lib/prejoin.js";
import { ProjectApi } from "./lib/project-api.js";
import type { Room } from "./lib/room.js";
import { initLang, onLangChange, t } from "./i18n/index.js";
import { claimView, noAccessView } from "./views/access.js";
import { homeView } from "./views/home.js";

const app = document.getElementById("app");
if (!app) throw new Error("missing #app");

// The project editor and the call are chunks of their own; a page opened before a deploy asks for chunk names that are gone. Loading the
// page again fetches the new build; at most once in 30 s, so a chunk that keeps failing does not reload the page in a loop.
const CHUNK_RELOAD_KEY = "syncrecord.chunkReloadAt";
window.addEventListener("vite:preloadError", () => {
  if (Date.now() - Number(sessionStorage.getItem(CHUNK_RELOAD_KEY) ?? 0) < 30_000) return;
  sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()));
  location.reload();
});

initLang();

let room: Room | null = null;
let roomUnsubscribe: (() => void) | null = null;
let rendering = 0;
let disposeProject: (() => void) | null = null;
let disposePrejoin: (() => void) | null = null;
let focusHeading = false;

function navigate(path: string): void {
  history.pushState(null, "", path);
  focusHeading = true;
  void render();
}

function show(view: HTMLElement): void {
  app?.replaceChildren(view);
  const heading = view.querySelector("h1");
  document.title = heading?.textContent ? `${heading.textContent} · ${t("brand.name")}` : t("brand.name");
  if (focusHeading && heading) {
    heading.tabIndex = -1;
    heading.focus();
  }
  focusHeading = false;
}

function disposeRoom(): void {
  roomUnsubscribe?.();
  roomUnsubscribe = null;
  room?.dispose();
  room = null;
}

/**
 * An invite link opened in a browser that already holds a participant of that session: the stored participant wins (it keeps the
 * room, the recordings and the uploads), except when it has no seat to go back to and nothing left to upload; then the link opens
 * the join form again (a new participant, through the lobby and the lock like anybody else).
 */
async function inviteOpensJoinFormAgain(sid: string, credentials: StoredCredentials): Promise<boolean> {
  if (credentials.host) return false;
  let unfinished = 0;
  try {
    unfinished = (await LocalRecording.list(sid)).filter((rec) => rec.meta.participantId === credentials.participantId && !rec.meta.complete).length;
  } catch {
    // a browser without local storage for recordings has none to protect
  }
  try {
    const view = await new SessionApi(sid, credentials.participantToken).view();
    return inviteOpensJoinForm({ host: false, status: view.you.status, admitted: view.you.admitted, unfinishedRecordings: unfinished });
  } catch (error) {
    // The stored token is not accepted any more (expired): somebody with a fresh link and nothing to upload starts again.
    return error instanceof ApiError && error.status === 401 && unfinished === 0;
  }
}

async function renderProject(sid: string, ticket: number): Promise<void> {
  disposeRoom();
  const credentials = loadCredentials(sid);
  if (!credentials?.host) {
    show(noAccessView());
    return;
  }
  // Visiting the page renews the host token (sliding expiry), as the room page does.
  let token = credentials.participantToken;
  try {
    token = (await new SessionApi(sid, token).view()).renewedToken;
    saveCredentials(sid, { ...credentials, participantToken: token });
  } catch {
    // the project calls report an expired token themselves
  }
  // The media token lasts hours and a project page stays open for days: the keeper renews it before it runs out and retries a failed request,
  // so media URLs built later are valid. A failure of the first request does not block the page: the player shows it and its retry asks again.
  const api = new SessionApi(sid, token);
  const mediaTokens = new MediaTokenKeeper(() => api.mediaToken());
  const [{ projectView }] = await Promise.all([import("./views/project-view.js"), mediaTokens.refresh()]);
  if (ticket !== rendering) {
    mediaTokens.dispose();
    return;
  }
  const onVisible = (): void => {
    if (document.visibilityState === "visible") mediaTokens.wake();
  };
  document.addEventListener("visibilitychange", onVisible);
  const view = projectView(new ProjectApi(sid, token, mediaTokens));
  disposeProject = () => {
    view.dispose();
    document.removeEventListener("visibilitychange", onVisible);
    mediaTokens.dispose();
  };
  show(view.el);
}

function loadCall() {
  return Promise.all([import("./lib/room.js"), import("./views/room-view.js")]);
}

async function render(): Promise<void> {
  const ticket = (rendering += 1);
  disposeProject?.();
  disposeProject = null;
  disposePrejoin?.();
  disposePrejoin = null;
  const projectMatch = /^\/project\/([a-z0-9-]+)\/?$/.exec(location.pathname);
  if (projectMatch?.[1]) {
    await renderProject(projectMatch[1], ticket);
    return;
  }
  const claimMatch = /^\/claim\/([a-z0-9-]+)\/?$/.exec(location.pathname);
  if (claimMatch?.[1]) {
    disposeRoom();
    const fragment = location.hash.startsWith("#") ? location.hash.slice(1) : "";
    show(claimView(claimMatch[1], fragment || null, navigate));
    return;
  }
  const match = /^\/join\/([a-z0-9-]+)\/?$/.exec(location.pathname);
  if (!match || !match[1]) {
    disposeRoom();
    const view = await homeView(navigate);
    if (ticket === rendering) show(view);
    return;
  }
  const sid = match[1];
  let credentials = loadCredentials(sid);
  const invite = location.hash.startsWith("#") ? location.hash.slice(1) : "";
  if (credentials && invite && (!room || room.sid !== sid) && (await inviteOpensJoinFormAgain(sid, credentials))) {
    forgetCredentials(sid);
    credentials = null;
  }
  if (ticket !== rendering) return;
  if (!credentials) {
    const { prejoinView } = await import("./views/prejoin-view.js");
    if (ticket !== rendering) return;
    disposeRoom();
    const fragment = location.hash.startsWith("#") ? location.hash.slice(1) : "";
    const join = prejoinView(sid, fragment || null, navigate);
    disposePrejoin = join.dispose;
    show(join.el);
    // The call's code loads while the guest picks devices: Join waits for no download, and a deploy before the click cannot reload the page
    // and drop the device choice (it lives in memory only).
    void loadCall().catch(() => undefined);
    return;
  }
  const [{ Room }, { roomView }] = await loadCall();
  if (ticket !== rendering) return;
  // The invite token only lives in the fragment until it is exchanged; remove it from the address bar.
  if (location.hash) history.replaceState(null, "", location.pathname);

  if (!room || room.sid !== sid) {
    disposeRoom();
    room = new Room(sid, credentials, undefined, takeHandedOffChoice(sid));
    void room.init();
  }
  const view = roomView(room);
  roomUnsubscribe?.();
  let queued = false;
  roomUnsubscribe = room.subscribe(() => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      view.update();
    });
  });
  if (ticket === rendering) show(view.el);
}

onLangChange(() => void render());
window.addEventListener("popstate", () => {
  focusHeading = true;
  void render();
});
void render();
