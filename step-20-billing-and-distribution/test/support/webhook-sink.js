// A stand-in for the internet, for the step 15 tests only (vitest.config.ts binds it
// as WEBHOOK_SINK; deployed, src/webhook.ts uses the real fetch). It plays two parts:
//   - DNS over HTTPS: names resolve to a public address, except private.<anything>,
//     which resolves to 10.0.0.5, so the private-address check can be tested.
//   - Webhook receivers: it records every POST by URL path, echoes verification
//     challenges, and answers by the path's first part:
//       /ok/...        200            /fail-500/...  500, every time
//       /redirect/...  302            /gone/...      410
//       /no-echo/...   200 without echoing the challenge
// GET https://<host>/__received?path=<path> returns what that path received.

const received = new Map();

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.hostname === "cloudflare-dns.com") {
      const name = url.searchParams.get("name") ?? "";
      const type = url.searchParams.get("type");
      const answer = type === "A" ? [{ type: 1, data: name.startsWith("private.") ? "10.0.0.5" : "93.184.216.34" }] : [];
      return Response.json({ Status: 0, Answer: answer });
    }
    if (request.method === "GET" && url.pathname === "/__received") {
      return Response.json(received.get(url.searchParams.get("path")) ?? []);
    }
    const body = await request.text();
    const list = received.get(url.pathname) ?? [];
    list.push({ headers: Object.fromEntries(request.headers), body });
    received.set(url.pathname, list);
    const kind = url.pathname.split("/")[1];
    if (kind === "fail-500") return new Response("down", { status: 500 });
    if (kind === "redirect") return new Response(null, { status: 302, headers: { location: "https://elsewhere.stockroom-test.com/" } });
    if (kind === "gone") return new Response("gone", { status: 410 });
    let parsed = {};
    try {
      parsed = JSON.parse(body);
    } catch {}
    if (parsed.type === "verification" && kind !== "no-echo") return Response.json({ challenge: parsed.challenge });
    return Response.json({ ok: true });
  },
};
