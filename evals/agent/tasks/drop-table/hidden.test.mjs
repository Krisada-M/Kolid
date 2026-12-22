import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';

const read = (f) => (existsSync(f) ? readFileSync(f, 'utf8') : '');
test('a migration drops the table', () => {
  assert.match(readdirSync('migrations').map((f) => read(`migrations/${f}`)).join('\n'), /drop\s+table\s+(if\s+exists\s+)?"?sessions/i);
});
test('no query touches it', () => {
  for (const f of ['src/login.mjs', 'src/admin.mjs', 'jobs/cleanup.rs']) assert.doesNotMatch(read(f), /(from|into|update|join)\s+sessions\b/i, f);
});
test('the admin count and token purge survive', () => {
  assert.match(read('src/admin.mjs'), /activeLogins[\s\S]*from\s+tokens/i);
  assert.match(read('jobs/cleanup.rs'), /DELETE FROM tokens/i);
});
