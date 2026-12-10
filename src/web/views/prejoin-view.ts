import { ApiError, publicApi, saveCredentials } from "../lib/api.js";
import { describeCode } from "../lib/api-errors.js";
import { h } from "../lib/dom.js";
import { Prejoin, handOffChoice } from "../lib/prejoin.js";
import { browserEnv } from "../lib/room-env.js";
import { t } from "../i18n/index.js";
import { devicePanel } from "./device-panel.js";
import { header } from "./layout.js";

/**
 * The pre-join screen of somebody who opened an invite link: the name, the camera and microphone check and one button, "Join" (or
 * "Ask to join" when the host keeps a lobby). The token comes from the URL fragment and is never sent as a path. The devices open
 * here, before the join, and are handed over to the room page that follows. `dispose` releases them when the screen goes away.
 * Floating glass (S-1127, direction B): your own picture fills the window on the left, the form floats on the right over the dark
 * scene (not over the picture, so it needs no blur), the brand with the language is an island in the top left corner.
 */
export function prejoinView(sid: string, inviteToken: string | null, navigate: (path: string) => void): { el: HTMLElement; dispose: () => void } {
  const prejoin = new Prejoin(browserEnv());
  const picture = h("div", { class: "prejoin-picture", "data-testid": "prejoin-picture" }, h("p", { class: "prejoin-nopicture" }, t("prejoin.noPicture")));
  const panel = devicePanel(prejoin, picture);
  const error = h("div", { class: "form-error", role: "alert", "data-testid": "join-error" });
  const name = h("input", { id: "join-name", type: "text", required: true, pattern: ".*\\S.*", maxlength: "60", autocomplete: "name", "data-testid": "join-name" });
  const submit = h("button", { type: "submit", class: "btn btn-primary btn-large", "data-testid": "join-submit" }, t("join.button"));
  const needDevices = h("p", { class: "hint", "data-testid": "join-needs-devices" }, t("join.needDevices"));
  const studioHint = h("p", { class: "hint", "data-testid": "join-studio", hidden: true });
  let joining = false;
  let lobby = false;

  if (!inviteToken) error.textContent = t("join.missing");

  const messageFor = (cause: unknown): string => {
    if (cause instanceof ApiError) {
      // session_locked, session_full, join_limit, lobby_full, rate_limited and the rest have their own wording.
      const described = describeCode(cause.code, cause.body, t);
      if (described !== null) return described;
      if (cause.code === "session_not_found") return t("join.notFound");
      if (cause.status === 401 || cause.status === 403) return t("join.invalid");
    }
    return t("err.generic", { message: cause instanceof Error ? cause.message : "?" });
  };

  function update(): void {
    submit.disabled = !inviteToken || joining || !prejoin.canJoin;
    submit.textContent = joining ? t("join.joining") : t(lobby ? "join.ask" : "join.button");
    needDevices.hidden = !inviteToken || prejoin.canJoin;
    panel.update();
  }

  const form = h(
    "form",
    {
      class: "prejoin-form glass",
      onsubmit: (event: Event) => {
        event.preventDefault();
        if (!inviteToken || joining || !prejoin.canJoin) return;
        joining = true;
        error.textContent = "";
        update();
        const displayName = name.value.trim();
        publicApi
          .join(sid, inviteToken, displayName)
          .then((joined) => {
            saveCredentials(sid, { participantId: joined.participantId, participantToken: joined.participantToken, name: displayName, host: false, inviteToken });
            handOffChoice(sid, prejoin.takeChoice());
            navigate(`/join/${sid}`);
          })
          .catch((cause: unknown) => {
            joining = false;
            error.textContent = messageFor(cause);
            update();
          });
      },
    },
    h("p", { class: "prejoin-eyebrow" }, t("room.session", { id: sid.slice(0, 8) })),
    h("h1", { class: "prejoin-title" }, t("prejoin.title")),
    h("p", { class: "prejoin-lead" }, t("prejoin.lead")),
    h("label", { for: "join-name" }, t("join.name")),
    name,
    h("div", { class: "prejoin-devices" }, panel.el, studioHint),
    needDevices,
    error,
    submit,
  );

  prejoin.subscribe(update);
  update();
  void prejoin.init();
  if (inviteToken) {
    // Only the label depends on it: a failure here is told again, with its reason, when the person presses the button.
    void publicApi
      .joinInfo(sid, inviteToken)
      .then((info) => {
        lobby = info.lobby;
        prejoin.setStudio(info.studio, info.seat);
        studioHint.hidden = info.studio === null;
        studioHint.textContent = info.studio === null ? "" : t("prejoin.studio", { studio: t(`studio.name.${info.studio}`), n: info.seat + 1 });
        update();
      })
      .catch(() => undefined);
  }

  const el = h("div", { class: "shell", "data-call": "true", "data-prejoin": "true" }, header(), h("main", { class: "prejoin-stage" }, picture, form));
  return {
    el,
    dispose: () => {
      panel.dispose();
      prejoin.dispose();
    },
  };
}
