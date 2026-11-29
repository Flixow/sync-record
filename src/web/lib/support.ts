/** How this browser takes part in a session: with a local recording, as a conversation-only participant, or not at all. */
export type CaptureMode = "recorded" | "callOnly";

/** Names of missing browser features that block the local recording; empty when this browser can record for SyncRecord. */
export function supportedForRecording(): string[] {
  const missing: string[] = [];
  if (typeof MediaRecorder === "undefined") missing.push("MediaRecorder");
  if (!navigator.mediaDevices?.getUserMedia) missing.push("getUserMedia");
  if (!navigator.storage?.getDirectory) missing.push("OPFS");
  if (!isChromium()) missing.push("Chromium-based browser");
  if (!window.isSecureContext) missing.push("secure context (HTTPS)");
  return missing;
}

/** Names of missing browser features that block even the conversation (WebRTC and a microphone); empty when a call can run. */
export function supportedForCall(): string[] {
  const missing: string[] = [];
  if (typeof RTCPeerConnection === "undefined") missing.push("WebRTC");
  if (!navigator.mediaDevices?.getUserMedia) missing.push("getUserMedia");
  if (!window.isSecureContext) missing.push("secure context (HTTPS)");
  return missing;
}

/** What `supportedForRecording` says: the check of the home page, where only a recording-capable browser can start a session. */
export const supported = supportedForRecording;

/**
 * The room's mode from the two checks. A browser that cannot record but can run WebRTC joins as call only (it is not refused);
 * one that can do neither is `null` and gets the "not supported" screen.
 */
export function decideCaptureMode(missingForRecording: readonly string[], missingForCall: readonly string[]): CaptureMode | null {
  if (missingForRecording.length === 0) return "recorded";
  return missingForCall.length === 0 ? "callOnly" : null;
}

/** Chrome, Edge, Brave, Opera and other Chromium builds; Firefox and Safari record in other formats. */
export function isChromium(): boolean {
  const brands = (navigator as Navigator & { userAgentData?: { brands: { brand: string }[] } }).userAgentData?.brands;
  if (brands) return brands.some((entry) => entry.brand === "Chromium");
  return /Chrome\//.test(navigator.userAgent) && !/Firefox\//.test(navigator.userAgent);
}
