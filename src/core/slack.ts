/** How much worse a measure may get before it counts as worse: shared by eval --compare and tuning. */

/** Input tokens per run may grow this much over the baseline before it counts as worse. */
export const COST_SLACK = 1.25;
/** Wall time per run: looser, live latency is noisy. */
export const TIME_SLACK = 1.5;
/**
 * ...and only when it is also this much slower per run: a few hundred ms of engine time (a
 * scripted run) vary by more than 1.5x with the machine's load, which says nothing.
 */
export const TIME_FLOOR_MS = 10_000;
