/** A source of "now" in ms since the epoch; policies take one so tests move time without sleeping. */
export type Clock = () => number;

export const systemClock: Clock = () => performance.timeOrigin + performance.now();
