import type { Policy } from "./types.ts";

export function wrap<Arguments extends unknown[], T, Receiver = unknown>(
  fn: (this: Receiver, ...args: Arguments) => Promise<T>,
  policies: readonly Policy<T>[]
): (this: Receiver, ...args: Arguments) => Promise<T> {
  return async function wrapped(
    this: Receiver,
    ...args: Arguments
  ): Promise<T> {
    const base = () => fn.apply(this, args);
    // Policies applied outer-to-inner: first policy in array is outermost
    // Build chain from right to left so policies[0] wraps everything
    const chain = policies.reduceRight<() => Promise<T>>(
      (next, policy) => () => policy.execute(next),
      base
    );
    return await chain();
  };
}
