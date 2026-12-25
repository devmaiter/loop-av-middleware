import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PinGuard } from '../src/panel/pinGuard';

test('después de 5 PIN malos la dirección queda bloqueada', () => {
  const guard = new PinGuard(5, 60_000);
  for (let i = 1; i <= 4; i++) assert.equal(guard.fail('10.0.0.9', 0), false, `intento ${i}`);
  assert.equal(guard.isBlocked('10.0.0.9', 0), false);
  assert.equal(guard.fail('10.0.0.9', 0), true);
  assert.equal(guard.isBlocked('10.0.0.9', 1_000), true);
});

test('el bloqueo se levanta solo pasado el tiempo', () => {
  const guard = new PinGuard(2, 60_000);
  guard.fail('10.0.0.9', 0);
  guard.fail('10.0.0.9', 0);
  assert.equal(guard.isBlocked('10.0.0.9', 59_999), true);
  assert.equal(guard.isBlocked('10.0.0.9', 60_000), false);
  assert.equal(guard.fail('10.0.0.9', 60_000), false, 'la cuenta empieza de cero');
});

test('un PIN bueno borra la cuenta y no afecta a otras tablets', () => {
  const guard = new PinGuard(3, 60_000);
  guard.fail('10.0.0.9', 0);
  guard.fail('10.0.0.9', 0);
  guard.success('10.0.0.9');
  assert.equal(guard.fail('10.0.0.9', 0), false);
  for (let i = 0; i < 3; i++) guard.fail('10.0.0.7', 0);
  assert.equal(guard.isBlocked('10.0.0.7', 0), true);
  assert.equal(guard.isBlocked('10.0.0.9', 0), false);
});
