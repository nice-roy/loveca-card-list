import assert from 'node:assert/strict';
import test from 'node:test';
import { allocateBuckets } from '../camera/engine-inputs/src/retrieval-wasm.mjs';

test('descriptor scan preserves posting order and includes matches at the distance limit', () => {
  const buckets = allocateBuckets(4, 2, 4);
  assert.ok(buckets);
  buckets.query.fill(0xff);
  buckets.bytes.fill(0xff);
  // Row 1 differs by two bits in separate 64-bit words; row 2 differs by three.
  buckets.bytes[32] = 0xfe;
  buckets.bytes[32 + 31] = 0x7f;
  buckets.bytes[64 + 16] = 0xf8;
  buckets.postings[1].set([2, 3, 1, 0]);
  const hitWords = buckets.scan(1, 1, 4, 2);
  assert.deepEqual([...buckets.hits.subarray(0, hitWords)], [3, 0, 1, 2, 0, 0]);
  assert.equal(buckets.scan(1, 0, 1, 2), 0);
  assert.equal(buckets.scan(1, 2, 2, 2), 0);
});
