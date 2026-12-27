import { describe, expect, it } from "vitest";
import { isEventsDeadLetterQueue, isEventsQueue } from "../../src/events";

// Step 18: staging adds "-staging" to every queue name (cloudflare.config.ts), and the
// same queue() handler runs in both Workers. These names must route the same way.
describe("queue routing in every mode", () => {
  const production = "learn-mcp-step-18";
  const staging = "learn-mcp-step-18-staging";

  for (const worker of [production, staging]) {
    it(`routes ${worker}'s events queues to event delivery`, () => {
      expect(isEventsQueue(`${worker}-events`)).toBe(true);
      expect(isEventsQueue(`${worker}-events-dlq`)).toBe(true);
      expect(isEventsDeadLetterQueue(`${worker}-events-dlq`)).toBe(true);
      expect(isEventsDeadLetterQueue(`${worker}-events`)).toBe(false);
    });

    it(`leaves ${worker}'s import queues to the import consumer`, () => {
      expect(isEventsQueue(`${worker}-order-imports`)).toBe(false);
      expect(isEventsQueue(`${worker}-order-imports-dlq`)).toBe(false);
    });
  }
});
