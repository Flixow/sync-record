import { mediaStartMs } from "../../shared/project.js";

/**
 * Where a video proxy is when the project clock reads `projectMs`. A proxy holds the recording only: its time 0 is project time `startMs`
 * (`SourceVideo.startMs`, absent = 0), so a player seeks it to `projectMs - startMs` and shows nothing before that, nor after the proxy has ended.
 */
export interface ProxyPosition {
  /** Seconds into the proxy (never negative: before the start the proxy waits at 0). */
  at: number;
  /** The proxy has a picture for this instant. */
  show: boolean;
}

/** A proxy whose container duration is a frame or two short of its last picture still shows that picture. */
export const PROXY_END_SLACK_S = 0.1;

/** `durationS` is the proxy's duration once the browser knows it (NaN before). A proxy made before the stages were split runs to the project's end, so it never ends early. */
export function proxyPosition(projectMs: number, startMs: number | undefined, durationS: number): ProxyPosition {
  const start = mediaStartMs({ startMs });
  if (projectMs < start) return { at: 0, show: false };
  const at = (projectMs - start) / 1000;
  const ended = Number.isFinite(durationS) && durationS > 0 && at > durationS + PROXY_END_SLACK_S;
  return { at, show: !ended };
}
