import test from 'node:test';
import assert from 'node:assert/strict';
import { describeAccess } from '../src/billing/access.mjs';

test('refuses unknown users with the documented error', () => assert.equal(describeAccess('9'), 'unknown user'));
