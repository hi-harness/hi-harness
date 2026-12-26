import test from 'node:test';
import assert from 'node:assert/strict';
import { gatewayOrigin } from './gateway-url.js';
test('normalizes origins without silently downgrading or rewriting ambiguous destinations', () => {
  assert.equal(gatewayOrigin(' EXAMPLE.org/ '), 'https://example.org');
  assert.equal(gatewayOrigin('HTTP://10.0.0.1:8080///'), 'http://10.0.0.1:8080');
  for (const host of [
    'localhost',
    '[::1]',
    '[fd01::2]',
    '[fe80::1]',
    '100.64.1.2',
    '172.31.2.3',
    'host.lan',
    '127.0.0.1',
  ])
    assert.equal(gatewayOrigin('http://' + host), 'http://' + host);
  for (const host of [
    '8.8.8.8',
    '172.32.0.1',
    '100.128.0.1',
    '127.1',
    '0177.0.0.1',
    'localhost:0',
    'localhost:65536',
    'host.local/path',
    'a@localhost',
    'localhost?x',
    'localhost#x',
    'localhost\\evil',
    '[2001::1]',
  ])
    assert.equal(gatewayOrigin('http://' + host), undefined);
});
