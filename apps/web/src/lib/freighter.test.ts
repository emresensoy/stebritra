import { describe, expect, it, vi } from "vitest";
import { withTimeout } from "./freighter";

describe("withTimeout", () => {
  it("returns the promise's value when it settles in time", async () => {
    await expect(withTimeout(Promise.resolve("signed"), 1000, "late")).resolves.toBe("signed");
  });

  it("returns the fallback when the promise never settles", async () => {
    vi.useFakeTimers();
    try {
      const result = withTimeout(new Promise<string>(() => {}), 1000, "late");
      await vi.advanceTimersByTimeAsync(1000);
      await expect(result).resolves.toBe("late");
    } finally {
      vi.useRealTimers();
    }
  });

  it("passes rejections through", async () => {
    await expect(withTimeout(Promise.reject(new Error("declined")), 1000, "late")).rejects.toThrow("declined");
  });
});
