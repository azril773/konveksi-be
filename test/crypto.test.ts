import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createSessionToken,
  hashPassword,
  hashSessionToken,
  verifyPassword,
} from '../src/lib/crypto.js';

test('password hash accepts the original password and rejects another password', async () => {
  const hash = await hashPassword('password-yang-kuat');

  assert.match(hash, /^scrypt\$[a-f0-9]+\$[a-f0-9]+$/);
  assert.equal(await verifyPassword('password-yang-kuat', hash), true);
  assert.equal(await verifyPassword('password-yang-salah', hash), false);
});

test('session tokens are random and stored through a fixed-length hash', () => {
  const first = createSessionToken();
  const second = createSessionToken();

  assert.notEqual(first, second);
  assert.match(hashSessionToken(first), /^[a-f0-9]{64}$/);
  assert.notEqual(hashSessionToken(first), hashSessionToken(second));
});
