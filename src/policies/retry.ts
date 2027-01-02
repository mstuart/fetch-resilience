import type { Policy } from "../types.ts";

export interface RetryOptions {
  /** Number of retries after the initial call. Must be a non-negative safe integer. */
  attempts: number;
  backoff?: "fixed" | "exponential" | "linear";
  delayMs?: number;
  jitter?: boolean;
  retryOn?: number[];
  retryOnError?: boolean;
}

const DEFAULT_RETRY_ON = [429, 500, 502, 503, 504];
const maximumTimeout = 2_147_483_647;

function computeDelay(
  attempt: number,
  backoff: "fixed" | "exponential" | "linear",
  delayMs: number,
  jitter: boolean
): number {
  if (delayMs === 0) {
    return 0;
  }
  let delay: number;
  switch (backoff) {
    case "exponential":
      delay = delayMs * 2 ** attempt;
      break;
    case "linear":
      delay = delayMs * attempt;
      break;
    default:
      delay = delayMs;
      break;
  }
  if (jitter) {
    delay += Math.random() * delayMs;
  }
  return Math.min(delay, maximumTimeout);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function retry(opts: RetryOptions): Policy {
  const {
    attempts,
    backoff = "fixed",
    delayMs = 100,
    jitter = false,
    retryOn = DEFAULT_RETRY_ON,
    retryOnError = true,
  } = opts;

  if (!Number.isSafeInteger(attempts) || attempts < 0) {
    throw new TypeError("attempts must be a non-negative safe integer");
  }
  if (!Number.isFinite(delayMs) || delayMs < 0) {
    throw new TypeError("delayMs must be a non-negative finite number");
  }
  if (delayMs > maximumTimeout) {
    throw new RangeError(`delayMs must be at most ${maximumTimeout}`);
  }

  return {
    execute(fn: () => Promise<Response>): Promise<Response> {
      const executeAttempt = async (attempt: number): Promise<Response> => {
        try {
          const response = await fn();
          if (attempt < attempts && retryOn.includes(response.status)) {
            // Cleanup must not stall retries or change their outcome.
            Promise.resolve()
              .then(() => response.body?.cancel())
              .catch(() => undefined);
            const delay = computeDelay(attempt + 1, backoff, delayMs, jitter);
            await sleep(delay);
            return executeAttempt(attempt + 1);
          }
          return response;
        } catch (err) {
          if (!retryOnError || attempt === attempts) {
            throw err;
          }
          const delay = computeDelay(attempt + 1, backoff, delayMs, jitter);
          await sleep(delay);
          return executeAttempt(attempt + 1);
        }
      };

      return executeAttempt(0);
    },
  };
}
