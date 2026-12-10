/**
 * Replay bookkeeping for the native GPS fix buffer.
 *
 * The Android foreground service records every fix natively while the WebView
 * is frozen, and the web layer drains them later. The buffer cursor must only
 * advance past fixes that were actually handed to the filter: advancing it
 * before (or regardless of) processing silently drops a whole screen-off
 * stretch, which is what turned the track into a straight Start → Finish line.
 */

export type NativeReplayItem = { index: number };

export type NativeReplayOutcome = {
  /** `since` value for the next drain. */
  nextIndex: number;
  /** Fixes that were successfully handled in this batch. */
  processed: number;
  /** The error that stopped the batch, or null when everything was handled. */
  error: unknown | null;
};

/**
 * Hands `fixes` to `handle` in order and returns the next buffer cursor.
 *
 * When one fix throws, the batch stops and the cursor is set to that fix's
 * index, so the next drain retries it instead of skipping it.
 */
export function replayNativeFixBatch<T extends NativeReplayItem>(
  fixes: T[],
  handle: (fix: T) => void,
  currentIndex: number,
  serverNextIndex: number,
): NativeReplayOutcome {
  let processed = 0;

  for (const fix of fixes) {
    try {
      handle(fix);
      processed += 1;
    } catch (error) {
      const failedIndex = Number.isFinite(fix.index) ? fix.index : currentIndex;
      return {
        nextIndex: Math.max(currentIndex, failedIndex),
        processed,
        error,
      };
    }
  }

  return {
    nextIndex: Math.max(currentIndex, Number.isFinite(serverNextIndex) ? serverNextIndex : currentIndex),
    processed,
    error: null,
  };
}
