// The small pages a person sees while connecting Claude or ChatGPT:
//   /login           sign in, or create an account (email and password)
//   /select-company  pick a company, only for people in more than one
//   /consent         allow (or deny) the AI app access to their inventory data
// and one they open themselves:
//   /invitations     accept an invitation to join a company
//
// Better Auth sends the browser here with a SIGNED query string (`sig`). Each
// page sends that signed query back as `oauth_query`, so Better Auth can carry
// on with the same OAuth request and knows nobody changed it on the way.
//
// Names (of apps and companies) are shown with textContent, never innerHTML,
// so a name can't inject HTML. Each page runs only its own script (CSP nonce)
// and can't be framed by another site (clickjacking on the Allow button).

const STYLE = `
  body { font-family: system-ui, sans-serif; max-width: 26rem; margin: 3rem auto; padding: 0 1rem; color: #1f2328; }
  h1 { font-size: 1.4rem; } label { display: block; margin: .8rem 0 .2rem; }
  input { width: 100%; padding: .5rem; box-sizing: border-box; font-size: 1rem; }
  button { margin-top: 1rem; padding: .6rem 1rem; font-size: 1rem; cursor: pointer; }
  .muted { color: #59636e; font-size: .9rem; } .error { color: #b42318; min-height: 1.2rem; }
  ul { padding: 0; list-style: none; } li button { width: 100%; text-align: left; }
`;

// Rebuilds the signed query exactly as Better Auth's own client does: only
// `sig`, the `ba_param` list and the parameters that list names.
const SHARED_SCRIPT = `
  function oauthQuery() {
    const params = new URLSearchParams(location.search);
    if (!params.has("sig")) return undefined;
    const names = new Set(params.getAll("ba_param"));
    if (names.size === 0) return undefined;
    const signed = new URLSearchParams();
    for (const [key, value] of params) {
      if (key === "sig" || key === "ba_param" || names.has(key)) signed.append(key, value);
    }
    return signed.toString();
  }
  async function post(path, body, withQuery = true) {
    const response = await fetch("/api/auth" + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(withQuery ? { ...body, oauth_query: oauthQuery() } : body),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || data.error_description || "Something went wrong (" + response.status + ")");
    return data;
  }
  function go(data, fallback) {
    if (data && data.url) location.href = data.url; else fallback();
  }
  function showError(error) { document.getElementById("error").textContent = error.message; }
`;

export function page(title: string, body: string, script: string): Response {
  const nonce = crypto.randomUUID().replaceAll("-", "");
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Stockroom</title><style>${STYLE}</style></head>
<body>${body}<p id="error" class="error" role="alert"></p>
<script nonce="${nonce}">${SHARED_SCRIPT}${script}</script></body></html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
    },
  });
}

export function loginPage(): Response {
  return page(
    "Sign in",
    `<h1>Sign in to Stockroom</h1>
<p class="muted">Sign in to connect your Stockroom Inventory to your AI app. New here? Fill in your name too and choose “Create account”.</p>
<form id="form">
  <label for="name">Name (only to create an account)</label><input id="name" autocomplete="name" maxlength="100">
  <label for="email">Email</label><input id="email" type="email" required autocomplete="email">
  <label for="password">Password (10 characters or more)</label><input id="password" type="password" required minlength="10" autocomplete="current-password">
  <button type="submit" id="signin">Sign in</button>
  <button type="button" id="signup">Create account</button>
</form>`,
    `
  const field = (id) => document.getElementById(id).value.trim();
  // No AI app is waiting, so the person came to look at their invitations.
  const done = () => { location.href = "/invitations"; };
  document.getElementById("form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try { go(await post("/sign-in/email", { email: field("email"), password: document.getElementById("password").value }), done); }
    catch (error) { showError(error); }
  });
  document.getElementById("signup").addEventListener("click", async () => {
    if (!field("name")) return showError(new Error("Enter your name to create an account."));
    try { go(await post("/sign-up/email", { name: field("name"), email: field("email"), password: document.getElementById("password").value }), done); }
    catch (error) { showError(error); }
  });`,
  );
}

export function consentPage(): Response {
  return page(
    "Allow access",
    `<h1>Allow access?</h1>
<p><strong id="client">An app</strong> wants to use your Stockroom Inventory for you.</p>
<p class="muted">It will be able to read your company’s stock, suppliers and purchase orders, record stock movements, and create, submit and receive purchase orders. If you are a manager, it can also approve, reject or cancel orders (you confirm each one), import CSVs, change your company’s settings and playbook, and invite or remove members. It can’t delete anything. Requested access: <span id="scopes"></span></p>
<button type="button" id="allow">Allow</button> <button type="button" id="deny">Deny</button>`,
    `
  const params = new URLSearchParams(location.search);
  document.getElementById("scopes").textContent = params.get("scope") || "basic";
  fetch("/api/auth/oauth2/public-client?client_id=" + encodeURIComponent(params.get("client_id") || ""))
    .then((r) => r.ok ? r.json() : null)
    .then((client) => { if (client && client.client_name) document.getElementById("client").textContent = client.client_name; })
    .catch(() => {});
  async function answer(accept) {
    try { go(await post("/oauth2/consent", { accept }), () => {}); } catch (error) { showError(error); }
  }
  document.getElementById("allow").addEventListener("click", () => answer(true));
  document.getElementById("deny").addEventListener("click", () => answer(false));`,
  );
}

export function selectCompanyPage(): Response {
  return page(
    "Choose a company",
    `<h1>Which company?</h1>
<p class="muted">You belong to more than one company. Choose the one whose inventory this connection should use. To switch later, disconnect and connect again.</p>
<ul id="companies"></ul>`,
    `
  fetch("/api/auth/organization/list")
    .then((r) => r.ok ? r.json() : Promise.reject(new Error("Could not load your companies. Sign in again.")))
    .then((companies) => {
      const list = document.getElementById("companies");
      for (const company of companies) {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = company.name;
        button.addEventListener("click", async () => {
          try {
            await post("/organization/set-active", { organizationId: company.id }, false);
            go(await post("/oauth2/continue", { postLogin: true }), () => {});
          } catch (error) { showError(error); }
        });
        const item = document.createElement("li");
        item.appendChild(button);
        list.appendChild(item);
      }
    })
    .catch(showError);`,
  );
}

export function invitationsPage(): Response {
  return page(
    "Your invitations",
    `<h1>Your invitations</h1>
<p id="status" class="muted">Loading…</p>
<ul id="invitations"></ul>`,
    `
  const status = (text) => { document.getElementById("status").textContent = text; };
  async function accept(invitation) {
    try {
      await post("/organization/accept-invitation", { invitationId: invitation.id }, false);
      document.getElementById("invitations").textContent = "";
      status("You joined " + invitation.organizationName + ". To work in it, connect Stockroom in your AI app (disconnect it first if it is already connected) and pick that company.");
    } catch (error) { showError(error); }
  }
  async function load() {
    const session = await fetch("/api/auth/get-session").then((r) => r.ok ? r.json() : null);
    if (!session) { location.href = "/login"; return; }
    if (!session.user.emailVerified) {
      status("You are signed in as " + session.user.email + ". This address isn't verified yet, so invitations can't be shown. Ask Stockroom support to verify it, then reload this page.");
      return;
    }
    const response = await fetch("/api/auth/organization/list-user-invitations");
    if (!response.ok) throw new Error("Could not load your invitations. Reload the page.");
    const open = (await response.json()).filter((i) => i.status === "pending" && new Date(i.expiresAt) > new Date());
    status(open.length === 0 ? "No open invitations for " + session.user.email + "." : "Companies that invited " + session.user.email + ":");
    for (const invitation of open) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = "Join " + invitation.organizationName + " as " + invitation.role;
      button.addEventListener("click", () => accept(invitation));
      const item = document.createElement("li");
      item.appendChild(button);
      document.getElementById("invitations").appendChild(item);
    }
  }
  load().catch(showError);`,
  );
}
