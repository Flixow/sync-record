// Where a studio recording starts against its camera recording (ADR 0001, D18, "Sync").
//
// The editor lays a studio file on the timeline by where it begins in the camera file of the same person. The two recordings are MediaRecorders, and each file's
// content begins with the first frame the recorder is given, which is not the instant of the recorder's "start" event: for the camera file it comes up to a frame
// interval after the recorder was called, and for the studio file it is a camera frame that went through the pipeline, captured 100 to 150 ms before the
// recorder had it. Placing both by their start events puts the studio picture that much late (measured: 100 to 133 ms at 20 frames a second).
//
// The studio frames carry the timestamps of the camera frames they were cut from, so the two first frames can be compared on the camera's own clock,
// whatever happened between capture and recorder. That difference is what the studio file declares (`StudioTrackInfo.cameraOffsetMs`).

/** What the studio worker reports when the first frame of a studio segment is written. Timestamps are the camera frames' own, in microseconds. */
export interface FirstFrame {
  /** The first frame of the studio file. */
  timestampUs: number;
  /** The first frame the camera recording that runs beside the segment was given, when the worker could tell which it was. */
  cameraFirstTimestampUs: number | null;
  /** The reading of the camera's clock at the instant that camera recording was called (for when the worker could not tell the frame). */
  cameraCallTimestampUs: number | null;
  /** The camera's frame interval, ms. */
  intervalMs: number;
}

/**
 * How far into the camera file the studio file begins, ms on the camera's clock, or null when there is no camera recording to place it against (no figure is
 * declared and the start time stands). When the worker could not tell which frame the camera recording began with (the studio was not running then, a frame
 * was lost), that frame is taken to be half an interval after the call, which is right to within half a frame interval.
 */
export function cameraOffsetMs(first: FirstFrame): number | null {
  const cameraFirstUs = first.cameraFirstTimestampUs ?? (first.cameraCallTimestampUs === null ? null : first.cameraCallTimestampUs + (first.intervalMs * 1000) / 2);
  return cameraFirstUs === null ? null : (first.timestampUs - cameraFirstUs) / 1000;
}
