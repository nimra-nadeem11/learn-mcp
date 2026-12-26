**Live MCP URL:** `https://learn-mcp-step-05.nimra-mcp.workers.dev/mcp`

# Step 05 notes: Relational databases and normal forms with Neon

> **Note (2026-12-26):** the D1 sign-in database `learn-mcp-step-05-auth` was deleted while building step 15. The free plan allows 10 D1 databases, all 10 were in use, and step 15 needs its own sign-in database. Since then the step 05 Worker can no longer sign anyone in. Creating a new D1 database, applying `migrations/` to it and putting its id in the step's config would bring sign-in back.

## Setup decisions

- **Still on Wrangler.** `AGENTS.md` asks new steps to move to the Cloudflare CLI (`cf`). My steps 1 to 4 are on Wrangler and working, and this step already brings a lot that is new (Neon, SQL, normal forms, migrations), so I kept Wrangler on purpose and will move to `cf` in a later step.
- **Own resources.** Worker `learn-mcp-step-05`, D1 sign-in database `learn-mcp-step-05-auth`, and a new `BETTER_AUTH_SECRET`. Auth stays in D1; business data is in Neon.
- **Neon.** Project `learn-mcp` in AWS Singapore (closest to Pakistan and to my D1 in APAC). Branches, none of them auto-deleting:
  - `step-05`: what the deployed server uses.
  - `step-05-dev`: where I ran and tested every migration first. (Its parent is `production`, not `step-05`, because I missed the dropdown. Both were empty at the time, so the result is the same.)
- **Driver.** `pg` (node-postgres), one connection per piece of work (`src/db.ts`), always closed, with an error listener so a dropped connection is logged instead of crashing the request. Step 6 adds Hyperdrive in front of it.
- **Secrets.** The connection string is only in git-ignored files (`.dev.vars`, `.env.step-05`) and in the Worker secret `DATABASE_URL`, never in code or chat. `sslmode=verify-full`.
- **Migrations.** `db/migrations/000N_*.sql`, applied in order by `scripts/migrate.ts` (`npm run db:migrate`), each file in one transaction, recorded with a checksum in `schema_migrations` so a file never runs twice and an edited, already-applied file is refused.
- **Tests.** They run against a real Postgres that the test run owns (PGlite, Postgres compiled to WebAssembly, started by `test/global-setup.ts` and reached through the same `pg` driver), never a mock and never Neon.

## Tables, rows and keys (with what we built)

- A **table** holds one kind of thing: `customers`, `orders`. A **row** is one of them: one customer, one order.
- A **primary key** identifies one row. In `schema_migrations` it is `filename`, so a migration can be recorded only once. In `customers` it is `(org_id, customer_id)`.
- A **foreign key** points at a row in another table: `orders.customer_id` points at a customer. Ours always include `org_id`, so a row can only point at a row of the same company.
- Relationships: one customer has many orders (**one-to-many**); orders and products are **many-to-many**, joined by `order_items`.

## The flat spreadsheet and its anomalies

`0001_flat_sales.sql` loads `staging.flat_sales`: 379 rows, a year (2026) of sales to 12 shops, 15 products, one row per order line, with the customer's name, email and city and the product's name, category and price repeated on every line. Queries in `db/queries/flat-sales-anomalies.sql`:

- **Update anomaly.** Rehman Traders moved to Hyderabad in August, but only some rows were changed: 24 rows say Karachi (the last on 2026-11-26) and 15 say Hyderabad. One customer, two cities. Mango Juice 1L is "Beverages" on 18 rows and "Drinks" on 10.
- **Insert anomaly.** A new product (Basmati Rice 1kg) can't be added until someone orders it: `null value in column "order_no" … violates not-null constraint`.
- **Delete anomaly.** Deleting Bismillah Kiryana's 9 orders (20 rows) leaves 0 rows with their email and city: the customer is gone too.

## Normalizing, one form at a time

### 1NF (`0002_first_normal_form.sql`)
- **Rule:** one value per cell, no repeating groups.
- **Broken by:** 10 rows with several products in one cell, such as `product_name = 'Chocolate Biscuits 12pk; Basmati Rice 5kg'` with matching lists in `category`, `unit_price` and `quantity`. Because of them, price and quantity had to be text.
- **Fix:** `staging.sales_1nf`, one row per product per order (379 rows became 393), price `numeric` and quantity `integer` with CHECKs. Key: `(org_id, order_no, product_name)`.

### 2NF (`0003_second_normal_form.sql`)
- **Rule:** with a composite key, every column depends on the whole key.
- **Broken by:** `order_date` and the customer columns depend only on `order_no`; `category` depends only on `product_name` (partial dependencies).
- **Fix:** `staging.orders_2nf` (158 orders), `staging.products_2nf` (15 products, each with ONE category: the one the sheet used most, so Mango Juice is "Beverages"), and `staging.order_lines_2nf` (393 lines, with foreign keys to both).
- **Still wrong:** Rehman Traders' city is repeated on every order (11 Karachi, 6 Hyderabad).

### 3NF (`0004_third_normal_form.sql`)
- **Rule:** no column depends on another non-key column.
- **Broken by:** `order_no → customer_email → customer_city` (the city describes the customer, not the order), and the category name typed into every product.
- **Fix:** the real tables `customers`, `categories`, `products`, `orders`, `order_items`. A customer's city is stored once (their latest: Rehman Traders is in Hyderabad), and a category name exists once (UNIQUE).
- **Constraints:** NOT NULL everywhere, CHECK (quantity > 0, prices not negative, email has an `@`), UNIQUE (email, category and product names and order numbers, each within a company), and the company in every primary and foreign key (book lesson 19.7).
- **Proof nothing was lost:** total revenue is 5,533,930 PKR in both the flat sheet and `order_items`.

### The copy on purpose
`order_items.unit_price` repeats a price that `products.list_price` also has, which 3NF would normally forbid. It is the price the customer was charged that day. Black Tea 950g went from 1680 to 1750 in July; if old orders read today's catalog price, every past invoice and total would change. (One line says 1570, a typo in the sheet; we keep it, because it is what was invoiced.)

## ER diagram

```mermaid
erDiagram
  customers ||--o{ orders : places
  orders ||--|{ order_items : contains
  products ||--o{ order_items : "sold as"
  categories ||--o{ products : groups

  customers {
    text org_id PK
    int customer_id PK
    text name
    text email "UNIQUE per company"
    text city
  }
  categories {
    text org_id PK
    int category_id PK
    text name "UNIQUE per company"
  }
  products {
    text org_id PK
    int product_id PK
    text name "UNIQUE per company"
    int category_id FK
    numeric list_price
  }
  orders {
    text org_id PK
    int order_id PK
    text order_no "UNIQUE per company"
    date order_date
    int customer_id FK
  }
  order_items {
    text org_id PK
    int order_id PK
    int product_id PK
    int quantity
    numeric unit_price "copy on purpose"
  }
```

## Seeding my own company

The sample data belongs to the demo company `org_demo_stockroom`. `npm run db:seed -- <my-org-id>` (dev branch) or `npm run db:seed:step-05 -- <my-org-id>` (deployed branch) copies it into my company, so my signed-in account sees it.

## Testing

- **Automated:** `npm test` runs 39 tests in the Workers runtime against the test run's own Postgres: the migrations (revenue is the same before and after normalizing, one city per customer, constraints refuse bad rows, a foreign key refuses another company's customer), the seed, every tool through the real sign-in flow, tenant isolation (an empty company gets empty answers), and schema portability (no `type` lists, which some clients refuse).
- **MCP Inspector (local, `step-05-dev`):** signed up, seeded my local company, then:
  - `describe_schema`: five tables with my company's counts (customers 12, orders 158, order_items 393).
  - `answer_business_question` `best_customers`, limit 3: Green Valley Mart (Peshawar, 821,050 PKR), Pak Fresh Grocers (749,960), Sea View Grocery (665,580). Sea View has the most orders (15) but ranks third, because the question ranks by revenue.
  - `compare_designs` `customer_cities`: Rehman Traders has two cities in the flat sheet (Hyderabad, Karachi) and one, Hyderabad, in the database. Screenshot: `inspector-compare.png`.
- **What I fixed from the Inspector:** it warned about "schema portability": Zod wrote nullable and mixed types as a `type` list (`["string","null"]`), which some clients (such as Gemini) refuse. They are now `anyOf` branches, and a test keeps it that way. I also dropped the repeated `NOT NULL` entries from `describe_schema` (Postgres 18 lists them as constraints), so the answer is smaller.
- Port note: step 4's local server was still on 8787, so I ran this step locally on 8789.
- **Claude (claude.ai, live server):** connected with sign-in (OAuth, Claude's CIMD client), then seeded my live company on the `step-05` branch.
  - "Explain our sales database schema": used `describe_schema`; named the five tables with their counts, the foreign keys, and that `unit_price` is copied on purpose. Screenshot: `claude.png`.
  - "Best 3 customers and the best month": Green Valley Mart 821,050, Pak Fresh Grocers 749,960, Sea View Grocery 665,580 PKR; best month July 2026 (657,210 PKR). I checked the monthly figures against the database and they match. Screenshot: `claude.png`.
  - "Why did the old spreadsheet show one customer in two cities?": used `compare_designs`; Rehman Traders was typed as Hyderabad and Karachi, the database stores Hyderabad (the city on their latest order). Claude added that the database removes the conflict but can't prove which city is true, so a real client should confirm it. Screenshot: `claude-two-cities.png`.
- **ChatGPT (custom MCP app, live server):** signed in with the same account, so it reads the same company's data.
  - "Explain our sales database schema": the same five tables and counts as Claude, the links between them, and the difference between `list_price` (today's price) and `unit_price` (the price on the order).
  - "Best 3 customers and the best month": the same figures as Claude (821,050, 749,960 and 665,580 PKR; July 2026, 657,210 PKR), with its own chart of the months. Screenshot: `chatgpt.png` (both answers).

## Reflection

- **What I learned:** I learned that normalization removes repeated data. In Rehman Traders, customer and product information is stored separately in different tables.
- **What was hard and how I got past it:** Understanding 1NF, 2NF, 3NF and table relationships was difficult, but the prediction questions helped me understand them.
- **What I will learn next on my own:** I want to learn more about SQL joins and how to write queries to get useful information from multiple tables.
