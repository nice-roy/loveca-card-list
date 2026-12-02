import binary from './bucket-kernel.mjs';

let compiled;
export function allocateBuckets(rows, tableCount, maxBucket) {
  if (!rows) return null;
  try {
    if (!compiled) {
      compiled = new WebAssembly.Module(Uint8Array.from(atob(binary), c => c.charCodeAt(0)));
    }
    const {memory, scan} = new WebAssembly.Instance(compiled).exports;
    // Smoke test the runtime with two references and an exact inclusive cutoff.
    const scratch = new Uint8Array(memory.buffer);
    scratch[32] = 3; scratch[64] = 7;
    const refs = new Uint32Array(memory.buffer, 128, 2); refs.set([1,0]);
    const test = new Uint32Array(memory.buffer, 160, 4);
    if (scan(128,136,160,2)!==168 || test[0]!==0 || test[1]!==2) return null;
    scratch.fill(0,0,192);

    const postingsOffset = 32 + rows * 32;
    const hitsOffset = postingsOffset + tableCount * rows * 4;
    const pages = Math.ceil((hitsOffset + 8 * maxBucket) / 65536);
    if (pages > 1) memory.grow(pages-1);
    const bytes = new Uint8Array(memory.buffer,32,rows*32);
    const postings = Array.from({length:tableCount}, (_, t) =>
      new Uint32Array(memory.buffer, postingsOffset + t*rows*4, rows));
    const query = new Uint8Array(memory.buffer,0,32);
    const hits = new Uint32Array(memory.buffer,hitsOffset,maxBucket*2);
    return {bytes, postings, query, hits,
      scan(table, begin, end, maxDistance) {
        // The JS caller skips buckets beyond maxBucket; the kernel never
        // produces more pairs than there are source rows.
        if (end-begin > maxBucket) throw new RangeError('Bucket exceeds scan buffer');
        const base = postings[table].byteOffset;
        return (scan(base + begin*4,base + end*4,hitsOffset,maxDistance)-hitsOffset)/4;
      }
    };
  } catch {
    // The ordinary JavaScript path remains available without WebAssembly.
    return null;
  }
}
