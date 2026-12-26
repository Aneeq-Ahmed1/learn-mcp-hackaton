-- 0002_first_normal_form.sql
-- 1NF rule: every cell holds a single value and there are no repeating groups.
-- The flat table breaks this rule in product_name (and the matching combined
-- price), where rows such as 'Wireless Mouse, USB-C Hub' pack two products
-- into one cell. This migration splits those cells into one row per product.
-- Customer and product facts are still repeated; 2NF and 3NF remove them.

CREATE TABLE staging.flat_sales_1nf (
  org_id text NOT NULL,
  order_id text NOT NULL,
  order_date date NOT NULL,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  customer_city text NOT NULL,
  product_name text NOT NULL,
  category_name text NOT NULL,
  product_price numeric(12, 2) NOT NULL CHECK (product_price >= 0),
  quantity integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_id, product_name)
);

WITH product_catalog (product_name, category_name, product_price) AS (
  VALUES
    ('Wireless Mouse', 'Electronics', 24.99::numeric(12, 2)),
    ('Mechanical Keyboard', 'Electronics', 79.00::numeric(12, 2)),
    ('USB-C Hub', 'Electronics', 39.50::numeric(12, 2)),
    ('Ergonomic Chair', 'Furniture', 249.00::numeric(12, 2)),
    ('Standing Desk', 'Furniture', 429.00::numeric(12, 2)),
    ('Monitor Stand', 'Furniture', 54.00::numeric(12, 2)),
    ('Notebook Pack', 'Office Supplies', 12.50::numeric(12, 2)),
    ('Gel Pen Set', 'Office Supplies', 8.75::numeric(12, 2)),
    ('Desk Lamp', 'Office Supplies', 34.00::numeric(12, 2)),
    ('File Organizer', 'Office Supplies', 18.25::numeric(12, 2))
)
INSERT INTO staging.flat_sales_1nf (
  org_id,
  order_id,
  order_date,
  customer_name,
  customer_email,
  customer_city,
  product_name,
  category_name,
  product_price,
  quantity
)
SELECT
  fs.org_id,
  fs.order_id,
  fs.order_date,
  fs.customer_name,
  fs.customer_email,
  fs.customer_city,
  trim(split.product_name),
  catalog.category_name,
  catalog.product_price,
  fs.quantity
FROM staging.flat_sales AS fs
CROSS JOIN LATERAL regexp_split_to_table(fs.product_name, ', *') AS split(product_name)
JOIN product_catalog AS catalog
  ON catalog.product_name = trim(split.product_name);
