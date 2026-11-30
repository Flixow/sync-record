/// <reference types="vite/client" />
// Where the studio files are served from: every one is a hashed file of this build, served by the collector from its own origin
// (the page's policy allows nothing else: no CDN, no blob: worker). The model and the WebAssembly files are imported as URLs, the
// pictures are found by their folder, so adding a studio is a folder and an id in `STUDIO_IDS`.

import { STUDIO_SEATS, type StudioId } from "../../shared/protocol.js";
import modelUrl from "../assets/studio/selfie_segmenter_landscape.tflite?url";
import wasmLoaderUrl from "../../../node_modules/@mediapipe/tasks-vision/wasm/vision_wasm_internal.js?url";
import wasmBinaryUrl from "../../../node_modules/@mediapipe/tasks-vision/wasm/vision_wasm_internal.wasm?url";

const pictures = import.meta.glob<string>("../assets/studios/*/*.webp", { eager: true, query: "?url", import: "default" });

export const MODEL_FILES = { model: modelUrl, wasmLoader: wasmLoaderUrl, wasmBinary: wasmBinaryUrl } as const;

/** The 1280 x 720 picture of a seat: the room as seen from that seat. */
export function seatPictureUrl(studio: StudioId, seat: number): string | null {
  return pictures[`../assets/studios/${studio}/${seat}.webp`] ?? null;
}

/** The 320 x 180 preview of a seat, for the picker. */
export function seatThumbUrl(studio: StudioId, seat: number): string | null {
  return pictures[`../assets/studios/${studio}/thumb-${seat}.webp`] ?? null;
}

/** Every seat of a studio, for the picker. */
export const seatNumbers = Array.from({ length: STUDIO_SEATS }, (_, seat) => seat);
