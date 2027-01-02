import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { retry } from "../src/policies/retry.ts";

function mockResponse(status: number): Response {
  return { ok: status >= 200 && status < 300, status } as Response;
}

describe("RetryPolicy", () => {
  it("rejects retry counts that cannot bound execution", () => {
    for (const attempts of [
      -1,
      0.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      assert.throws(() => retry({ attempts }), TypeError);
    }
  });

  it("cancels discarded response bodies before the next attempt", async () => {
    let cancelled = 0;
    let calls = 0;
    const discarded = new Response(
      new ReadableStream({
        cancel() {
          cancelled += 1;
        },
      }),
      { status: 503 }
    );
    const last = new Response("last response", { status: 503 });
    const response = await retry({ attempts: 1, delayMs: 0 }).execute(() => {
      calls += 1;
      if (calls === 1) {
        return Promise.resolve(discarded);
      }
      assert.equal(cancelled, 1);
      return Promise.resolve(last);
    });
    assert.equal(response, last);
    assert.equal(await response.text(), "last response");
    assert.equal(calls, 2);
  });

  it("continues retries when response body cancellation rejects", async () => {
    let calls = 0;
    const discarded = new Response(
      new ReadableStream({
        cancel() {
          return Promise.reject(new Error("cancel failed"));
        },
      }),
      { status: 503 }
    );
    const success = new Response("ok");
    const response = await retry({
      attempts: 1,
      delayMs: 0,
      retryOnError: false,
    }).execute(() => {
      calls += 1;
      return Promise.resolve(calls === 1 ? discarded : success);
    });
    assert.equal(response, success);
    assert.equal(calls, 2);
  });

  it("continues retries when response body cancellation throws", async () => {
    const first = new Response(null, { status: 503 });
    Object.defineProperty(first, "body", {
      value: {
        cancel() {
          throw new Error("cancel failed synchronously");
        },
      },
    });
    const second = new Response(null, { status: 200 });
    const attempts = [first, second].values();
    const policy = retry({ attempts: 1, delayMs: 0, retryOnError: false });

    const result = await policy.execute(() => {
      const response = attempts.next().value;
      assert.ok(response);
      return Promise.resolve(response);
    });

    assert.equal(result, second);
  });

  it("continues retries when response body cancellation never settles", async () => {
    let calls = 0;
    let cancellations = 0;
    const discarded = new Response(
      new ReadableStream({
        cancel() {
          cancellations += 1;
          return new Promise<void>(() => undefined);
        },
      }),
      { status: 503 }
    );
    const success = new Response("ok");
    const result = retry({ attempts: 1, delayMs: 0 }).execute(() => {
      calls += 1;
      return Promise.resolve(calls === 1 ? discarded : success);
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const response = await Promise.race([
        result,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error("cleanup stalled retry")),
            1000
          );
        }),
      ]);
      assert.equal(response, success);
      assert.equal(calls, 2);
      assert.equal(cancellations, 1);
    } finally {
      clearTimeout(timer);
    }
  });

  it("returns immediately on success", async () => {
    const policy = retry({ attempts: 3 });
    let callCount = 0;
    const result = await policy.execute(() => {
      callCount += 1;
      return Promise.resolve(mockResponse(200));
    });
    assert.equal(result.status, 200);
    assert.equal(callCount, 1);
  });

  it("retries on 500 and returns on eventual success", async () => {
    const policy = retry({ attempts: 3, delayMs: 1 });
    let callCount = 0;
    const result = await policy.execute(() => {
      callCount += 1;
      if (callCount < 3) {
        return Promise.resolve(mockResponse(500));
      }
      return Promise.resolve(mockResponse(200));
    });
    assert.equal(result.status, 200);
    assert.equal(callCount, 3);
  });

  it("returns last failing response after exhausting attempts", async () => {
    const policy = retry({ attempts: 2, delayMs: 1 });
    let callCount = 0;
    const result = await policy.execute(() => {
      callCount += 1;
      return Promise.resolve(mockResponse(503));
    });
    assert.equal(result.status, 503);
    assert.equal(callCount, 3); // initial + 2 retries
  });

  it("does not retry on non-retryable status codes", async () => {
    const policy = retry({ attempts: 3, delayMs: 1 });
    let callCount = 0;
    const result = await policy.execute(() => {
      callCount += 1;
      return Promise.resolve(mockResponse(400));
    });
    assert.equal(result.status, 400);
    assert.equal(callCount, 1);
  });

  it("retries on network errors when retryOnError is true", async () => {
    const policy = retry({ attempts: 2, delayMs: 1, retryOnError: true });
    let callCount = 0;
    const result = await policy.execute(() => {
      callCount += 1;
      if (callCount < 2) {
        return Promise.reject(new Error("Network error"));
      }
      return Promise.resolve(mockResponse(200));
    });
    assert.equal(result.status, 200);
    assert.equal(callCount, 2);
  });

  it("does not retry on network errors when retryOnError is false", async () => {
    const policy = retry({ attempts: 2, delayMs: 1, retryOnError: false });
    let callCount = 0;
    await assert.rejects(
      async () => {
        await policy.execute(() => {
          callCount += 1;
          return Promise.reject(new Error("Network error"));
        });
      },
      { message: "Network error" }
    );
    assert.equal(callCount, 1);
  });

  it("uses custom retryOn status codes", async () => {
    const policy = retry({ attempts: 2, delayMs: 1, retryOn: [418] });
    let callCount = 0;
    const result = await policy.execute(() => {
      callCount += 1;
      if (callCount < 2) {
        return Promise.resolve(mockResponse(418));
      }
      return Promise.resolve(mockResponse(200));
    });
    assert.equal(result.status, 200);
    assert.equal(callCount, 2);
  });

  it("exponential backoff increases delay between retries", async () => {
    const policy = retry({
      attempts: 3,
      backoff: "exponential",
      delayMs: 50,
      jitter: false,
    });
    const timestamps: number[] = [];
    let callCount = 0;
    await policy.execute(() => {
      callCount += 1;
      timestamps.push(Date.now());
      if (callCount <= 3) {
        return Promise.resolve(mockResponse(500));
      }
      return Promise.resolve(mockResponse(200));
    });
    // timestamps[0] -> initial call
    // timestamps[1] -> after 50*2^1 = 100ms
    // timestamps[2] -> after 50*2^2 = 200ms
    // timestamps[3] -> after 50*2^3 = 400ms
    assert.ok(timestamps.length >= 3, "Should have at least 3 calls");
    const gap1 = timestamps[1] - timestamps[0];
    const gap2 = timestamps[2] - timestamps[1];
    // Exponential should show increasing delays (with some tolerance)
    assert.ok(
      gap1 >= 80,
      `First gap ${gap1}ms should be >= 80ms (target ~100ms)`
    );
    assert.ok(
      gap2 >= 160,
      `Second gap ${gap2}ms should be >= 160ms (target ~200ms)`
    );
    assert.ok(
      gap2 > gap1,
      `Second gap (${gap2}ms) should be larger than first (${gap1}ms)`
    );
  });

  it("linear backoff increases delay linearly", async () => {
    const policy = retry({
      attempts: 3,
      backoff: "linear",
      delayMs: 50,
      jitter: false,
    });
    const timestamps: number[] = [];
    let callCount = 0;
    await policy.execute(() => {
      callCount += 1;
      timestamps.push(Date.now());
      if (callCount <= 2) {
        return Promise.resolve(mockResponse(500));
      }
      return Promise.resolve(mockResponse(200));
    });
    // timestamps[1] after delay = 50*1 = 50ms
    // timestamps[2] after delay = 50*2 = 100ms
    const gap1 = timestamps[1] - timestamps[0];
    const gap2 = timestamps[2] - timestamps[1];
    assert.ok(gap1 >= 35, `First gap ${gap1}ms should be ~50ms`);
    assert.ok(gap2 >= 80, `Second gap ${gap2}ms should be ~100ms`);
  });
});
