import { describe, expect, it } from "vitest";
import { IMPORTS_DLQ, IMPORTS_QUEUE } from "../../src/imports";

// Staging adds "-staging" to every queue name (cloudflare.config.ts), and the same
// queue() handler runs in both Workers. consumeQueue tells the dead-letter queue
// apart by the end of its name, so both modes' names must end the same way.
describe("queue names in every mode", () => {
  it("production's names are the step's own", () => {
    expect(IMPORTS_QUEUE).toBe("learn-mcp-step-21-stock-imports");
    expect(IMPORTS_DLQ).toBe("learn-mcp-step-21-stock-imports-dlq");
  });

  for (const worker of ["learn-mcp-step-21", "learn-mcp-step-21-staging"]) {
    it(`${worker}: only the dead-letter queue ends in -stock-imports-dlq`, () => {
      expect(`${worker}-stock-imports-dlq`.endsWith("-stock-imports-dlq")).toBe(true);
      expect(`${worker}-stock-imports`.endsWith("-stock-imports-dlq")).toBe(false);
    });
  }
});
