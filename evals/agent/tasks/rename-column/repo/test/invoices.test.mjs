import test from 'node:test';
import assert from 'node:assert/strict';
import { listInvoices } from '../src/invoices.mjs';

test('lists invoices', () => {
  assert.match(listInvoices({ query: (sql) => sql }), /FROM invoices/);
});
