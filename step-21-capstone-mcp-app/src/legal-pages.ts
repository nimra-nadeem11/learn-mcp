// The privacy policy and terms pages of Stockroom Inventory. Both directories ask
// for their URLs: Claude's rejects a listing with a missing or incomplete privacy
// policy, and OpenAI's manifest needs privacyPolicyURL and termsOfServiceURL.
//
// These are DRAFTS for a bootcamp server: Stockroom's real ones need a lawyer's review
// before a real listing. They say only what this server really does, so a reviewer can
// check each line against the code.

import { page } from "./pages";

export function privacyPage(): Response {
  return page(
    "Privacy policy",
    `<h1>Stockroom Inventory privacy policy (draft)</h1>
<p class="muted">Last updated 28 December 2026. This server is a training build of Stockroom Inventory. It takes no payments.</p>
<h2>What we collect</h2>
<ul>
<li><b>Your account:</b> name, email, a password hash, the companies you belong to and your role in each.</li>
<li><b>Your company's business data:</b> the products, suppliers, stock movements, purchase orders, settings and reorder playbook your company puts into Stockroom Inventory, through the AI app or a CSV import.</li>
<li><b>An audit log:</b> for each tool call, which tool, when, for which company and user, and whether it worked. Not the full text of your questions.</li>
</ul>
<h2>How we use it</h2>
<p>Only to answer the requests you make in your AI app, to run the purchase order approvals your company starts (reminders and status changes), and to keep the service secure. We don't sell it, use it for advertising, or train AI models on it. We don't read your chat history or your AI app's memory.</p>
<h2>Who else handles it</h2>
<ul>
<li><b>Cloudflare</b> runs the server, sign-in data, logs, the background CSV imports and the purchase order approval jobs.</li>
<li><b>Neon</b> stores your company's business data, in Singapore.</li>
<li>The AI app you connect (for example Claude or ChatGPT) receives the answers to the requests you make there, under its own privacy policy.</li>
</ul>
<h2>Who can see it</h2>
<p>Each company's data is kept apart: the database itself refuses to show one company's rows to another. Inside a company, what you can see and change depends on your role.</p>
<h2>How long we keep it</h2>
<p>Account and business data: while your company uses Stockroom. Logs: a few days. When a company closes, its data, settings and sign-in records are deleted.</p>
<h2>Your choices</h2>
<p>You can disconnect the app at any time in your AI app's settings. To see, correct or delete your data, or for any privacy question, contact Stockroom support (contact address to be added before listing).</p>`,
    "",
  );
}

export function termsPage(): Response {
  return page(
    "Terms of service",
    `<h1>Stockroom Inventory terms of service (draft)</h1>
<p class="muted">Last updated 28 December 2026. Draft for a training build. It takes no payments.</p>
<h2>The service</h2>
<p>Stockroom Inventory connects your company's stock, suppliers and purchase orders to AI apps such as Claude and ChatGPT. Answers come from your company's data, but an AI app can still make mistakes: check quantities and totals before you approve an order. Stockroom sends no email to suppliers: you pass a sent order on yourself.</p>
<h2>Accounts and companies</h2>
<p>You must give accurate details and keep your sign-in safe. A company's owners and admins (managers) decide who joins it and what each member may do, and are responsible for the orders they approve.</p>
<h2>Limits</h2>
<p>Each person may make up to 120 calls and 30 changes a minute. Calls over the limit are refused, and can be made again a minute later.</p>
<h2>Acceptable use</h2>
<p>Don't try to reach another company's data, get around the limits, overload the service, or upload anything you have no right to use.</p>
<h2>Your data</h2>
<p>Your company owns its data. We handle it as the privacy policy says.</p>
<h2>Changes and ending</h2>
<p>We may change these terms and will say so here. You can stop using Stockroom at any time; we may suspend an account that breaks these terms.</p>
<h2>Contact</h2>
<p>Stockroom support (contact address to be added before listing).</p>`,
    "",
  );
}
