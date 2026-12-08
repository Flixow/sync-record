import { monitorEventLoopDelay } from "node:perf_hooks";
import { logLine } from "./post/jobs.js";

/** A window whose worst event-loop delay reaches this is logged: every request waited that long. */
export const LAG_LOG_MS = 200;
const WINDOW_MS = 10_000;

/**
 * Watches the delay of the event loop and logs one `event_loop_lag` line for every 10 s window in which it stalled for `LAG_LOG_MS` or more
 * (S-1160: a scene plan of a long episode held every request for up to 53 s and the logs said nothing). Returns the stop function.
 */
export function startLagMonitor(): () => void {
  const histogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();
  const timer = setInterval(() => {
    const maxMs = histogram.max / 1e6;
    if (maxMs >= LAG_LOG_MS) logLine({ event: "event_loop_lag", maxMs: Math.round(maxMs), p99Ms: Math.round(histogram.percentile(99) / 1e6), meanMs: Math.round(histogram.mean / 1e6), windowMs: WINDOW_MS });
    histogram.reset();
  }, WINDOW_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
    histogram.disable();
  };
}
