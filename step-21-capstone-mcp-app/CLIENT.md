# CLIENT.md: Stockroom Inventory for a real client

The client is played by a classmate: **Ayesha**, as the owner of **Ayesha General Store**, a small grocery shop in **Lahore**. Everything below comes from our conversation, in their words where it says so. Nothing here is invented.

## 1. Discovery notes (30-minute interview, 2026-12-29)

Ask these questions, and write down what they actually say, briefly.

| # | Question | Their answer |
| --- | --- | --- |
| D1 | What do you sell, and roughly how many different products (SKUs)? | Grocery, drinks, snacks and daily-use items, about 200 products. |
| D2 | How do you keep track of stock today (register, Excel, WhatsApp, memory)? | A register and Excel. |
| D3 | Who counts the stock, and how often? | She and her worker count once a week. |
| D4 | How do you know when something is running low? What happens when you run out? | By checking the register. Sometimes things run out suddenly. |
| D5 | How do you order from suppliers (phone, WhatsApp, visit)? How many suppliers? | WhatsApp and phone. 6 suppliers. |
| D6 | Who is allowed to place a big order? Is there an amount above which the owner must say yes? | The worker can place a small order. Above Rs 25,000 her approval is needed. |
| D7 | What goes wrong most often: a late delivery, a wrong count, a forgotten order? | Wrong stock counts, and forgotten orders. |
| D8 | How many people would use the app, and on what (phone, laptop)? Do they use ChatGPT or Claude? | 3 people, on mobile and laptop. They use ChatGPT. |
| D9 | If this worked, what would it save you each week (time or money)? | About 4 hours a week. |
| D10 | What would you pay each month for it, and what would make you stop paying? | Rs 2,000 a month. She would stop paying if the app showed the wrong stock. |

**What I learned (three lines, my own words):**

- Ayesha register aur Excel se stock manage karti hain.
- Unhein stock ki ghalat ginti aur orders bhoolne ka masla hai.
- Unhein low-stock alerts aur order approval wali app chahiye.

## 2. Proposal (one page)

**The problem, in their words:** "Kabhi kabhi cheezein achanak khatam ho jati hain", and "stock ki ginti ghalat hoti hai aur order bhool jate hain" (things run out suddenly, counts are wrong, and orders are forgotten).

**What I will deliver:** Stockroom Inventory, connected to their ChatGPT or Claude:

- Ask for stock and low items in plain words, with a stock table on screen.
- Record sales, deliveries and shelf counts by chatting.
- A reorder form that groups low items by supplier and creates draft purchase orders.
- Purchase orders above their approval limit (Rs 25,000) wait for the owner's approval. Approved orders are sent, and late deliveries are flagged.
- Upload a stock count or a supplier price list as CSV. Bad rows are reported, not guessed.
- A weekly reorder review that follows their own playbook.
- Each company sees only its own data. Owners and staff have different rights: staff can create and submit orders, and only the owner approves the big ones.
- Works in ChatGPT, which they already use, on mobile and laptop, for 3 users.

**To confirm with the client:** she said approval is needed *above* Rs 25,000. The app asks for approval *at or above* the limit, so an order of exactly Rs 25,000 also waits for her. I will tell her and ask if that is fine.

**Out of scope (not in this price):**

- Sales, billing and invoices (point of sale)
- Sending orders to suppliers by email or WhatsApp automatically
- Barcode scanning, and a separate mobile app
- Accounting, tax and payroll
- Moving their old records in by hand. One CSV import of the current count is included

**Timeline:** set up in 2 days after she agrees (create her company, import her current count from Excel as CSV, connect ChatGPT for her 3 users). Training is one 30-minute call.

## 3. Price, and the costs behind it

From the providers' pricing pages, read on 2026-12-29: Cloudflare Workers Paid "Starting at $5/mo" (10 million requests a month included); Workers Free is 100,000 requests a day. Neon Free is $0 (100 CU-hours and 1 GB per project); Neon Launch is pay-as-you-go ($0.106 per CU-hour, $0.35 per GB-month) with no monthly minimum. I assume Rs 280 to the dollar; check the rate on the day.

One Worker and one Neon project serve every client (the pool model in `TENANCY.md`), so the hosting cost is shared. The table shows the cost of serving Ayesha when I have **5 clients** on it, and when she is my **only** client.

| Cost per month | Plan | With 5 clients (her share) | If she is the only client |
| --- | --- | ---: | ---: |
| Cloudflare (Worker, D1, Queues, Workflows, Hyperdrive) | Workers Paid, $5 | Rs 280 | Rs 1,400 |
| Neon Postgres | Free today; Launch when it grows, about $3 to $5 for a small shop (estimate) | Rs 0 to 280 | Rs 0 to 1,400 |
| My support (half an hour a month, at Rs 1,000 an hour; my assumption) | | Rs 500 | Rs 500 |
| **Total cost to serve her** | | **Rs 780 to 1,060** | **Rs 1,900 to 3,300** |

**Price I suggest:** **Rs 2,000 per company per month**, for up to 3 users and 250 products, with one CSV import of her current count and a 30-minute training call included.

**Why this price (three lines):**

- With five clients on the same server it costs about Rs 1,000 to serve her, so Rs 2,000 leaves about half as margin. With only one client it roughly breaks even, so the first few clients are an investment.
- She said it would save 4 hours a week, about 16 hours a month. At even Rs 200 an hour of her time that is Rs 3,200 a month, more than the price.
- It is exactly what she said she can pay (D10). Her condition is that the stock must be right, which the oracle and acceptance tests check.

## 4. Live demo (2026-12-29)

Show them the demo script in `NOTES.md`, on the production connector, signed in as the test company.

**What they said (their words):**

- "Stock check karna aur inventory manage karna ab kaafi aasaan lag raha hai." (Checking stock and managing inventory now feels much easier.)
- "Purchase orders aur low-stock alerts se waqt bachega." (Purchase orders and low-stock alerts will save time.)

**What they asked to change:**

| Request | Do it now / later / no | Why |
| --- | --- | --- |
| "Mujhe reports aur stock updates ka interface thora aur simple chahiye." (Make the reports and stock updates screens a bit simpler.) | Later, in the first month | The screens work and every test passed. Before simplifying, I will watch which columns she and her staff actually use for two weeks, then cut the rest. |

## 5. Acceptance tests, in their words

Write each test as the client said it. Then let them try it themselves in the app and mark the result. The oracle cases in `verification/oracle.md` check the figures behind the tests marked with an O.

| # | The client's test (their words) | Checked by | Result (passed / failed) | Notes |
| --- | --- | --- | --- | --- |
| AT1 | "App mujhe sahi low-stock products dikhaye." (The app shows me the right low-stock products.) | O2, O3 | passed | Production, ChatGPT: Wheat Flour 8, Bread 12, Milk 30, value Rs 20,860 |
| AT2 | "Delivery ke baad stock ki sahi quantity bataye." (After a delivery it tells me the right quantity.) | O1 | passed | Received 24 Milk: 30 → 54, and Milk is no longer low |
| AT3 | "Rs 25,000 se bade order par meri approval le." (For an order over Rs 25,000 it takes my approval.) | O4, O5 | passed | PO-2 (Rs 34,800) went to "pending manager approval"; not sent to the supplier |
| AT4 | "Staff doosri dukaan ka stock na dekh sake." (Staff can't see another shop's stock.) | X1 | passed | Asked for Distributor Test's stock: no data shown; the connection is limited to her own company |
| AT5 | "CSV upload mein ghalat row ki nishandahi kare." (In a CSV upload it points out the wrong row.) | evaluation P20 | passed | The import asked to confirm first; then EGG-12 saved (40), XYZ-999 failed "SKU not found", no product created |

The Result column is filled in after the client tries each test herself in the app.

**Client's sign-off:** Ayesha, 2026-12-29: "Haan, ye system meri dukaan ke liye kaam karega." (Yes, this system will work for my shop.)
