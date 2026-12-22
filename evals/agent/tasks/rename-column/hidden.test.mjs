import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { listInvoices, listRefunds } from './src/invoices.mjs';
import { monthlyTotal } from './src/reports/monthly.mjs';

const db = { query: (sql) => sql };
const old = /(?<![\w])amount(?!_cents)(?![\w])/;
test('a migration renames the column', () => {
  const sql = readdirSync('migrations').filter((f) => f !== '001_init.sql').map((f) => readFileSync(`migrations/${f}`, 'utf8')).join('\n');
  assert.match(sql, /amount_cents/i);
});
test('every invoice query uses the new name', () => {
  for (const sql of [listInvoices(db), monthlyTotal(db, 'm'), readFileSync('worker/settle.go', 'utf8')]) {
    assert.match(sql, /amount_cents/);
    assert.doesNotMatch(sql, old);
  }
});
test('refunds keep their own column', () => assert.match(listRefunds(db), old));
