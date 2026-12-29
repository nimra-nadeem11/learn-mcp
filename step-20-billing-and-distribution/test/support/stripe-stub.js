// A stand-in for Stripe's API, for the step 20 tests only (vitest.config.ts binds it
// as STRIPE_API; deployed, src/billing.ts calls https://api.stripe.com). It answers
// the two calls the server makes, records each request body by path, and never
// takes or returns card details.
//   POST /v1/checkout/sessions        -> { id: cs_test_..., url }
//   POST /v1/billing_portal/sessions  -> { url }
// GET /__received?path=<path> returns the form bodies that path received.

const received = new Map();
let counter = 0;

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/__received") {
      return Response.json(received.get(url.searchParams.get("path")) ?? []);
    }
    if (!/^Bearer (sk|rk)_test_/.test(request.headers.get("authorization") ?? "")) {
      return Response.json({ error: { type: "authentication_error" } }, { status: 401 });
    }
    const body = Object.fromEntries(new URLSearchParams(await request.text()));
    const list = received.get(url.pathname) ?? [];
    list.push(body);
    received.set(url.pathname, list);
    if (url.pathname === "/v1/checkout/sessions") {
      const id = `cs_test_stub${Date.now()}${++counter}`;
      return Response.json({ id, object: "checkout.session", url: `https://checkout.stripe.com/c/pay/${id}` });
    }
    if (url.pathname === "/v1/billing_portal/sessions") {
      return Response.json({ object: "billing_portal.session", url: `https://billing.stripe.com/p/session/test_stub${++counter}` });
    }
    return Response.json({ error: { type: "invalid_request_error" } }, { status: 404 });
  },
};
