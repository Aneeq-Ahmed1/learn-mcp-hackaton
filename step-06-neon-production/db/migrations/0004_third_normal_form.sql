-- 0004_third_normal_form.sql
-- 3NF rule: no non-key column depends on another non-key column. Each fact is
-- stored once, in the table it describes.
--
-- The 2NF tables still break 3NF in two places:
--   * staging.orders_2nf repeats customer_name, customer_email and
--     customer_city, which depend on customer_email, not on order_id;
--   * staging.products_2nf repeats category_name, which depends on the
--     category, not on the product.
--
-- This migration creates the five final 3NF tables. Every table's primary key
-- starts with org_id, and every foreign key includes org_id, so a row can
-- never point at another company's row. unit_price on order_items is kept on
-- purpose: it records the price at the time of sale and must not change when
-- products.current_price later changes.

CREATE TABLE public.customers (
  org_id text NOT NULL,
  customer_id text NOT NULL,
  name text NOT NULL CHECK (length(trim(name)) > 0),
  email text NOT NULL CHECK (email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'),
  city text NOT NULL CHECK (length(trim(city)) > 0),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE public.categories (
  org_id text NOT NULL,
  category_id text NOT NULL,
  name text NOT NULL CHECK (length(trim(name)) > 0),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE public.products (
  org_id text NOT NULL,
  product_id text NOT NULL,
  category_id text NOT NULL,
  name text NOT NULL CHECK (length(trim(name)) > 0),
  current_price numeric(12, 2) NOT NULL CHECK (current_price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id)
    REFERENCES public.categories (org_id, category_id)
);

CREATE TABLE public.orders (
  org_id text NOT NULL,
  order_id text NOT NULL,
  customer_id text NOT NULL,
  order_date date NOT NULL,
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id)
    REFERENCES public.customers (org_id, customer_id)
);

CREATE TABLE public.order_items (
  org_id text NOT NULL,
  order_id text NOT NULL,
  product_id text NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  -- Deliberate copy on purpose: the price at the time of sale. It is not a
  -- foreign key to products.current_price, so a later catalog price change
  -- never rewrites an old invoice.
  unit_price numeric(12, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, product_id),
  FOREIGN KEY (org_id, order_id)
    REFERENCES public.orders (org_id, order_id),
  FOREIGN KEY (org_id, product_id)
    REFERENCES public.products (org_id, product_id)
);

-- Move the 2NF data into the final tables. The sample IDs are deterministic
-- so the seed script can copy the demo company into another company unchanged.
INSERT INTO public.categories (org_id, category_id, name)
SELECT DISTINCT
  org_id,
  CASE category_name
    WHEN 'Electronics' THEN 'CAT-01'
    WHEN 'Furniture' THEN 'CAT-02'
    WHEN 'Office Supplies' THEN 'CAT-03'
  END AS category_id,
  category_name
FROM staging.products_2nf;

INSERT INTO public.customers (org_id, customer_id, name, email, city)
SELECT DISTINCT ON (o.org_id, o.customer_email)
  o.org_id,
  CASE o.customer_email
    WHEN 'ayesha.khan@example.com' THEN 'C-001'
    WHEN 'bilal.ahmed@example.com' THEN 'C-002'
    WHEN 'sana.tariq@example.com' THEN 'C-003'
    WHEN 'omar.farooq@example.com' THEN 'C-004'
    WHEN 'hina.aslam@example.com' THEN 'C-005'
  END AS customer_id,
  o.customer_name,
  o.customer_email,
  -- One canonical city per customer: the city on their most recent order.
  o.customer_city
FROM staging.orders_2nf AS o
ORDER BY o.org_id, o.customer_email, o.order_date DESC, o.order_id DESC;

INSERT INTO public.products (org_id, product_id, category_id, name, current_price)
SELECT
  p.org_id,
  CASE p.product_name
    WHEN 'Wireless Mouse' THEN 'P-001'
    WHEN 'Mechanical Keyboard' THEN 'P-002'
    WHEN 'USB-C Hub' THEN 'P-003'
    WHEN 'Ergonomic Chair' THEN 'P-004'
    WHEN 'Standing Desk' THEN 'P-005'
    WHEN 'Monitor Stand' THEN 'P-006'
    WHEN 'Notebook Pack' THEN 'P-007'
    WHEN 'Gel Pen Set' THEN 'P-008'
    WHEN 'Desk Lamp' THEN 'P-009'
    WHEN 'File Organizer' THEN 'P-010'
  END AS product_id,
  c.category_id,
  p.product_name,
  p.current_price
FROM staging.products_2nf AS p
JOIN public.categories AS c
  ON c.org_id = p.org_id
 AND c.name = p.category_name;

INSERT INTO public.orders (org_id, order_id, customer_id, order_date)
SELECT
  o.org_id,
  o.order_id,
  c.customer_id,
  o.order_date
FROM staging.orders_2nf AS o
JOIN public.customers AS c
  ON c.org_id = o.org_id
 AND c.email = o.customer_email;

INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT
  oi.org_id,
  oi.order_id,
  p.product_id,
  oi.quantity,
  p.current_price
FROM staging.order_items_2nf AS oi
JOIN public.products AS p
  ON p.org_id = oi.org_id
 AND p.name = oi.product_name;

-- The intermediate tables have served their teaching purpose; the flat table
-- stays in staging so compare_designs can still query it.
DROP TABLE staging.order_items_2nf;
DROP TABLE staging.products_2nf;
DROP TABLE staging.orders_2nf;
DROP TABLE staging.flat_sales_1nf;
