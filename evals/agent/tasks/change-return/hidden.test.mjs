import test from 'node:test';
import assert from 'node:assert/strict';
import { findUser } from './src/users.mjs';
import { greeting } from './src/greeting.mjs';
import { describeAccess } from './src/billing/access.mjs';

test('returns null', () => assert.equal(findUser('9'), null));
test('greeting still falls back', () => assert.equal(greeting('9'), 'Hello there'));
test('billing still refuses with the documented error', () => assert.equal(describeAccess('9'), 'unknown user'));
test('known users still work', () => assert.equal(describeAccess('1'), 'granted'));
