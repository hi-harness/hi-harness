import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { packScreenRecord, unpackScreenRecord } from '@hi-harness/contracts';
import {
  openScreenChunk,
  sealScreenChunk,
  screenChunkBytes,
  setCryptoProvider,
} from '../dist/index.js';
import { createScreenReceiver } from '../dist/screen-stream.js';

async function session() {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, [
    'encrypt',
    'decrypt',
  ]);
  return { sessionId: 'session-one', keys: { c2sKey: key } };
}

test('HHF1 authenticates the session, offset and bytes, including an offset over 4 GiB', async () => {
  const context = await session();
  const jpeg = randomBytes(screenChunkBytes);
  const offset = 2 ** 32 + 57;
  const packet = await sealScreenChunk(context, offset, jpeg);
  assert.equal(packet.length, 16384);
  assert.equal(Buffer.from(packet).readBigUInt64BE(4), BigInt(offset));
  const result = await openScreenChunk(context, packet);
  assert.equal(result.offset, offset);
  assert.deepEqual(Buffer.from(result.bytes), jpeg);
  await assert.rejects(openScreenChunk({ ...context, sessionId: 'session-two' }, packet));
  for (const position of [0, 11, 17, packet.length - 1]) {
    const bad = packet.slice();
    bad[position] ^= 1;
    await assert.rejects(openScreenChunk(context, bad));
  }
  await assert.rejects(openScreenChunk(context, packet.slice(0, -1)));
  await assert.rejects(sealScreenChunk(context, 0, randomBytes(screenChunkBytes + 1)));
});

test('native byte provider emits the same authenticated record without invoking string AES', async (t) => {
  const context = await session();
  const key = Buffer.from(await crypto.subtle.exportKey('raw', context.keys.c2sKey)).toString(
    'base64url',
  );
  const native = { ...context, keys: { c2sKey: key } };
  const record = packScreenRecord({ version: 1, requestId: 'image-\u2605' }, randomBytes(215));
  const encrypt = t.mock.fn(async (raw, iv, bytes, aad) => {
    assert.equal(raw, key);
    assert.equal(bytes, record);
    const nonce = Buffer.from(iv, 'base64url');
    assert.equal(nonce[0], 4);
    const ciphertext = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: Buffer.from(aad, 'base64url') },
      context.keys.c2sKey,
      bytes,
    );
    return new Uint8Array(ciphertext);
  });
  setCryptoProvider({
    generateEd25519KeyPair: assert.fail,
    aesGcmEncrypt: assert.fail,
    aesGcmEncryptBytes: encrypt,
  });
  t.after(() => setCryptoProvider(undefined));
  const packet = await sealScreenChunk(native, 0, record);
  assert.equal(encrypt.mock.callCount(), 1);
  assert.deepEqual((await openScreenChunk(context, packet)).bytes, record);
});

test('authenticated duplicates are retired, gaps and malformed lengths cannot deliver a response', async () => {
  const context = await session();
  const metadata = { version: 1, requestId: '123', result: { ok: true } };
  const jpeg = randomBytes(2 * screenChunkBytes);
  const record = packScreenRecord(metadata, jpeg);
  const delivered = [],
    ack = [];
  const receive = createScreenReceiver(
    context,
    async (bytes) => delivered.push(unpackScreenRecord(bytes)),
    (end) => ack.push(end),
  );
  const chunks = [];
  for (let offset = 0; offset < record.length; offset += screenChunkBytes) {
    chunks.push(
      await sealScreenChunk(context, offset, record.slice(offset, offset + screenChunkBytes)),
    );
  }
  await assert.rejects(receive(chunks[1]), /offset_gap/);
  assert.equal(delivered.length, 0);
  for (const chunk of chunks) {
    await receive(chunk);
    await receive(chunk);
  }
  assert.equal(delivered.length, 1);
  assert.deepEqual(delivered[0].metadata, metadata);
  assert.deepEqual(Buffer.from(delivered[0].payload), jpeg);
  assert.deepEqual(ack, [record.length]);
  const invalid = Uint8Array.of(255, 255, 255, 255);
  await assert.rejects(
    receive(await sealScreenChunk(context, record.length, invalid)),
    /invalid_screen_size/,
  );
  assert.throws(() => unpackScreenRecord(record.slice(1)), /invalid_screen_record/);
  assert.throws(() => unpackScreenRecord(record.slice(0, -1)), /invalid_screen_record/);
});

test('cancelled ranges cannot reappear across delayed Hub and peer delivery', async () => {
  const context = await session();
  const delivered = [],
    ack = [];
  const receiver = createScreenReceiver(
    context,
    async (record) => delivered.push(record),
    (end) => ack.push(end),
  );
  const first = packScreenRecord({ version: 1 }, randomBytes(screenChunkBytes + 17));
  const next = packScreenRecord({ version: 1 }, randomBytes(23));
  await receiver(await sealScreenChunk(context, 0, first.slice(0, screenChunkBytes)));
  await receiver(first.length);
  await receiver(await sealScreenChunk(context, screenChunkBytes, first.slice(screenChunkBytes)));
  await receiver(await sealScreenChunk(context, first.length, next));
  await receiver(first.length);
  assert.deepEqual(delivered, [next]);
  assert.deepEqual(ack, [first.length, first.length + next.length]);
  await assert.rejects(receiver(Number.MAX_SAFE_INTEGER), /invalid_screen_cancel/);
  assert.throws(() => unpackScreenRecord(new Uint8Array(4)), /invalid_screen_record/);
});
