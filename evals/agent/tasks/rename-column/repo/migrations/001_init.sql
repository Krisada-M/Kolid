CREATE TABLE invoices (
  id uuid PRIMARY KEY,
  customer_id uuid NOT NULL,
  amount integer NOT NULL
);

CREATE TABLE refunds (
  id uuid PRIMARY KEY,
  amount integer NOT NULL
);
