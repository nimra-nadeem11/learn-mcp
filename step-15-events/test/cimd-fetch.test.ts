import { describe, expect, it } from "vitest";
import { createMetadataFetcher, RefusedMetadataFetchError } from "../src/cimd-fetch";

// Our fetcher for Client ID Metadata Documents (src/cimd-fetch.ts), tested with
// a fake network so each answer can be chosen: a redirect must be refused, and
// 304 Not Modified must come back to Better Auth, which uses it to revalidate
// a cached document with If-None-Match.

const DOCUMENT_URL = "https://chatgpt.com/oauth/client.json";

/** A fake fetch that answers every request with `status`, and records calls. */
function fakeNetwork(status: number) {
  const calls: { url: string; redirect: RequestInit["redirect"] }[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: input instanceof Request ? input.url : input.toString(), redirect: init?.redirect });
    const headers: Record<string, string> =
      status >= 300 && status < 400 && status !== 304 ? { location: "https://attacker.example/evil.json" } : {};
    const body = status === 200 ? JSON.stringify({ client_id: DOCUMENT_URL }) : null;
    return new Response(body, { status, headers });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

describe("Client ID Metadata Document fetcher", () => {
  for (const status of [301, 302, 303, 307, 308]) {
    it(`refuses a ${status} redirect instead of following it`, async () => {
      const { fetchImpl, calls } = fakeNetwork(status);
      const fetcher = createMetadataFetcher(fetchImpl);
      await expect(fetcher(DOCUMENT_URL)).rejects.toThrow(RefusedMetadataFetchError);
      // One request, made with redirect: "manual", and the Location never visited.
      expect(calls).toEqual([{ url: DOCUMENT_URL, redirect: "manual" }]);
    });
  }

  it("lets 304 Not Modified through, so a cached document can be revalidated", async () => {
    const { fetchImpl } = fakeNetwork(304);
    const response = await createMetadataFetcher(fetchImpl)(DOCUMENT_URL, { headers: { "if-none-match": '"v1"' } });
    expect(response.status).toBe(304);
  });

  it("returns a 200 document to Better Auth", async () => {
    const { fetchImpl } = fakeNetwork(200);
    const response = await createMetadataFetcher(fetchImpl)(DOCUMENT_URL);
    expect(response.status).toBe(200);
  });

  it("refuses plain HTTP and private or local addresses before any request", async () => {
    const { fetchImpl, calls } = fakeNetwork(200);
    const fetcher = createMetadataFetcher(fetchImpl);
    for (const url of ["http://chatgpt.com/oauth/client.json", "https://localhost/client.json", "https://127.0.0.1/c.json", "https://10.0.0.5/c.json", "https://169.254.169.254/latest"]) {
      await expect(fetcher(url), url).rejects.toThrow(RefusedMetadataFetchError);
    }
    expect(calls).toEqual([]);
  });
});
