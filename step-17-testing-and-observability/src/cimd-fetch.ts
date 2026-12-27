import { isPublicRoutableHost } from "@better-auth/core/utils/host";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

// Why our own fetcher: a client such as ChatGPT names itself with a URL (its
// Client ID Metadata Document, for example https://chatgpt.com/oauth/client.json),
// and our auth server fetches that URL. Fetching a URL someone else chose is
// risky (server-side request forgery), so Better Auth's cimd() plugin asks the
// app to supply a fetcher with strict rules. The one Better Auth ships
// (@better-auth/cimd/node) uses Node's DNS and https modules to pin the IP
// address, which a Worker can't do. A Worker's fetch() goes out through
// Cloudflare's network and can't reach private or internal addresses at all,
// so here we enforce the rest ourselves:
//   1. HTTPS only, to a public host name (no localhost, no private IPs).
//   2. Never follow a redirect: a redirect could send us somewhere the client
//      didn't prove it owns. 301, 302, 303, 307 and 308 are refused.
//   3. 304 Not Modified is NOT a redirect. Better Auth revalidates a cached
//      document with If-None-Match, and 304 means "your copy is still good".

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export class RefusedMetadataFetchError extends TypeError {}

/** The request's URL, whether fetch() was given a string, a URL or a Request. */
function urlOf(input: RequestInfo | URL): URL {
  if (input instanceof URL) return input;
  if (typeof input === "string") return new URL(input);
  return new URL(input.url);
}

/**
 * Builds the fetcher. `fetchImpl` is the real fetch() in the Worker; tests pass
 * a fake one so they can answer with a redirect or a 304 without the internet.
 */
export function createMetadataFetcher(fetchImpl: typeof fetch = fetch): ClientMetadataResourceFetch {
  return async (input, init) => {
    const url = urlOf(input);
    if (url.protocol !== "https:") {
      throw new RefusedMetadataFetchError(`Client metadata must be fetched over HTTPS, not ${url.protocol}`);
    }
    if (!isPublicRoutableHost(url.hostname)) {
      throw new RefusedMetadataFetchError(`Client metadata host "${url.hostname}" is not a public host`);
    }

    // redirect: "manual" hands us the 3xx response instead of following it.
    const response = await fetchImpl(input instanceof Request ? input : url, { ...init, redirect: "manual" });

    if (REDIRECT_STATUSES.has(response.status) || response.redirected) {
      await response.body?.cancel(); // free the connection; we never read it
      throw new RefusedMetadataFetchError(`Client metadata fetch was redirected (HTTP ${response.status}); redirects are refused`);
    }
    return response; // 200 and 304 go back to Better Auth, which checks the rest
  };
}

export const fetchClientMetadataResource = createMetadataFetcher();
