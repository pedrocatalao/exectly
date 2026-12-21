// Rules the server holds to and the page follows, kept in one place: the Worker imports this file, and the
// page loads it as it is. Plain JavaScript (types in JSDoc), so neither side needs a build step for it.

/** A schedule's tags: at most this many, each at most this many characters. */
export const MAX_TAGS = 5;
export const MAX_TAG_LENGTH = 24;

/** A chain's steps, all branches together. */
export const MAX_CHAIN_STEPS = 10;

/** A chain's or a notification channel's name, in characters. */
export const MAX_NAME = 80;

/**
 * Whether a chain step set to run `when` follows a step that ended with `conclusion`.
 * @param {'success' | 'failure' | 'always'} when
 * @param {string | null} conclusion
 * @returns {boolean}
 */
export function runsAfter(when, conclusion) {
  const ok = conclusion === 'success';
  return when === 'always' || (when === 'success' ? ok : !ok);
}

/**
 * The step that runs after step `i` ended with `conclusion`, or -1 for none. A step has at most one step
 * after it for each outcome, so a run follows one path; a cancelled one stops.
 * @param {{ parent: number | null, when: 'success' | 'failure' | 'always' }[]} steps
 * @param {number} i
 * @param {string | null} conclusion
 * @returns {number}
 */
export function nextStep(steps, i, conclusion) {
  if (conclusion === 'cancelled') return -1;
  return steps.findIndex((s, k) => k > 0 && s.parent === i && runsAfter(s.when, conclusion));
}
