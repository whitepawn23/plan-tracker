/**
 * Coordinates write retries for SQLite contention outside any transaction.
 * Ties cancellation to server shutdown and the HTTP request.
 */
import { setTimeout as delay } from "node:timers/promises";
import { RetryableSqliteContention } from "../storage/sqlite.js";

/** Maximum time budget for a retried write. */
const retryBudgetMs = 5000;
/** Initial pause between complete attempts that have already left their transactions. */
const firstRetryDelayMs = 25;
/** Maximum growth limit for the pause between attempts. */
const maxRetryDelayMs = 100;
/** Exponential growth factor applied without exceeding the pause limit. */
const retryBackoffFactor = 2;
/** Maximum number of requests that may wait for retries at once. */
const maxPendingRetries = 32;

/** Function type that reruns a complete transactional write. */
export type WriteRetry = <T>(attempt: () => T) => Promise<T>;

/**
 * Creates a bounded retry policy for recognized SQLite contention.
 * Each invocation acquires a slot only after the first failure; combined
 * signals cancel waits on server shutdown or request closure.
 * @param shutdown Signal owned by the server lifecycle.
 * @param requestSignal Returns the current HTTP request signal, if available.
 * @returns A rerunner that propagates non-retryable errors and signal aborts.
 */
export function createWriteRetry(shutdown: AbortSignal, requestSignal: () => AbortSignal | undefined): WriteRetry {
  let pending = 0;
  return async function retryWrite<T>(attempt: () => T): Promise<T> {
    const signal = requestSignal();
    const cancellation = signal ? AbortSignal.any([shutdown, signal]) : shutdown;
    const deadline = performance.now() + retryBudgetMs;
    let wait = firstRetryDelayMs;
    cancellation.throwIfAborted();
    try {
      return attempt();
    } catch (error) {
      if (!(error instanceof RetryableSqliteContention) || pending >= maxPendingRetries) throw error;
      pending++;
      try {
        while (performance.now() + wait < deadline) {
          await delay(wait, undefined, { signal: cancellation });
          cancellation.throwIfAborted();
          if (performance.now() >= deadline) break;
          try {
            return attempt();
          } catch (nextError) {
            if (!(nextError instanceof RetryableSqliteContention)) throw nextError;
          }
          wait = Math.min(wait * retryBackoffFactor, maxRetryDelayMs);
        }
        throw error;
      } finally {
        pending--;
      }
    }
  };
}
