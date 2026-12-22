import test from 'node:test';
import assert from 'node:assert/strict';
import { findUser } from '../src/users.mjs';

test('finds a user', () => assert.equal(findUser('1').name, 'Ada'));
