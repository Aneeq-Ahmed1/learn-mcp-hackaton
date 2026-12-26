-- 0003_second_normal_form.sql
-- 2NF rule: in a table with a composite key, every other column depends on
-- the whole key, not only part of it.
--
-- In staging.flat_sales_1nf the key is (order_id, product_name):
--   * customer_name, customer_email and customer_city depend only on order_id;
--   * category_name and product_price depend only on product_name;
--   * quantity depends on the whole key.
-- This migration moves those facts into three tables whose non-key columns
-- depend on their whole key. Customer facts still repeat across orders, and
-- category facts still repeat across products, which 3NF removes next.

CREATE TABLE staging.orders_2nf (
  org_id text NOT NULL,
  order_id text NOT NULL,
  order_date date NOT NULL,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  customer_city text NOT NULL,
  PRIMARY KEY (org_id, order_id)
);

INSERT INTO staging.orders_2nf (
  org_id,
  order_id,
  order_date,
  customer_name,
  customer_email,
  customer_city
)
SELECT DISTINCT ON (org_id, order_id)
  org_id,
  order_id,
  order_date,
  customer_name,
  customer_email,
  customer_city
FROM staging.flat_sales_1nf
ORDER BY org_id, order_id, order_date;

CREATE TABLE staging.products_2nf (
  org_id text NOT NULL,
  product_name text NOT NULL,
  category_name text NOT NULL,
  current_price numeric(12, 2) NOT NULL CHECK (current_price >= 0),
  PRIMARY KEY (org_id, product_name)
);

INSERT INTO staging.products_2nf (org_id, product_name, category_name, current_price)
SELECT DISTINCT ON (org_id, product_name)
  org_id,
  product_name,
  category_name,
  product_price
FROM staging.flat_sales_1nf
ORDER BY org_id, product_name, order_date DESC;

CREATE TABLE staging.order_items_2nf (
  org_id text NOT NULL,
  order_id text NOT NULL,
  product_name text NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_id, product_name),
  FOREIGN KEY (org_id, order_id)
    REFERENCES staging.orders_2nf (org_id, order_id),
  FOREIGN KEY (org_id, product_name)
    REFERENCES staging.products_2nf (org_id, product_name)
);

INSERT INTO staging.order_items_2nf (org_id, order_id, product_name, quantity)
SELECT
  org_id,
  order_id,
  product_name,
  SUM(quantity)::integer AS quantity
FROM staging.flat_sales_1nf
GROUP BY org_id, order_id, product_name;
