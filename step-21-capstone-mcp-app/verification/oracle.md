# Oracle: answers I worked out by hand

Level 4 of `VERIFICATION.md`. I worked these answers out on paper from the client's starting data below, **without looking at the server's code or asking the server**. `npm run verify:oracle` then asks the deployed server the same questions and compares.

The data is company B (the neighbourhood mart, `retailer@example.com`) exactly as it is seeded on a fresh branch (production), before anyone changes anything.

## The client's rules

- **On hand** = opening stock + goods received on purchase orders − sold.
- A product is **low** when on hand is **at or below** its reorder point.
- **Stock value** = on hand × unit cost.
- A purchase order over the company's **approval limit** needs a manager's approval when it is submitted.

## The starting data (company B)

Approval limit: Rs 25,000.

| SKU | Product | Unit cost (Rs) | Reorder point | Opening | Sold | Supplier |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| MLK-1L | Milk 1L | 290 | 48 | 150 | 120 | Fresh Dairy Lahore |
| WTR-15 | Mineral Water 1.5L | 95 | 60 | 288 | 88 | City Cash and Carry |
| BRD-L | Bread Large | 180 | 20 | 60 | 48 | Model Town Bakery |
| EGG-12 | Eggs (dozen) | 420 | 15 | 60 | 20 | City Cash and Carry |
| SGR-1KG | Sugar 1kg | 165 | 40 | 40 | 55 | City Cash and Carry |
| ATA-10 | Wheat Flour 10kg | 1,250 | 10 | 10 | 22 | City Cash and Carry |
| TEA-190 | Black Tea 190g | 640 | 24 | 80 | 30 | City Cash and Carry |
| BSC-FAM | Biscuits Family Pack | 150 | 30 | 90 | 57 | City Cash and Carry |

Purchase orders:

- **PO-1**, City Cash and Carry, **received** on 5 December: 100 × SGR-1KG and 20 × ATA-10.
- **PO-2**, Fresh Dairy Lahore, **draft** (never submitted): 120 × MLK-1L.

## My answers

| # | Question | My answer | How I worked it out |
| --- | --- | --- | --- |
| O1 | How many Sugar 1kg packs are on hand? | 85 packs | 40 opening + 100 received on PO-1 − 55 sold = 85 |
| O2 | Which products are low? | Milk 1L (30), Bread Large (12), Wheat Flour 10kg (8) | Milk 150 − 120 = 30 ≤ 48; Bread 60 − 48 = 12 ≤ 20; Flour 10 + 20 − 22 = 8 ≤ 10. The rest are above: Water 200 > 60, Eggs 40 > 15, Sugar 85 > 40, Tea 50 > 24, Biscuits 33 > 30 |
| O3 | What is the total stock value of the low products? | Rs 20,860 | 30 × 290 = 8,700; 12 × 180 = 2,160; 8 × 1,250 = 10,000; 8,700 + 2,160 + 10,000 = 20,860 |
| O4 | What is the total of PO-2? | Rs 34,800 | 120 × 290 = 34,800 |
| O5 | If PO-2 is submitted as it is, does it need a manager's approval? Why? | Yes, a manager must approve | Rs 34,800 is over the Rs 25,000 limit |

## How the comparison works

`npm run verify:oracle` (`scripts/verify-oracle.ts`) signs in as each test user with a token from `.dev.vars`, calls the read-only tools below on the server, and compares each answer with mine in `oracle.json`. **Match rule:** money equal to the paisa, counts and quantities exactly equal, and the low list the same SKUs. Run it against a **freshly seeded** company (production, before anyone uses it), because the evaluation on staging has already changed staging's stock.

| Case | As | Tool | Checks |
| --- | --- | --- | --- |
| O1 | B | `list_products` (search SGR-1KG) | Sugar on hand is 85 |
| O2, O3 | B | `list_products` (low only) | low SKUs ATA-10, BRD-L, MLK-1L with 8, 12, 30; their value adds up to 20,860 |
| O4, O5 | B | `get_purchase_order` (PO-2) | total 34,800; needs a manager |
| X1 | A | `list_products` (search BRD-L) | company A sees **none** of company B's products (tenant isolation) |
| P1 | B | `list_products` (search SGR-1KG) | **planted wrong on purpose** (says 95): passes only if the comparison catches it |
