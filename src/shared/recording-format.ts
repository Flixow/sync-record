/**
 * File extension of a recorded track, from the mime the client declared for it. The WebM muxer accepts only VP8/VP9/AV1 and
 * Opus/Vorbis, so H.264 (what Chrome's MediaRecorder writes for `video/x-matroska;codecs=avc1`) needs a Matroska file;
 * everything else stays WebM. The collector names its remuxed files with this and the browser names its local copy the same way.
 */
export function recordingExtension(mime: string): "mkv" | "webm" {
  return /x-matroska|avc1|h264/i.test(mime) ? "mkv" : "webm";
}
