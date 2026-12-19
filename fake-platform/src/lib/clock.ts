/** Returns the current time in milliseconds. Injected so tests can move time forward. */
export type Clock = () => number;

export const systemClock: Clock = () => Date.now();
