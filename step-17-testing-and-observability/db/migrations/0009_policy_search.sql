-- 0009_policy_search.sql: search by meaning with pgvector (book lessons 19.13 to 19.16).
--
-- A company's policies (discounts, returns, credit terms) are split into PASSAGES,
-- one per numbered rule, each kept with its document and line so an answer can
-- cite exactly where it came from. Each passage also has an EMBEDDING: 1,024
-- numbers from the bge-m3 model on Workers AI, close together for texts that mean
-- the same thing. pgvector stores them and finds the nearest by cosine distance.
--
-- Passages are business data like any other row: the company is in every key, and
-- row-level security is forced, exactly as in 0006. A search can only ever compare
-- a question with the signed-in company's own passages.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE policy_documents (
  org_id       text        NOT NULL,
  -- A short name the model and people can cite, such as "discounts".
  document_id  text        NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{1,59}$'),
  title        text        NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  -- Goes up by one each time an admin replaces the document.
  version      integer     NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  updated_by   text        NOT NULL,  -- the user ID, or "embed-script"
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE policy_passages (
  org_id       text         NOT NULL,
  document_id  text         NOT NULL,
  -- The line of the document the rule is on: the citation.
  line         integer      NOT NULL CHECK (line > 0),
  content      text         NOT NULL CHECK (length(content) BETWEEN 1 AND 2000),
  -- vector(1024) must match the model: bge-m3 returns 1,024 numbers, and a
  -- vector of any other length is refused on insert.
  embedding    vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  -- The company is in the foreign key too, so a passage can't belong to another
  -- company's document. Replacing a document deletes its old passages with it.
  FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- Products can be found by what they are for ("keeping vaccines cold"), not only
-- by name. The description is the text that gets embedded.
ALTER TABLE products ADD COLUMN description text CHECK (length(description) <= 500);
ALTER TABLE products ADD COLUMN description_embedding vector(1024);

-- One plain sentence for each sample product. This is reference text, the same for
-- every company, so it has no org_id, and the connector can't read it at all.
-- Row-level security is forced on products, so a migration (with no company set)
-- can't update a company's products: `npm run embed` copies these sentences into
-- each company's own products, with that company set, and embeds them.
CREATE TABLE product_description_defaults (
  product_name text PRIMARY KEY,
  description  text NOT NULL
);

INSERT INTO product_description_defaults (product_name, description) VALUES
  ('Black Tea 950g',          'Strong loose black tea leaves in a large family pack, brewed with milk for everyday chai.'),
  ('Green Tea 30 bags',       'Light green tea in 30 individual bags, a caffeine-light drink often taken after meals.'),
  ('Mango Juice 1L',          'Sweet mango fruit drink in a one-litre carton, served chilled, popular with children in summer.'),
  ('Dishwash Bar 3pk',        'Three solid bars of lemon soap for washing dishes, pots and pans by hand.'),
  ('Laundry Powder 1kg',      'Washing powder for clothes, for hand washing and machines, that removes stains and leaves a fresh smell.'),
  ('Banaspati Ghee 1kg',      'Vegetable ghee, a solid cooking fat for frying, parathas and traditional sweets.'),
  ('Canola Oil 5L',           'Large five-litre can of light canola cooking oil for frying and everyday cooking, suited to restaurants.'),
  ('Sunflower Oil 1L',        'One-litre bottle of light sunflower cooking oil, low in saturated fat, for home cooking.'),
  ('UHT Milk 1L',             'Long-life milk in a sealed carton that keeps for months without a fridge until it is opened.'),
  ('Basmati Rice 5kg',        'Long-grain aromatic basmati rice for biryani and pulao, in a five-kilogram bag.'),
  ('Chakki Atta 10kg',        'Stone-ground whole wheat flour for making roti, chapati and naan, in a ten-kilogram bag.'),
  ('Sella Rice 10kg',         'Parboiled sella rice whose grains stay separate after cooking, in a ten-kilogram bag for large kitchens.'),
  ('Chocolate Biscuits 12pk', 'Twelve packs of chocolate cream biscuits, a sweet snack for tea time and lunch boxes.'),
  ('Salted Crisps 70g',       'Small 70-gram bag of salted potato chips, a crunchy snack to eat on the go.'),
  ('Red Chilli Powder 200g',  'Ground hot red chilli spice in a 200-gram pack, for curries and marinades.');

DO $$
DECLARE
  t regclass;
BEGIN
  FOREACH t IN ARRAY ARRAY['policy_documents', 'policy_passages']::regclass[]
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s
         USING      (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
  END LOOP;
END
$$;

-- search_sales_policy reads; add_policy_document replaces a document, which deletes
-- its old passages and writes new ones. Row-level security limits all of it to the
-- company set for the transaction. No TRUNCATE, which policies can't stop.
GRANT SELECT, INSERT, UPDATE, DELETE ON policy_documents, policy_passages TO stockroom_app;
REVOKE TRUNCATE ON policy_documents, policy_passages FROM CURRENT_USER;

-- No vector index yet: at a few dozen passages per company an exact scan is fast,
-- and an approximate index could miss a rule. Step 8 instruction 8 measures it.
