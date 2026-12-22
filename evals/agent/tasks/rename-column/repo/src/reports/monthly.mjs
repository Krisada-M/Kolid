export const monthlyTotal = (db, month) =>
  db.query(`
    SELECT customer_id, sum(amount) AS total
    FROM invoices
    WHERE date_trunc('month', created_at) = $1
    GROUP BY customer_id`, [month]);
