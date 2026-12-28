import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { panelHost } from '../src/panel/server';

test('sin PIN el panel solo escucha en este PC', () => {
  assert.equal(panelHost({ host: '0.0.0.0', port: 3000, pin: '' }), '127.0.0.1');
  assert.equal(panelHost({ host: '192.168.1.4', port: 3000, pin: '' }), '127.0.0.1');
});

test('el PIN del ejemplo es público: no abre el panel a la red', () => {
  const example = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'loop.config.example.json'), 'utf8'));
  assert.equal(panelHost({ host: '0.0.0.0', port: 3000, pin: example.panel.pin }), '127.0.0.1');
  assert.equal(panelHost({ host: '0.0.0.0', port: 3000, pin: '  ' }), '127.0.0.1');
});

test('un PIN corto o fácil de adivinar no abre el panel a la red', () => {
  for (const pin of ['123', '48291', '000000', '11111111', 'aaaaaa', '123456', '987654', ' 4829 ']) {
    assert.equal(panelHost({ host: '0.0.0.0', port: 3000, pin }), '127.0.0.1', pin);
  }
  for (const pin of ['482913', '112233', 'tarima']) {
    assert.equal(panelHost({ host: '0.0.0.0', port: 3000, pin }), '0.0.0.0', pin);
  }
});

test('con PIN, o si ya es local, se respeta la dirección configurada', () => {
  assert.equal(panelHost({ host: '0.0.0.0', port: 3000, pin: '482913' }), '0.0.0.0');
  assert.equal(panelHost({ host: 'localhost', port: 3000, pin: '' }), 'localhost');
});
