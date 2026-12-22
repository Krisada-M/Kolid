export const listInvoices = (db) => db.query('SELECT id, amount FROM invoices');
export const listRefunds = (db) => db.query('SELECT id, amount FROM refunds');
