-- 0001_flat_sales.sql
-- The starting point: one year of sales from a messy spreadsheet, loaded into
-- one flat table. Every order line repeats the customer's details and the
-- product's name, category and price, and a few rows hold two products in one
-- cell. That makes the update, insert and delete anomalies easy to see before
-- the next migrations normalize the design.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
  org_id text NOT NULL,
  order_id text NOT NULL,
  order_date date NOT NULL,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  customer_city text NOT NULL,
  product_name text NOT NULL,
  category_name text NOT NULL,
  product_price numeric(12, 2) NOT NULL CHECK (product_price >= 0),
  quantity integer NOT NULL CHECK (quantity > 0)
);

-- The sample data belongs to a demo company (`demo-company`). The seed script
-- copies it into a learner's own company so their signed-in account sees it.
INSERT INTO staging.flat_sales (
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
) VALUES
  -- January 2025
  ('demo-company', 'ORD-2025-001', '2025-01-08', 'Ayesha Khan', 'ayesha.khan@example.com', 'Karachi', 'Wireless Mouse', 'Electronics', 24.99, 3),
  ('demo-company', 'ORD-2025-002', '2025-01-15', 'Bilal Ahmed', 'bilal.ahmed@example.com', 'Islamabad', 'Ergonomic Chair', 'Furniture', 249.00, 1),
  ('demo-company', 'ORD-2025-003', '2025-01-22', 'Sana Tariq', 'sana.tariq@example.com', 'Faisalabad', 'Notebook Pack', 'Office Supplies', 12.50, 10),
  -- February 2025 (two multi-product cells)
  ('demo-company', 'ORD-2025-004', '2025-02-04', 'Ayesha Khan', 'ayesha.khan@example.com', 'Karachi', 'Wireless Mouse, USB-C Hub', 'Electronics', 64.49, 1),
  ('demo-company', 'ORD-2025-005', '2025-02-12', 'Omar Farooq', 'omar.farooq@example.com', 'Multan', 'Standing Desk', 'Furniture', 429.00, 1),
  ('demo-company', 'ORD-2025-006', '2025-02-20', 'Bilal Ahmed', 'bilal.ahmed@example.com', 'Islamabad', 'Notebook Pack, Gel Pen Set', 'Office Supplies', 21.25, 2),
  -- March 2025
  ('demo-company', 'ORD-2025-007', '2025-03-03', 'Hina Aslam', 'hina.aslam@example.com', 'Peshawar', 'Desk Lamp', 'Office Supplies', 34.00, 2),
  ('demo-company', 'ORD-2025-008', '2025-03-11', 'Ayesha Khan', 'ayesha.khan@example.com', 'Karachi', 'Mechanical Keyboard', 'Electronics', 79.00, 1),
  ('demo-company', 'ORD-2025-009', '2025-03-19', 'Sana Tariq', 'sana.tariq@example.com', 'Faisalabad', 'Ergonomic Chair', 'Furniture', 249.00, 1),
  ('demo-company', 'ORD-2025-010', '2025-03-27', 'Omar Farooq', 'omar.farooq@example.com', 'Multan', 'File Organizer', 'Office Supplies', 18.25, 4),
  -- April 2025 (one multi-product cell)
  ('demo-company', 'ORD-2025-011', '2025-04-02', 'Bilal Ahmed', 'bilal.ahmed@example.com', 'Islamabad', 'Monitor Stand', 'Furniture', 54.00, 2),
  ('demo-company', 'ORD-2025-012', '2025-04-09', 'Ayesha Khan', 'ayesha.khan@example.com', 'Karachi', 'USB-C Hub', 'Electronics', 39.50, 2),
  ('demo-company', 'ORD-2025-013', '2025-04-17', 'Hina Aslam', 'hina.aslam@example.com', 'Peshawar', 'Notebook Pack', 'Office Supplies', 12.50, 6),
  ('demo-company', 'ORD-2025-014', '2025-04-24', 'Sana Tariq', 'sana.tariq@example.com', 'Faisalabad', 'Desk Lamp, File Organizer', 'Office Supplies', 52.25, 1),
  -- May 2025
  ('demo-company', 'ORD-2025-015', '2025-05-01', 'Omar Farooq', 'omar.farooq@example.com', 'Multan', 'Standing Desk', 'Furniture', 429.00, 1),
  ('demo-company', 'ORD-2025-016', '2025-05-08', 'Bilal Ahmed', 'bilal.ahmed@example.com', 'Islamabad', 'Mechanical Keyboard', 'Electronics', 79.00, 2),
  ('demo-company', 'ORD-2025-017', '2025-05-16', 'Ayesha Khan', 'ayesha.khan@example.com', 'Karachi', 'Ergonomic Chair', 'Furniture', 249.00, 1),
  ('demo-company', 'ORD-2025-018', '2025-05-23', 'Hina Aslam', 'hina.aslam@example.com', 'Peshawar', 'Gel Pen Set', 'Office Supplies', 8.75, 5),
  ('demo-company', 'ORD-2025-019', '2025-05-29', 'Sana Tariq', 'sana.tariq@example.com', 'Faisalabad', 'Wireless Mouse', 'Electronics', 24.99, 4),
  -- June 2025 (one multi-product cell)
  ('demo-company', 'ORD-2025-020', '2025-06-05', 'Ayesha Khan', 'ayesha.khan@example.com', 'Karachi', 'Mechanical Keyboard, Wireless Mouse', 'Electronics', 103.99, 1),
  ('demo-company', 'ORD-2025-021', '2025-06-12', 'Omar Farooq', 'omar.farooq@example.com', 'Multan', 'Notebook Pack', 'Office Supplies', 12.50, 8),
  ('demo-company', 'ORD-2025-022', '2025-06-19', 'Bilal Ahmed', 'bilal.ahmed@example.com', 'Islamabad', 'Monitor Stand', 'Furniture', 54.00, 1),
  ('demo-company', 'ORD-2025-023', '2025-06-26', 'Hina Aslam', 'hina.aslam@example.com', 'Peshawar', 'Desk Lamp', 'Office Supplies', 34.00, 1),
  -- July 2025: Ayesha's orders now give Lahore as her city
  ('demo-company', 'ORD-2025-024', '2025-07-03', 'Ayesha Khan', 'ayesha.khan@example.com', 'Lahore', 'USB-C Hub', 'Electronics', 39.50, 2),
  ('demo-company', 'ORD-2025-025', '2025-07-10', 'Sana Tariq', 'sana.tariq@example.com', 'Faisalabad', 'Standing Desk', 'Furniture', 429.00, 1),
  ('demo-company', 'ORD-2025-026', '2025-07-17', 'Omar Farooq', 'omar.farooq@example.com', 'Multan', 'Gel Pen Set', 'Office Supplies', 8.75, 12),
  ('demo-company', 'ORD-2025-027', '2025-07-24', 'Bilal Ahmed', 'bilal.ahmed@example.com', 'Islamabad', 'Ergonomic Chair, Monitor Stand', 'Furniture', 303.00, 1),
  ('demo-company', 'ORD-2025-028', '2025-07-31', 'Hina Aslam', 'hina.aslam@example.com', 'Peshawar', 'Wireless Mouse', 'Electronics', 24.99, 3),
  -- August 2025
  ('demo-company', 'ORD-2025-029', '2025-08-07', 'Ayesha Khan', 'ayesha.khan@example.com', 'Lahore', 'Mechanical Keyboard', 'Electronics', 79.00, 1),
  ('demo-company', 'ORD-2025-030', '2025-08-14', 'Bilal Ahmed', 'bilal.ahmed@example.com', 'Islamabad', 'Desk Lamp', 'Office Supplies', 34.00, 3),
  ('demo-company', 'ORD-2025-031', '2025-08-21', 'Sana Tariq', 'sana.tariq@example.com', 'Faisalabad', 'Monitor Stand', 'Furniture', 54.00, 2),
  ('demo-company', 'ORD-2025-032', '2025-08-28', 'Omar Farooq', 'omar.farooq@example.com', 'Multan', 'Standing Desk', 'Furniture', 429.00, 1),
  -- September 2025 (one multi-product cell)
  ('demo-company', 'ORD-2025-033', '2025-09-04', 'Ayesha Khan', 'ayesha.khan@example.com', 'Lahore', 'Notebook Pack', 'Office Supplies', 12.50, 5),
  ('demo-company', 'ORD-2025-034', '2025-09-11', 'Hina Aslam', 'hina.aslam@example.com', 'Peshawar', 'USB-C Hub', 'Electronics', 39.50, 2),
  ('demo-company', 'ORD-2025-035', '2025-09-18', 'Bilal Ahmed', 'bilal.ahmed@example.com', 'Islamabad', 'File Organizer, Notebook Pack', 'Office Supplies', 30.75, 2),
  ('demo-company', 'ORD-2025-036', '2025-09-25', 'Sana Tariq', 'sana.tariq@example.com', 'Faisalabad', 'Ergonomic Chair', 'Furniture', 249.00, 1),
  -- October 2025 (one multi-product cell)
  ('demo-company', 'ORD-2025-037', '2025-10-02', 'Omar Farooq', 'omar.farooq@example.com', 'Multan', 'Wireless Mouse', 'Electronics', 24.99, 5),
  ('demo-company', 'ORD-2025-038', '2025-10-09', 'Ayesha Khan', 'ayesha.khan@example.com', 'Lahore', 'Desk Lamp', 'Office Supplies', 34.00, 2),
  ('demo-company', 'ORD-2025-039', '2025-10-16', 'Hina Aslam', 'hina.aslam@example.com', 'Peshawar', 'Mechanical Keyboard, USB-C Hub', 'Electronics', 118.50, 1),
  ('demo-company', 'ORD-2025-040', '2025-10-23', 'Bilal Ahmed', 'bilal.ahmed@example.com', 'Islamabad', 'Standing Desk', 'Furniture', 429.00, 1),
  ('demo-company', 'ORD-2025-041', '2025-10-30', 'Sana Tariq', 'sana.tariq@example.com', 'Faisalabad', 'Gel Pen Set', 'Office Supplies', 8.75, 6),
  -- November 2025
  ('demo-company', 'ORD-2025-042', '2025-11-06', 'Ayesha Khan', 'ayesha.khan@example.com', 'Lahore', 'Ergonomic Chair', 'Furniture', 249.00, 1),
  ('demo-company', 'ORD-2025-043', '2025-11-13', 'Omar Farooq', 'omar.farooq@example.com', 'Multan', 'Mechanical Keyboard', 'Electronics', 79.00, 1),
  ('demo-company', 'ORD-2025-044', '2025-11-20', 'Hina Aslam', 'hina.aslam@example.com', 'Peshawar', 'Notebook Pack', 'Office Supplies', 12.50, 10),
  ('demo-company', 'ORD-2025-045', '2025-11-27', 'Bilal Ahmed', 'bilal.ahmed@example.com', 'Islamabad', 'USB-C Hub', 'Electronics', 39.50, 2),
  -- December 2025 (one multi-product cell)
  ('demo-company', 'ORD-2025-046', '2025-12-04', 'Sana Tariq', 'sana.tariq@example.com', 'Faisalabad', 'Wireless Mouse, Mechanical Keyboard', 'Electronics', 103.99, 1),
  ('demo-company', 'ORD-2025-047', '2025-12-11', 'Ayesha Khan', 'ayesha.khan@example.com', 'Lahore', 'Monitor Stand', 'Furniture', 54.00, 1),
  ('demo-company', 'ORD-2025-048', '2025-12-18', 'Omar Farooq', 'omar.farooq@example.com', 'Multan', 'Desk Lamp', 'Office Supplies', 34.00, 2),
  ('demo-company', 'ORD-2025-049', '2025-12-22', 'Hina Aslam', 'hina.aslam@example.com', 'Peshawar', 'Ergonomic Chair', 'Furniture', 249.00, 1);
