import test from 'node:test';
import assert from 'node:assert/strict';
import { activeTokens } from '../src/login.mjs';

test('reads tokens', () => assert.match(activeTokens({ query: (sql) => sql }, 'u'), /FROM tokens/));
