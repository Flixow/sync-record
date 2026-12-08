import type { PartialTranscript } from "../../shared/transcript.js";

/** The words of the running transcript job the page holds, and the job (`run`) they belong to. */
export interface LiveHeld {
  run: string | null;
  words: PartialTranscript["words"];
}

export const NO_LIVE_WORDS: LiveHeld = { run: null, words: [] };

export interface LiveMerge {
  held: LiveHeld;
  /**
   * False when the answer did not continue what the page holds (another run that already has words before the ones asked for, or a gap):
   * the held words were dropped and the page must ask again from 0.
   */
  continued: boolean;
}

/**
 * Joins the answer of `GET …/transcript/partial?since=<held words>` to the words held. Within one run the list only grows and the answer holds
 * the words from `since` on, so they are appended. Another run, or an answer that does not start where the held list ends, starts over: an
 * answer from 0 replaces the list, any other one is dropped and asks to be fetched again from 0.
 */
export function mergeLive(held: LiveHeld, answer: Pick<PartialTranscript, "run" | "from" | "words">): LiveMerge {
  const sameRun = held.run === answer.run;
  if (sameRun && answer.from === held.words.length) {
    return { held: answer.words.length === 0 ? held : { run: held.run, words: held.words.concat(answer.words) }, continued: true };
  }
  if (answer.from === 0) return { held: { run: answer.run, words: answer.words.slice() }, continued: true };
  return { held: NO_LIVE_WORDS, continued: false };
}
