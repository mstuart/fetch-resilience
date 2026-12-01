import { bulkhead, circuitBreaker, timeout, wrap } from "../dist/index.js";

const query = wrap(
  () => Promise.resolve([{ id: 1 }]),
  [
    timeout({ ms: 2000 }),
    bulkhead({ maxConcurrent: 2 }),
    circuitBreaker({ halfOpenAfter: 10, threshold: 2 }),
  ]
);
export const result: Promise<{ id: number }[]> = query();
const readonlyPolicies = [timeout<number>({ ms: 10 })] as const;
export const readonlyResult: Promise<number> = wrap(
  (value: number) => Promise.resolve(value),
  readonlyPolicies
)(42);
export const nullResult: Promise<null> = timeout<null>({ ms: 10 }).execute(() =>
  Promise.resolve(null)
);
