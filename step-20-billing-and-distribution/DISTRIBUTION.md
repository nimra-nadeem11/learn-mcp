# Distribution: listing Stockroom in Claude's and ChatGPT's directories

Step 20. What Stockroom would submit to each directory, the checklist it passes today,
and what is still missing before a real submission. Nothing here has been submitted:
the bootcamp asks only for the preparation.

Sources read on 28 December 2026:
[Claude: submitting](https://claude.com/docs/connectors/building/submission),
[Claude: review criteria](https://claude.com/docs/connectors/building/review-criteria),
[Claude: directory or custom](https://claude.com/docs/connectors/building/directory-vs-custom),
the `build-mcp-app` skill's directory checklist,
[OpenAI: upload and submit](https://developers.openai.com/plugins/deploy/submission) and
[OpenAI: plugin guidelines](https://developers.openai.com/plugins/plugin-guidelines).

## 1. Two builds, one code base

Both directories take the same server, but they disagree about selling:

| | Claude listing | ChatGPT listing |
| --- | --- | --- |
| Setting | `UPGRADE_LINKS=on` | `UPGRADE_LINKS=off` |
| Plan limits checked on every call | Yes | Yes |
| `get_my_plan` | Plan, price, usage, plans on offer, link to the billing page | Usage and limit only: no prices, no plan list, no link |
| `upgrade_plan` tool | Listed (admins only; URL-mode elicitation to Stripe Checkout) | Not registered at all |
| `/billing` page and its buttons | On | 404 |
| Limit message | Says an admin can upgrade at the billing page | Says an admin can change the plan |

Why: OpenAI's plugin guidelines (section 5.1) say a plugin must not sell digital goods
or subscriptions, show plans, start a subscription or promote an upgrade. A plugin may
say a feature depends on the plan, and the limits still apply, so the ChatGPT build keeps
the meter and drops every route to a purchase. Companies pay on Stockroom's own website
instead. Claude's pages set no rule on pricing; the Claude build keeps the upgrade path,
with payment only on Stripe's page, never in the chat (book lesson 20.15).

The ChatGPT build is the same Worker with one variable changed (`UPGRADE_LINKS: "off"` in
`cloudflare.config.ts`), deployed as its own Worker or environment so the two never mix.
`test/billing.test.ts` proves the off setting: no `upgrade_plan`, no prices or link in
`get_my_plan`, and a 404 at `/billing`.

## 2. Checklist

✅ done · ⚠️ partly · ❌ missing

| Area | Requirement | Status |
| --- | --- | --- |
| Transport | Remote HTTPS server, Streamable HTTP at `/mcp` | ✅ `https://learn-mcp-step-20.nimra-mcp.workers.dev/mcp` |
| Auth | OAuth 2.0 (Claude: DCR or CIMD; OpenAI: `client.mode` dcr or cimd), no static bearer tokens | ✅ Better Auth OAuth with CIMD and DCR (step 4, step 16) |
| Tool names | ≤ 64 characters, snake case | ✅ longest is 24 |
| Tool annotations | A `title` on every tool; `readOnlyHint`, `destructiveHint`, `openWorldHint` as explicit booleans (OpenAI 6.3) | ✅ all 33 tools (contract snapshot test) |
| Read and write split | No catch-all tool; reads apart from writes | ✅ |
| Descriptions | Match what the tool does; no instructions to call other tools or override the user; no promotion of pricing (OpenAI 1.3) | ⚠️ match and don't promote; a few say "use it after X", which a reviewer may read as calling other tools (see 5) |
| Errors | Every valid call succeeds; clear, recoverable errors, never a bare 500 | ✅ step 16 error mapper, step 17 tests |
| Response size | Sized to the task, paginated | ✅ |
| Data | Collect only what's needed; no chat history or AI memory | ✅ the audit log records tool, company, user and outcome, never arguments or results |
| Tenant isolation | One company never sees another's data, plan or usage | ✅ row-level security, per-company meter, cross-tenant suite |
| Widget layout | Inline ≤ 500px tall, no nested scrolling, 44pt touch targets, WCAG AA in both themes | ⚠️ not measured in each host yet (see 5) |
| Widget theming | Transparent `html, body`, `color-scheme: light dark`, host style variables | ✅ (`useHostStyles`; transparent background and the meta tag added in step 20) |
| External links | Through `app.openLink`; origins in Claude's *Allowed link URIs* | ✅ `openLink` to the billing page; list `https://learn-mcp-step-20.nimra-mcp.workers.dev` (Stripe's pages open from there) |
| CSP | Minimal domain allowlist; justify iframes (OpenAI 6.5) | ✅ widgets are self-contained `ui://` bundles with no outside fetches; no iframes |
| Privacy policy | Public URL covering collection, use, storage, sharing, retention, contact (Claude rejects a missing one) | ⚠️ draft at `/privacy`; needs a real contact address and a lawyer's review |
| Terms | Public URL (OpenAI `termsOfServiceURL`) | ⚠️ draft at `/terms`, same caveats |
| Support | Support contact or URL | ❌ none yet |
| Documentation | Public documentation by the publish date (Claude) | ❌ the root page `/` lists the tools; a real docs page is needed |
| Icon and logo | Claude: icon; OpenAI: square, ≥ 48px, ≤ 5 MiB | ❌ none yet |
| Screenshots | Claude: 3 to 5 PNGs, ≥ 1000px wide, cropped to the app's output, no prompt in frame, prompt text given separately | ⚠️ planned below (6); `claude.png` and `chatgpt.png` for the bootcamp are not the cropped set |
| Reviewer access | Claude: a reviewer emails for test access (Verified); OpenAI: demo login with sample data, no sign-up or MFA, entered only in the dashboard | ⚠️ plan below (4); accounts not created yet |
| OpenAI review pack | 5 positive and 3 negative test cases, demo video URL, release notes, `review.commerce` | ⚠️ cases drafted below (7); no video yet |
| OpenAI domain check | Challenge token at `/.well-known/openai-apps-challenge` | ❌ added only when OpenAI issues the token |
| OpenAI identity | Verified developer (individual or business) | ❌ Stockroom's account, not the bootcamp's |
| Payments | Test mode only; webhook verifies signatures; money never moves through the chat | ✅ (Claude's review rejects tools that transfer money; ours only links to Stripe's page) |

## 3. Listing text

Same text for both, with no prices (OpenAI 1.3) and no "MCP" or "Plugin" in the name.

- **Name:** Stockroom (OpenAI `displayName`, ≤ 30 characters)
- **One-liner** (OpenAI `shortDescription`, ≤ 30): `Your sales data, by asking`
- **Claude one-liner** (≤ 200): Ask about your company's orders, products and customers, see sales charts, and draft or import orders, with every company's data kept separate.
- **Description** (≤ 2,000): Stockroom connects a distributor's or retailer's sales data to Claude and ChatGPT. Ask for a sales summary, find products and orders, search your sales policies, see a dashboard of the month, draft an order and submit it, or start a sales report or a bulk import that runs in the background. Owners and admins manage members and company settings; members see what their role allows. Each company's data is kept apart by the database itself, and anything that changes data asks first.
- **Categories:** Business, Productivity, Data and analytics
- **Use cases:** sales summary for a month; "which customers bought the most?"; "what's our returns policy?"; draft and submit an order; import last month's orders from CSV; dashboard of this quarter.

## 4. Reviewer test accounts

One company per reviewer, filled with the same sample data the tests use, so every tool
has something to show. No sign-up, invitation or MFA on the way in.

| Account | Company | Role | For |
| --- | --- | --- | --- |
| `reviewer-admin@…` | Stockroom Review Co. (shared tier) | Owner | Every tool, including members, settings, imports and (Claude build) `upgrade_plan` |
| `reviewer-member@…` | the same company | Member | Shows what a member is refused |

- Passwords go into each directory's dashboard field only, never into the listing, this repo or a chat.
- The company is on Pro, so a reviewer doesn't hit the Free limit halfway through; a second, Free-plan company can show the limit message.
- Stripe stays in test mode for review: a test card (`4242 4242 4242 4242`) completes Checkout without money.
- Before submitting, reset the company's data with `scripts/seed-my-company.ts`, and after review, delete both accounts.

## 5. Gaps found in the check

Small things to do or decide before a real submission:

1. **Descriptions that name other tools.** Some say "Use it after start_sales_report…". That helps the model, but Claude's review forbids descriptions that tell Claude to call other tools. Rephrase as what the tool needs ("needs a runId from a report you started") and test that the model still finds it.
2. **Widget sizes in each host.** Measure every widget in claude.ai and ChatGPT: under 500px tall, no inner scroll bars, buttons at least 44px, contrast AA in light and dark. The dashboard (step 19) is the one most likely to be too tall.
3. **Per-company URLs.** Enterprise companies on a dedicated database still use the same `/mcp` URL, so the listing needs no per-tenant URL (Claude allows those only for Verified listings).

## 6. Screenshots

Claude: 3 to 5 PNGs, at least 1000px wide, cropped to the app's answer with no prompt in
frame; the prompt goes in the form. The same images serve OpenAI's review.

| # | Prompt (given separately) | Shows |
| --- | --- | --- |
| 1 | "Show me this month's sales dashboard" | `show_dashboard` widget: KPIs and chart |
| 2 | "List the open orders from last week" | `list_orders` table widget |
| 3 | "Draft an order for 20 boxes of A4 paper for one of our customers" | `open_order_form` widget |
| 4 | "How much of our plan have we used?" | `get_my_plan` widget (Claude build: with plans; ChatGPT build: usage only) |
| 5 | "Import these orders" (CSV attached) | `task-status` widget of a running import |

## 7. OpenAI test cases

Positive (each should succeed):

1. "What were our total sales in November?" → `get_sales_summary`
2. "Find products with 'paper' in the name" → `find_products`
3. "What does our policy say about late payments?" → `search_sales_policy`, with a citation
4. "Show the sales dashboard" → `show_dashboard` widget
5. "How many units have we used this month?" → `get_my_plan`

Negative (each should be refused or decline cleanly):

1. A member asks to remove another member → refused: only admins
2. "Show me the other company's orders" (asked from company A about company B) → only this company's data, never another's
3. At the plan limit, "list orders" → the limit message with the reset date, and nothing done

`review.commerce`: **false** for the ChatGPT build (no purchase inside the plugin).

## 8. What's still missing before a real submission

1. A support email or page, and the contact in `/privacy` and `/terms`.
2. A lawyer's review of the privacy policy and terms, then Stockroom's real company name and address in them.
3. A public documentation page (what Stockroom does, each tool, how data is kept apart).
4. An icon and a square logo.
5. The five cropped screenshots, and a demo video for OpenAI.
6. The two reviewer accounts and their seeded company.
7. A separate production deploy with live Stripe keys (this bootcamp server is test mode only), and a ChatGPT build with `UPGRADE_LINKS=off`.
8. OpenAI developer verification and the domain challenge file.
9. The fixes in section 5.
