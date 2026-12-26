import { env } from "cloudflare:workers";

// Step 15: delivering events to a client's webhook, safely.
//
// A webhook URL comes from outside (the client that subscribes), and this Worker
// will POST to it. Unchecked, that lets anyone make the server call addresses it
// should never call: its own internal services, a cloud metadata address, a printer
// on someone's network (server-side request forgery). Cloudflare's network already
// refuses some of these, but we check ourselves rather than rely on it:
//   - https only, port 443, no user:password in the URL;
//   - the host is a public DNS name: no IP address written in the URL, no
//     localhost, .local, .internal and the like;
//   - every address the name resolves to is public, checked at subscribe time AND
//     again before each delivery (a name can be changed to point inside later:
//     "DNS rebinding");
//   - redirects are never followed: a 3xx counts as a failed delivery.
// Deliveries are signed the Standard Webhooks way, as the Events extension asks.

/** The outbound fetch. Tests bind WEBHOOK_SINK, a stand-in receiver; deployed, there is none and this is the real fetch. */
function outbound(): (input: string, init?: RequestInit) => Promise<Response> {
  const sink = (env as unknown as { WEBHOOK_SINK?: Fetcher }).WEBHOOK_SINK;
  return sink ? (input, init) => sink.fetch(input, init) : (input, init) => fetch(input, init);
}

/** A webhook answer must come back in this time, or it counts as a failure. */
export const WEBHOOK_TIMEOUT_MS = 5_000;
/** The most a delivery body may be, from the extension. */
export const MAX_BODY_BYTES = 256 * 1024;

// ------------------------------------------------------------ checking a URL

const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".intranet", ".lan", ".home", ".corp", ".private", ".test", ".invalid", ".example", ".arpa"];

/** True for an IPv4 address that isn't on the public internet. */
export function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return true; // not an address we understand: refuse
  const [a, b] = parts as [number, number, number, number];
  return (
    a === 0 || a === 10 || a === 127 || // this network, private, loopback
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
    (a === 169 && b === 254) || // link-local, cloud metadata (169.254.169.254)
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) || // IETF protocol assignments and 192.0.2.0 test range
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    (a === 198 && b === 51) || (a === 203 && b === 0) || // documentation ranges
    a >= 224 // multicast and reserved
  );
}

/** True for an IPv6 address that isn't on the public internet. */
export function isPrivateIPv6(ip: string): boolean {
  const v6 = ip.toLowerCase().replace(/^\[|\]$/g, "");
  if (v6 === "::" || v6 === "::1") return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v6);
  if (mapped) return isPrivateIPv4(mapped[1]!);
  const first = parseInt(v6.split(":")[0] || "0", 16);
  return (
    (first & 0xfe00) === 0xfc00 || // unique local fc00::/7
    (first & 0xffc0) === 0xfe80 || // link-local fe80::/10
    (first & 0xff00) === 0xff00 || // multicast
    v6.startsWith("2001:db8") || // documentation
    v6.startsWith("64:ff9b") // NAT64, which can reach IPv4 private space
  );
}

/** Looks a name up over DNS-over-HTTPS (Workers have no other resolver). Returns every A and AAAA address. */
async function resolve(host: string): Promise<string[]> {
  const addresses: string[] = [];
  for (const type of ["A", "AAAA"]) {
    const response = await outbound()(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`, {
      headers: { accept: "application/dns-json" },
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error("DNS lookup failed");
    const answer = (await response.json()) as { Answer?: { type: number; data: string }[] };
    for (const record of answer.Answer ?? []) if (record.type === 1 || record.type === 28) addresses.push(record.data);
  }
  return addresses;
}

export type UrlCheck = { ok: true; url: URL } | { ok: false; reason: string };

/** Checks a webhook URL as described at the top of this file. Run at subscribe time and before every delivery. */
export async function checkWebhookUrl(raw: string): Promise<UrlCheck> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "The webhook URL isn't a valid URL." };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "The webhook URL must use https." };
  if (url.username || url.password) return { ok: false, reason: "The webhook URL must not contain a user name or password." };
  if (url.port && url.port !== "443") return { ok: false, reason: "The webhook URL must use the standard https port (443)." };
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.startsWith("[")) return { ok: false, reason: "The webhook URL must use a DNS name, not an IP address." };
  if (!host.includes(".") || host === "localhost" || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) {
    return { ok: false, reason: "The webhook URL's host must be a public internet name." };
  }
  let addresses: string[];
  try {
    addresses = await resolve(host);
  } catch {
    return { ok: false, reason: "The webhook URL's host couldn't be looked up just now." };
  }
  if (addresses.length === 0) return { ok: false, reason: "The webhook URL's host has no address." };
  if (addresses.some((a) => (a.includes(":") ? isPrivateIPv6(a) : isPrivateIPv4(a)))) {
    return { ok: false, reason: "The webhook URL's host points to a private or local address." };
  }
  return { ok: true, url };
}

// ------------------------------------------------------------------ signing

/** A signing secret, as the extension defines it: "whsec_" and base64 of 24 to 64 random bytes. The client makes it. */
export function secretBytes(secret: string): Uint8Array | null {
  const match = /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(secret);
  if (!match) return null;
  try {
    const bytes = Uint8Array.from(atob(match[1]!), (c) => c.charCodeAt(0));
    return bytes.length >= 24 && bytes.length <= 64 ? bytes : null;
  } catch {
    return null;
  }
}

function base64(bytes: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}

/** Standard Webhooks: "v1," and base64(HMAC-SHA256(secret, id + "." + timestamp + "." + body)). */
export async function sign(secret: string, id: string, timestamp: number, body: string): Promise<string> {
  const key = secretBytes(secret);
  if (!key) throw new Error("Invalid signing secret");
  const hmac = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", hmac, new TextEncoder().encode(`${id}.${timestamp}.${body}`));
  return `v1,${base64(mac)}`;
}

// ---------------------------------------------------------------- posting

export type PostOutcome =
  | { ok: true; status: number; body: string }
  | { ok: false; retry: boolean; error: "connection_refused" | "timeout" | "tls_error" | "http_4xx" | "http_5xx" | "redirect" | "unsafe_url" | "challenge_failed"; detail: string };

/**
 * One signed POST. The URL is checked again first. A redirect is never followed.
 * `retry` says whether trying again later could help (not for 4xx other than 408,
 * 425 and 429, and never for 410 or 413, as the extension says).
 */
export async function postSigned(url: string, secret: string, subscriptionId: string, messageId: string, payload: unknown): Promise<PostOutcome> {
  const check = await checkWebhookUrl(url);
  if (!check.ok) return { ok: false, retry: false, error: "unsafe_url", detail: check.reason };
  // Serialized once: the signature covers exactly these bytes.
  const body = JSON.stringify(payload);
  if (new TextEncoder().encode(body).length > MAX_BODY_BYTES) return { ok: false, retry: false, error: "http_4xx", detail: "The event is larger than 256 KiB." };
  const timestamp = Math.floor(Date.now() / 1000);
  let response: Response;
  try {
    response = await outbound()(check.url.toString(), {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/json",
        "webhook-id": messageId,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": await sign(secret, messageId, timestamp, body),
        "x-mcp-subscription-id": subscriptionId,
      },
      body,
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
  } catch (error) {
    const name = (error as Error).name;
    return { ok: false, retry: true, error: name === "TimeoutError" || name === "AbortError" ? "timeout" : "connection_refused", detail: name };
  }
  const text = await response.text().catch(() => "");
  if (response.status >= 200 && response.status < 300) return { ok: true, status: response.status, body: text.slice(0, 1_000) };
  if (response.status >= 300 && response.status < 400) return { ok: false, retry: false, error: "redirect", detail: `HTTP ${response.status}; redirects are not followed` };
  if (response.status >= 500) return { ok: false, retry: true, error: "http_5xx", detail: `HTTP ${response.status}` };
  const retryable = [408, 425, 429].includes(response.status);
  return { ok: false, retry: retryable, error: "http_4xx", detail: `HTTP ${response.status}` };
}

/** Constant-time comparison, so the challenge check doesn't leak how much matched. */
function sameText(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}

/**
 * Before any event goes to a new URL, the extension's verification handshake: a
 * signed {"type":"verification","challenge":...} that the receiver must echo back.
 * It proves the URL belongs to someone who holds the secret and wants these events.
 */
export async function verifyEndpoint(url: string, secret: string, subscriptionId: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  const challenge = base64(crypto.getRandomValues(new Uint8Array(24)).buffer);
  const outcome = await postSigned(url, secret, subscriptionId, `msg_verification_${crypto.randomUUID()}`, { type: "verification", challenge });
  if (!outcome.ok) return { ok: false, reason: outcome.error === "unsafe_url" ? outcome.detail : `The webhook didn't answer the verification request (${outcome.detail}).` };
  let echoed: unknown;
  try {
    echoed = (JSON.parse(outcome.body) as { challenge?: unknown }).challenge;
  } catch {
    echoed = undefined;
  }
  if (typeof echoed !== "string" || !sameText(echoed, challenge)) return { ok: false, reason: "The webhook didn't echo the verification challenge." };
  return { ok: true };
}
