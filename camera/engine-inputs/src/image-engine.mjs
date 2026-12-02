import {allocateBuckets} from './retrieval-wasm.mjs';
import {loadArtIndex, rankLiveArt, siblingsOutside, confirmEdition} from './live-art.mjs';
import { readCameraIndex } from './read-camera-index.mjs';
// Local visual retrieval: ORB descriptor votes, then geometric verification.
// Only same-origin runtime/index GETs are made. Query pixels never leave memory.
import {extractFeatures, base64ToBytes, FEATURE_VERSION} from './visual-features.mjs';

const ROOT = new URL('../', import.meta.url);
export const LIMITS = Object.freeze({pixels: 24_000_000, processingEdge: 1400, shortlist: 72, recognitionMs: 45_000});
const HASH_TABLES = 6, HASH_BITS = 12, BUCKETS = 1 << HASH_BITS;
const HASH_POSITIONS = Array.from({length: HASH_TABLES}, (_, t) =>
  Array.from({length: HASH_BITS}, (_, b) => (t * 41 + b * 17) % 256));
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
// Give interactive work a chance at every checkpoint without chaining zero-delay
// timers. Keep the timer path on browsers without a scheduling API.
// Allow ordinary event-loop tasks to run during a long chain of prioritized
// continuations. Check elapsed time rather than assuming fixed work per card.
let lastOrdinaryTurn = 0;
export function recognitionYield(onWait) {
  const start = performance.now();
  if (typeof globalThis.scheduler?.yield === 'function' && start - lastOrdinaryTurn < 40) {
    return globalThis.scheduler.yield().then(() => onWait(performance.now() - start));
  }
  return new Promise(resolve => setTimeout(() => {
    lastOrdinaryTurn = performance.now();
    onWait(lastOrdinaryTurn - start);
    resolve();
  }, 0));
}

const clamp = (n, a = 0, b = 1) => Math.max(a, Math.min(b, n));
const failure = (code, message) => Object.assign(new Error(message), {code});
const cancelled = () => failure('CANCELLED', '読み取りを中止しました。');
let cvLoading;

export async function loadCV() {
  if (cvLoading) return cvLoading;
  cvLoading = (async () => {
    if (!globalThis.cv) await new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = new URL('vendor/opencv/opencv.js', ROOT).href;
      if (new URL(script.src).origin !== location.origin) return reject(failure('EXTERNAL_ASSET', '認識ファイルの取得先が不正です。'));
      script.async = true;
      script.onload = resolve;
      script.onerror = () => reject(failure('ASSET_LOAD_FAILED', '画像認識ファイルを読み込めませんでした。'));
      document.head.append(script);
    });
    // Emscripten's thenable can resolve to itself; resolve a holder, not cv itself.
    return new Promise((resolve, reject) => {
      const module = globalThis.cv;
      const timer = setTimeout(() => reject(failure('CV_INIT_TIMEOUT', '画像認識の初期化が時間内に完了しませんでした。')), 60_000);
      const ready = value => {clearTimeout(timer); resolve({cv: value});};
      if (module?.Mat) ready(module);
      else if (typeof module?.then === 'function') module.then(ready, e => {clearTimeout(timer); reject(e);});
      else if (module) module.onRuntimeInitialized = () => ready(module);
      else {clearTimeout(timer); reject(failure('CV_UNAVAILABLE', '画像認識を開始できませんでした。'));}
    });
  })();
  try {return await cvLoading;} catch (e) {cvLoading = null; throw e;}
}

function canvasOf(width, height) {
  const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height; return canvas;
}
function release(canvas) {if (canvas) canvas.width = canvas.height = 0;}
function ctx(canvas) {return canvas.getContext('2d', {willReadFrequently: true});}
function workingCanvas(input) {
  if (!input || typeof input.getContext !== 'function' || !Number.isInteger(input.width) || !Number.isInteger(input.height) || input.width < 1 || input.height < 1)
    throw failure('INVALID_IMAGE', '読み取る写真を選択してください。');
  if (input.width * input.height > LIMITS.pixels) throw failure('INPUT_TOO_LARGE', '24MP以下の写真を選択してください。');
  const scale = Math.min(1, LIMITS.processingEdge / Math.max(input.width, input.height));
  const canvas = canvasOf(Math.max(1, Math.round(input.width * scale)), Math.max(1, Math.round(input.height * scale)));
  ctx(canvas).drawImage(input, 0, 0, canvas.width, canvas.height); return canvas;
}

function hash(bytes, offset, table) {
  let value = 0;
  for (let i = 0; i < HASH_BITS; i++) {
    const bit = HASH_POSITIONS[table][i];
    value |= ((bytes[offset + (bit >> 3)] >> (bit & 7)) & 1) << i;
  }
  return value;
}
function popcount(value) {
  value -= (value >>> 1) & 0x55555555;
  value = (value & 0x33333333) + ((value >>> 2) & 0x33333333);
  return Math.imul((value + (value >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}

async function buildIndex(json, check, progress) {
  if (json?.schemaVersion !== 1 || !Array.isArray(json.entries) || !json.entries.length || json.entries.length > 20_000)
    throw failure('INDEX_INVALID', '画像索引の形式が正しくありません。');
  const seen = new Set();
  let total = 0;
  for (const entry of json.entries) {
    const f = entry.features;
    if (typeof entry.cardId !== 'string' || !entry.cardId || seen.has(entry.cardId) || typeof entry.cardNumber !== 'string' ||
        f?.version !== FEATURE_VERSION || !Number.isInteger(f.count) || f.count < 0 || f.count > 450 ||
        !Number.isInteger(f.width) || !Number.isInteger(f.height) || f.width < 1 || f.height < 1 || f.width > 1400 || f.height > 1400 ||
        !Array.isArray(f.keypoints) || f.keypoints.length !== f.count * 2 || Object.hasOwn(f, "coarse") || typeof f.descriptors !== 'string')
      throw failure('INDEX_INVALID', '画像索引の内容を確認できませんでした。');
    if (f.keypoints.some((v, n) => !Number.isFinite(v) || v < 0 || v > (n % 2 ? f.height : f.width)))
      throw failure('INDEX_INVALID', '画像索引の特徴量が正しくありません。');
    seen.add(entry.cardId); total += f.count;
  }
  const bucketScan = allocateBuckets(total, HASH_TABLES, 3500);
  const bytes = bucketScan?.bytes ?? new Uint8Array(total * 32), cards = new Uint16Array(total), entries = [];
  let offset = 0;
  for (let i = 0; i < json.entries.length; i++) {
    const entry = json.entries[i], f = entry.features, decoded = base64ToBytes(f.descriptors);
    if (decoded.length !== f.count * 32) throw failure('INDEX_INVALID', '画像索引の特徴量が不足しています。');
    bytes.set(decoded, offset * 32); cards.fill(i, offset, offset + f.count);
    entries.push({cardId: entry.cardId, cardNumber: entry.cardNumber, count: f.count, width: f.width, height: f.height,
      keypoints: new Uint16Array(f.keypoints), offset});
    offset += f.count;
    // Release JSON arrays and strings after copying to bounded typed arrays.
    json.entries[i] = null;
    if (i % 100 === 0) {await tick(); check();}
  }
  const offsets = Array.from({length: HASH_TABLES}, () => new Uint32Array(BUCKETS + 1));
  for (let row = 0; row < total; row++) {
    for (let t = 0; t < HASH_TABLES; t++) offsets[t][hash(bytes, row * 32, t) + 1]++;
    if (row % 30_000 === 0) {progress(0.4 + 0.2 * row / total); await tick(); check();}
  }
  for (const table of offsets) for (let i = 1; i <= BUCKETS; i++) table[i] += table[i - 1];
  const cursors = offsets.map(table => table.slice()), postings = bucketScan?.postings ?? Array.from({length: HASH_TABLES}, () => new Uint32Array(total));
  for (let row = 0; row < total; row++) {
    for (let t = 0; t < HASH_TABLES; t++) postings[t][cursors[t][hash(bytes, row * 32, t)]++] = row;
    if (row % 30_000 === 0) {progress(0.6 + 0.35 * row / total); await tick(); check();}
  }
  return {entries, bytes, words: new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4), cards, offsets, postings, total, bucketScan};
}

async function retrieve(index, queries, check, yieldStep, allowedCardIds) {
  const count = index.entries.length, votes = queries.map(() => new Float32Array(count));
  const allowed = allowedCardIds && Uint8Array.from(index.entries, entry => Number(allowedCardIds.has(entry.cardId)));
  const native = !allowed && index.bucketScan;
  const stamp = native ? null : new Uint32Array(index.total), cardStamp = new Uint32Array(count), cardDistance = new Uint16Array(count);
  const {cards, words, postings, offsets} = index;
  const touched = new Uint16Array(count);
  let serial = 0;
  for (let qi = 0; qi < queries.length; qi++) {
    const query = queries[qi], qWords = new Uint32Array(query.bytes.buffer);
    for (let row = 0; row < query.features.count; row++) {
      serial++;
      let touchedCount = 0;
      let cutoff = 72;
      if (native) native.query.set(query.bytes.subarray(row * 32, (row + 1) * 32));
      const word = row * 8;
      const q0 = qWords[word], q1 = qWords[word + 1], q2 = qWords[word + 2], q3 = qWords[word + 3];
      const q4 = qWords[word + 4], q5 = qWords[word + 5], q6 = qWords[word + 6], q7 = qWords[word + 7];
      for (let t = 0; t < HASH_TABLES; t++) {
        const bucket = hash(query.bytes, row * 32, t), begin = offsets[t][bucket], end = offsets[t][bucket + 1];
        // Extremely common descriptors (blank borders / repeated text) do not help retrieval.
        if (end - begin > 3500) continue;
        if (native) {
          const length = native.scan(t, begin, end, cutoff);
          for (let i = 0; i < length; i += 2) {
            const card = cards[native.hits[i]], distance = native.hits[i + 1];
            if (distance > cutoff) continue;
            if (cardStamp[card] !== serial) {
              cardStamp[card] = serial;
              touched[touchedCount++] = card;
              cardDistance[card] = distance;
            } else if (distance < cardDistance[card]) {
              cardDistance[card] = distance;
            }
            cutoff = Math.min(cutoff, distance + 10);
          }
          continue;
        }
        const posting = postings[t];
        for (let p = begin; p < end; p++) {
          const referenceRow = posting[p];
          if (stamp[referenceRow] === serial) continue;
          stamp[referenceRow] = serial;
          const card = cards[referenceRow];
          if (allowed && !allowed[card]) continue;
          const previous = cardStamp[card] === serial;
          // A match can vote only within 10 bits of the eventual best, capped at 72.
          // This bound can only shrink; a previous match to this card must also be beaten.
          const limit = previous ? Math.min(cutoff, cardDistance[card] - 1) : cutoff;
          const base = referenceRow * 8;
          let distance = popcount(q0 ^ words[base]) + popcount(q1 ^ words[base + 1]) +
            popcount(q2 ^ words[base + 2]) + popcount(q3 ^ words[base + 3]);
          if (distance > limit) continue;
          distance += popcount(q4 ^ words[base + 4]) + popcount(q5 ^ words[base + 5]);
          if (distance > limit) continue;
          distance += popcount(q6 ^ words[base + 6]) + popcount(q7 ^ words[base + 7]);
          if (distance > limit) continue;
          if (!previous) {
            cardStamp[card] = serial;
            touched[touchedCount++] = card;
          }
          cardDistance[card] = distance;
          cutoff = Math.min(cutoff, distance + 10);
        }
      }
      let closeCount = 0;
      for (let i = 0; i < touchedCount; i++) {
        const card = touched[i];
        if (cardDistance[card] <= cutoff) touched[closeCount++] = card;
      }
      const rarity = 1 / Math.sqrt(Math.max(1, closeCount / 3));
      for (let i = 0; i < closeCount; i++) {
        const card = touched[i];
        votes[qi][card] += rarity * (1 - cardDistance[card] / 100);
      }
      if (row % 50 === 0) {await yieldStep(); check();}
    }
  }
  const ranked = [];
  for (let card = 0; card < count; card++) {
    if (allowed && !allowed[card]) continue;
    let bestQuery = 0;
    for (let qi = 1; qi < queries.length; qi++) {
      if (votes[qi][card] > votes[bestQuery][card]) bestQuery = qi;
    }
    const strength = votes[bestQuery][card];
    if (strength > 0) ranked.push({card, bestQuery, strength});
  }
  // Keep the same maximum number of detailed comparisons as the current engine.
  return ranked.sort((a, b) => b.strength - a.strength || a.card - b.card).slice(0, LIMITS.shortlist);
}

const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
function orderQuad(points) {
  const cx = points.reduce((s, p) => s + p.x, 0) / 4, cy = points.reduce((s, p) => s + p.y, 0) / 4;
  const sorted = [...points].sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
  let start = 0; for (let i = 1; i < 4; i++) if (sorted[i].x + sorted[i].y < sorted[start].x + sorted[start].y) start = i;
  return [...sorted.slice(start), ...sorted.slice(0, start)];
}
async function cardCrops(cv, source, check, yieldStep) {
  const owned = [], own = value => {owned.push(value); return value;};
  const regions = [];
  try {
    const src = own(cv.imread(source)), gray = own(new cv.Mat()), edges = own(new cv.Mat());
    const contours = own(new cv.MatVector()), hierarchy = own(new cv.Mat());
    cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY); cv.GaussianBlur(gray, gray, new cv.Size(5, 5), 0);
    cv.Canny(gray, edges, 45, 130); cv.findContours(edges, contours, hierarchy, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
    const n = Math.min(contours.size(), 10_000);
    for (let i = 0; i < n; i++) {
      if (i % 250 === 0) {await yieldStep(); check();}
      const contour = contours.get(i), poly = new cv.Mat();
      try {
        const area = Math.abs(cv.contourArea(contour));
        if (area < source.width * source.height * 0.04) continue;
        cv.approxPolyDP(contour, poly, cv.arcLength(contour, true) * 0.025, true);
        if (poly.rows !== 4 || !cv.isContourConvex(poly)) continue;
        const points = orderQuad(Array.from({length: 4}, (_, p) => ({x: poly.data32S[p * 2], y: poly.data32S[p * 2 + 1]})));
        const width = (distance(points[0], points[1]) + distance(points[2], points[3])) / 2;
        const height = (distance(points[1], points[2]) + distance(points[3], points[0])) / 2;
        const ratio = Math.min(width, height) / Math.max(width, height);
        if (ratio >= 0.48 && ratio <= 0.85 && Math.min(width, height) >= 100) regions.push({points, area, landscape: width > height});
      } finally {poly.delete(); contour.delete();}
    }
    const kept = [];
    for (const region of regions.sort((a, b) => b.area - a.area)) {
      const center = region.points.reduce((p, a) => ({x: p.x + a.x / 4, y: p.y + a.y / 4}), {x: 0, y: 0});
      if (kept.some(p => distance(center, p.center) < Math.sqrt(p.area) * 0.3)) continue;
      kept.push({...region, center}); if (kept.length === 2) break;
    }
    const crops = [];
    try {
      for (const region of kept) {
        const width = region.landscape ? 720 : 514, height = region.landscape ? 514 : 720;
        const crop = canvasOf(width, height), from = cv.matFromArray(4, 1, cv.CV_32FC2, region.points.flatMap(p => [p.x, p.y]));
        const to = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, width - 1, 0, width - 1, height - 1, 0, height - 1]);
        let transform, dest;
        try {
          transform = cv.getPerspectiveTransform(from, to); dest = new cv.Mat();
          cv.warpPerspective(src, dest, transform, new cv.Size(width, height), cv.INTER_LINEAR, cv.BORDER_CONSTANT, new cv.Scalar(255, 255, 255, 255));
          cv.imshow(crop, dest); crops.push(crop);
        } catch (e) {release(crop); throw e;}
        finally {dest?.delete(); transform?.delete(); to.delete(); from.delete();}
      }
      return crops;
    } catch (e) {crops.forEach(release); throw e;}
  } finally {for (let i = owned.length - 1; i >= 0; i--) owned[i].delete();}
}

function project(matrix, x, y) {
  const denominator = matrix[6] * x + matrix[7] * y + matrix[8];
  if (!Number.isFinite(denominator) || Math.abs(denominator) < 1e-8) return {x: NaN, y: NaN};
  return {x: (matrix[0] * x + matrix[1] * y + matrix[2]) / denominator,
    y: (matrix[3] * x + matrix[4] * y + matrix[5]) / denominator};
}
function polygonArea(points) {
  let area = 0;
  for (let i = 0; i < points.length; i++) {const a = points[i], b = points[(i + 1) % points.length]; area += a.x * b.y - a.y * b.x;}
  return Math.abs(area) / 2;
}
function plausibleQuad(matrix, reference, query) {
  const corners = [[0, 0], [reference.width, 0], [reference.width, reference.height], [0, reference.height]].map(([x, y]) => project(matrix, x, y));
  if (corners.some(p => !Number.isFinite(p.x) || !Number.isFinite(p.y) || p.x < -query.width * 0.35 || p.x > query.width * 1.35 || p.y < -query.height * 0.35 || p.y > query.height * 1.35)) return false;
  const area = polygonArea(corners), fraction = area / (query.width * query.height);
  if (fraction < 0.012 || fraction > 1.7) return false;
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = corners[i], b = corners[(i + 1) % 4], c = corners[(i + 2) % 4];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (!sign) sign = Math.sign(cross); else if (Math.sign(cross) !== sign) return false;
  }
  const edges = corners.map((p, i) => distance(p, corners[(i + 1) % 4]));
  return Math.min(...edges) > 28 && Math.max(...edges) / Math.min(...edges) < 6;
}
// Disjoint elapsed spans inside the verify phase. Browser waits here are also
// included in the top-level yieldWait, so do not add that cross-phase total.
export function emptyVerifyDetail() {
  return {reference: 0, match: 0, filter: 0, geometry: 0, appearance: 0, cleanup: 0, yieldWait: 0, other: 0};
}
// Isolate the embedded matcher; it does not receive a canvas or use the network.
const instantiateExactMatcher = (() => {
// Embedded modules generated from generate.py (Core i64.popcnt / optional SIMD).
// Synchronous, no URLs, no compilation service, no external or shared memory.
const SCALAR = 'AGFzbQEAAAABCAFgBH9/f38AAwIBAAUEAQEBAQcQAgZtZW1vcnkCAANrbm4AAArOAQHLAQIHfwR+AkAgAEUNAANAIAQpAwAhCyAEKQMIIQwgBCkDECENIAQpAxghDkGBAiIHIQhBACEJQQAhBiACIQUDQCALIAUpAwCFeyAMIAUpAwiFe3wgDSAFKQMQhXt8IA4gBSkDGIV7fKciCiAISQRAIAogB0kEQCAHIQggCiEHIAYhCQUgCiEICwsgBUEgaiEFIAZBAWoiBiABSQ0ACyADIAk2AgAgAyAHNgIEIAMgCDYCCCADQQxqIQMgBEEgaiEEIABBAWsiAA0ACwsL';
const SIMD = 'AGFzbQEAAAABCAFgBH9/f38AAwIBAAUEAQEBAQcQAgZtZW1vcnkCAANrbm4AAArRAQHOAQIHfwN7AkAgAEUNAANAIAT9AAQAIQsgBP0ABBAhDEGBAiIHIQhBACEJQQAhBiACIQUDQCALIAX9AAQA/VH9YiAMIAX9AAQQ/VH9Yv1u/X39fyENIA39GwAgDf0bAWogDf0bAmogDf0bA2oiCiAISQRAIAogB0kEQCAHIQggCiEHIAYhCQUgCiEICwsgBUEgaiEFIAZBAWoiBiABSQ0ACyADIAk2AgAgAyAHNgIEIAMgCDYCCCADQQxqIQMgBEEgaiEEIABBAWsiAA0ACwsL';

// Only executable code is shared. No photo bytes, feature data, Wasm instances,
// output, or memory are stored in the module cache.
const compiledExactModules = new Map();
// One instance per engine is sufficient. An instance owns just one 64 KiB page.
// Flat triplets from match() share that page and expire on the next call.
// Pass {mode:'scalar'} or {mode:'simd'} for explicit A/B testing.
function createExactMatcher({mode='auto'}={}) {
  if (!['auto','scalar','simd'].includes(mode)) throw new RangeError('Invalid matcher mode');
  for (const kind of mode==='auto'?['simd','scalar']:[mode]) {
    try {
      let module = compiledExactModules.get(kind);
      if (!module) {
        const code = Uint8Array.from(atob(kind==='simd'?SIMD:SCALAR), c=>c.charCodeAt(0));
        module = new WebAssembly.Module(code);
        compiledExactModules.set(kind,module);
      }
      const {memory,knn} = new WebAssembly.Instance(module).exports;
      const bytes = new Uint8Array(memory.buffer);
      function match(ref, query) {
        if (!(ref instanceof Uint8Array) || !(query instanceof Uint8Array) ||
            (ref.length%32) || (query.length%32) || query.length < 64) throw new RangeError('Invalid descriptor table');
        const n = ref.length/32, m = query.length/32, out = ref.length + query.length;
        if (out + n*12 > bytes.length) throw new RangeError('Descriptor tables exceed fixed scratch memory');
        bytes.set(ref,0); bytes.set(query,ref.length);
        knn(n,m,ref.length,out);
        return new Uint32Array(memory.buffer,out,n*3);
      }
      function acceptedPairs(ref, query) {
        const out=[];
        if(query.length<64 || ref.length===0) return out;
        const rows = match(ref,query);
        for(let i=0;i<rows.length;i+=3) if(rows[i+1]<=76 && rows[i+1]<rows[i+2]*0.79)
          out.push({r:i/3,q:rows[i],d:rows[i+1]});
        return out;
      }
      return {kind,match,acceptedPairs};
    } catch { /* unsupported features or restricted WebAssembly; try next */ }
  }
  return null;
}

// Convenience for a single comparison. Reuse a factory instance for a batch.
function acceptedPairsWasm(ref, query) {
  const exact = createExactMatcher();
  if(!exact) throw new Error('Exact Wasm matcher unavailable');
  return exact.acceptedPairs(ref,query);
}

return createExactMatcher;
})();

// Small known-answer check for this runtime, including exact ties and distance 256.
// Allocate per recognition: no engine-level reference to the last photographed card.
function checkedMatcher() {
  try {
    const fast = instantiateExactMatcher({mode:'scalar'});
    if (!fast) return null;
    const ref = new Uint8Array(64), query = new Uint8Array(96);
    ref.fill(255,32); query[32] = 1; query[64] = 1;
    const got = fast.match(ref,query), expected = [0,0,1,1,255,255];
    if (!(got instanceof Uint32Array) || got.length !== expected.length || expected.some((v,i)=>got[i] !== v)) return null;
    const opposite = fast.match(ref.subarray(32), new Uint8Array(64));
    if (opposite[0] !== 0 || opposite[1] !== 256 || opposite[2] !== 256) return null;
    return fast;
  } catch { return null; }
}

// Necessary conditions only. Every eventual inlier is a member of `matches`.
// Keep these bounds in step with verify's post-homography acceptance gates.
function hasPotentialGeometry(reference, matches) {
  if (matches.length < 10) return false;
  const bins = new Set();
  let artwork = 0, near = 0, minX = 1, maxX = 0, minY = 1, maxY = 0;
  for (const match of matches) {
    const x = reference.keypoints[match.r * 2] / reference.width;
    const y = reference.keypoints[match.r * 2 + 1] / reference.height;
    bins.add(Math.min(3, Math.floor(x * 4)) + Math.min(3, Math.floor(y * 4)) * 4);
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minY = Math.min(minY, y); maxY = Math.max(maxY, y);
    if (x > 0.1 && x < 0.9 && y > 0.12 && y < 0.78) artwork++;
    if (match.d <= 64) near++;
  }
  if (bins.size < 4 || artwork < 6 || (maxX - minX) * (maxY - minY) < 0.075) return false;
  // Use the same division as the final ratio gate, including floating boundaries.
  let requiredInliers = 10;
  while (requiredInliers / matches.length < 0.38) requiredInliers++;
  // The upper median must be <=64; even the smallest permitted subset needs
  // this many close matches. A larger subset cannot need fewer.
  return near >= Math.floor(requiredInliers / 2) + 1;
}

function verify(cv, index, reference, query, matcher, detail) {
  if (reference.count < 10 || query.features.count < 10) return null;
  // Mark only whole blocks: no clock reads per point, match or pixel.
  let section = 'reference', since = performance.now();
  const mark = next => {const now = performance.now(); detail[section] += now - since; since = now; section = next;};
  const owned = [], own = value => {owned.push(value); return value;};
  try {
    const bytes = index.bytes.subarray(reference.offset * 32, (reference.offset + reference.count) * 32);
    const accepted = [], used = new Set();
    let matched = false;
    if (matcher.fast) {
      mark('match');
      try {
        const triples = matcher.fast.match(bytes, query.bytes);
        if (!(triples instanceof Uint32Array) || triples.length !== reference.count * 3) throw Error('INVALID_MATCH_ROWS');
        mark('filter');
        for (let r = 0, p = 0; r < reference.count; r++, p += 3) {
          const q = triples[p], d = triples[p+1], second = triples[p+2];
          if (q >= query.features.count || d > second || second > 256) throw Error('INVALID_MATCH_PAIR');
          if (d <= 76 && d < second * 0.79) accepted.push({r, q, d});
        }
        matcher.usedFast = matched = true;
      } catch {
        // Redo the entire failed candidate through the original matcher; discard partial results.
        accepted.length = 0; matcher.fast = null; mark('reference');
      }
    }
    if (!matched) {
      const ref = own(cv.matFromArray(reference.count, 32, cv.CV_8UC1,
        bytes));
      const matches = own(new cv.DMatchVectorVector());
      mark('match');
      matcher.classic.knnMatch(ref, query.mat, matches, 2);
      mark('filter');
      for (let i = 0; i < matches.size(); i++) {
        const pair = matches.get(i);
        try {
          if (pair.size() < 2) continue;
          const first = pair.get(0), second = pair.get(1);
          if (first.distance <= 76 && first.distance < second.distance * 0.79) accepted.push({r: first.queryIdx, q: first.trainIdx, d: first.distance});
          first.delete?.(); second.delete?.();
        } finally {pair.delete();}
      }
      matcher.usedClassic = true;
    }
    const unique = accepted.sort((a, b) => a.d - b.d).filter(match => {if (used.has(match.q)) return false; used.add(match.q); return true;});
    if (!hasPotentialGeometry(reference, unique)) return null;
    mark('geometry');
    const from = own(cv.matFromArray(unique.length, 1, cv.CV_32FC2, unique.flatMap(m => [reference.keypoints[m.r * 2], reference.keypoints[m.r * 2 + 1]])));
    const to = own(cv.matFromArray(unique.length, 1, cv.CV_32FC2, unique.flatMap(m => [query.features.keypoints[m.q * 2], query.features.keypoints[m.q * 2 + 1]])));
    const mask = own(new cv.Mat());
    const homography = own(cv.findHomography(from, to, cv.RANSAC, Math.max(4, Math.max(query.features.width, query.features.height) * 0.004), mask));
    if (homography.empty()) return null;
    const matrix = homography.data64F.length ? homography.data64F : homography.data32F;
    if (!plausibleQuad(matrix, reference, query.features)) return null;
    const inliers = unique.filter((_, i) => mask.data[i]);
    const ratio = inliers.length / unique.length;
    if (inliers.length < 10 || ratio < 0.38) return null;
    const bins = new Set(); let artwork = 0, minX = 1, maxX = 0, minY = 1, maxY = 0;
    for (const match of inliers) {
      const x = reference.keypoints[match.r * 2] / reference.width, y = reference.keypoints[match.r * 2 + 1] / reference.height;
      bins.add(Math.min(3, Math.floor(x * 4)) + Math.min(3, Math.floor(y * 4)) * 4);
      minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y);
      if (x > 0.1 && x < 0.9 && y > 0.12 && y < 0.78) artwork++;
    }
    const coverage = (maxX - minX) * (maxY - minY);
    if (bins.size < 4 || artwork < 6 || coverage < 0.075) return null;
    const medianDistance = inliers.map(m => m.d).sort((a, b) => a - b)[Math.floor(inliers.length / 2)];
    if (medianDistance > 64) return null;
    // Preserve the relative weights of the original four ORB/geometric measures,
    // normalizing their total of 0.76 to the same 0–100 score range.
    const points = 0.34 * clamp(inliers.length / 65) + 0.20 * clamp(ratio) +
      0.14 * clamp(coverage / 0.55) + 0.08 * clamp(1 - medianDistance / 80);
    const corners = [[0,0],[reference.width,0],[reference.width,reference.height],[0,reference.height]].map(([x,y])=>project(matrix,x,y));
    return {corners, score: clamp(Math.round(100 * points / 0.76), 0, 100), inliers: inliers.length, ratio, artwork, coverage};
  } finally {
    // Includes early rejects; per-pair wrappers were released in 'filter'.
    mark('cleanup');
    for (let i = owned.length - 1; i >= 0; i--) owned[i].delete();
    detail.cleanup += performance.now() - since;
  }
}

// A fallback is based only on positive descriptor votes; it is never marked verified.
export function selectVisualCandidates(verified, shortlist, entries) {
  const sorted = [...verified].sort((a, b) => b.score - a.score || b.inliers - a.inliers);
  const top = sorted[0];
  const accepted = top ? sorted.filter(v => v.score >= Math.max(38, top.score - 24)).slice(0, 3) : [];
  if (accepted.length) return accepted.map((v, i) => ({cardId: v.reference.cardId, cardNumber: v.reference.cardNumber,
    evidence: 'visual_similarity', rank: i + 1, similarityScore: v.score, ambiguity: 'physical_version_unconfirmed'}));
  return [...shortlist].sort((a, b) => b.strength - a.strength || a.card - b.card).slice(0, 3)
    .map((item, i) => ({cardId: entries[item.card].cardId, cardNumber: entries[item.card].cardNumber,
      evidence: 'visual_fallback', rank: i + 1, similarityScore: null, ambiguity: 'physical_version_unconfirmed'}));
}

// Optional alternatives use the existing retrieval results, without another
// recognition pass. They never replace or inherit scores from normal matches.
export function selectAdditionalCandidates(candidates, shortlist, entries) {
  if (!candidates.length || candidates.some(c => c.evidence !== 'visual_similarity')) return [];
  const seen = new Set(candidates.map(c => c.cardId));
  return [...shortlist]
    .sort((a, b) => b.strength - a.strength || a.card - b.card)
    .filter(item => {
      const id = entries[item.card]?.cardId;
      if (!id || seen.has(id)) return false;
      seen.add(id); return true;
    }).slice(0, 3)
    .map((item, i) => ({cardId: entries[item.card].cardId, cardNumber: entries[item.card].cardNumber,
      evidence: 'visual_fallback', rank: i + 1, similarityScore: null, ambiguity: 'physical_version_unconfirmed'}));
}

export function createEngine({onProgress = () => {},liveCardIds=[]} = {}) {
  let cv, index, art, ready = false, disposed = false, generation = 0, initialization = null, abort = null, busy = null;
  const report = (status, progress) => {try {onProgress({status, progress});} catch { /* UI callbacks cannot alter recognition. */ }};
  const check = token => {if (disposed || token !== generation) throw cancelled();};
  async function initialize() {
    if (disposed) throw failure('DISPOSED', '認識画面を開き直してください。');
    if (ready) return;
    if (initialization) return initialization;
    const token = generation, controller = new AbortController(); abort = controller;
    let initializationTimedOut = false;
    const timeout = setTimeout(() => {initializationTimedOut = true; controller.abort();}, 90_000);
    const deadline = performance.now() + 90_000;
    const valid = () => {check(token); if (performance.now() > deadline) throw failure('INIT_TIMEOUT', '画像索引の準備が時間内に完了しませんでした。');};
    const task = (async () => {
      report('ローカルの画像索引を読み込んでいます', 0.05);
      const url = new URL('data/reference-index.json', ROOT);
      if (url.origin !== location.origin) throw failure('EXTERNAL_ASSET', '画像索引の取得先が不正です。');
      const [response, holder] = await Promise.all([fetch(url, {signal: controller.signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store'}), loadCV()]);
      valid();
      if (!response.ok) throw failure('INDEX_UNAVAILABLE', '画像索引を読み込めませんでした。ローカル配布フォルダーを確認してください。');
      const json = await readCameraIndex(response, url, controller.signal); valid(); cv = holder.cv;
      if (!cv.ORB || !cv.BFMatcher || !cv.findHomography) throw failure('CV_UNAVAILABLE', '画像照合に必要な機能を読み込めませんでした。');
      const built = await buildIndex(json, valid, progress => report('画像照合の準備をしています', progress));
      const artData = await loadArtIndex(ROOT, controller.signal, built.entries, liveCardIds); valid(); art = artData; index = built; ready = true; report('画像照合の準備ができました', 1);
    })();
    const interrupted = new Promise((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(cancelled()), {once: true});
    });
    const current = Promise.race([task, interrupted]);
    initialization = current;
    try {await current;} catch (e) {
      if (initializationTimedOut) throw failure('INIT_TIMEOUT', '画像索引の準備が時間内に完了しませんでした。');
      if (e?.name === 'AbortError') throw cancelled(); throw e;
    } finally {clearTimeout(timeout); if (initialization === current) initialization = null; if (abort === controller) abort = null;}
  }
  async function recognize(input, {wholeCard = false, allowedCardIds} = {}) {
    if (!ready || !index) throw failure('NOT_READY', '先に認識の準備をしてください。');
    if (busy) throw failure('BUSY', '読み取り中です。少し待つか中止してください。');
    const token = generation, operation = {}; busy = operation;
    const started = performance.now(), queries = [], canvases = [];
    let matcher, regions = 0;
    // Elapsed wall time, including existing yields and progress callbacks.
    // Sample at stage boundaries, never inside descriptor/match hot loops.
    let phase = 'prepare', phaseStart = started, yieldWait = 0;
    const verifyDetail = emptyVerifyDetail();
    const addWait = ms => {yieldWait += ms; if (phase === 'verify') verifyDetail.yieldWait += ms;};
    const yieldStep = () => recognitionYield(addWait);
    const spans = {prepare: 0, retrieve: 0, verify: 0};
    const enter = next => {const now = performance.now(); spans[phase] = now - phaseStart; phaseStart = now; phase = next;};
    const snapshot = now => {
      const total = now - started, t = {...spans};
      if (phase !== 'other') t[phase] = now - phaseStart;
      const tracked = Object.values(verifyDetail).reduce((a, b) => a + b, 0);
      return {total, ...t, other: Math.max(0, total - t.prepare - t.retrieve - t.verify), yieldWait,
        verifyDetail: {...verifyDetail, other: Math.max(0, t.verify - tracked)}};
    };
    const valid = () => {
      check(token);
      const now = performance.now();
      if (now - started > LIMITS.recognitionMs)
        throw Object.assign(failure('VISUAL_TIMEOUT', '画像照合に時間がかかっています。カードを大きく切り抜いて再度お試しください。'), {timingsMs: snapshot(now), timeoutPhase: phase});
    };
    const makeQuery = canvas => {
      const features = extractFeatures(cv, canvas, {maxFeatures: canvas === canvases[0] && !wholeCard ? 1000 : 600, maxEdge: LIMITS.processingEdge});
      const bytes = base64ToBytes(features.descriptors);
      const query = {features, bytes, mat: cv.matFromArray(features.count, 32, cv.CV_8UC1, bytes)};
      queries.push(query); return query;
    };
    try {
      const source = workingCanvas(input); canvases.push(source); valid();
      report('写真の図柄を調べています', 0.06);
      makeQuery(source); await yieldStep(); valid();
      if (!wholeCard) {
        // Contours improve scale; their absence never blocks full-frame matching.
        let crops = [];
        try {crops = await cardCrops(cv, source, valid, yieldStep);} catch (e) {if (e?.code === 'CANCELLED' || e?.code === 'VISUAL_TIMEOUT') throw e;}
        regions = crops.length; canvases.push(...crops);
        for (const crop of crops) {makeQuery(crop); await yieldStep(); valid();}
        if (!crops.length && source.width > 300 && source.height > 300) {
          const crop = canvasOf(Math.round(source.width * 0.72), Math.round(source.height * 0.72));
          ctx(crop).drawImage(source, source.width * 0.14, source.height * 0.14, crop.width, crop.height, 0, 0, crop.width, crop.height);
          canvases.push(crop); makeQuery(crop); await yieldStep(); valid();
        }
      } else regions = 1;
      enter('retrieve');
      report('保存済みのカード画像と照合しています', 0.22);
      const shortlist = await retrieve(index, queries, valid, yieldStep, allowedCardIds);
      enter('verify');
      matcher = {classic: new cv.BFMatcher(cv.NORM_HAMMING, false), fast: checkedMatcher(), usedFast: false, usedClassic: false};
      const verified = [];
      for (let i = 0; i < shortlist.length; i++) {
        valid();
        const item = shortlist[i], reference = index.entries[item.card];
        let best = verify(cv, index, reference, queries[item.bestQuery], matcher, verifyDetail);
        // The strongest retrieved cards also get the other scale/crop attempts.
        if (i < 10 || best) for (let qi = 0; qi < queries.length; qi++) {
          if (qi === item.bestQuery) continue;
          const alternate = verify(cv, index, reference, queries[qi], matcher, verifyDetail);
          if (alternate && (!best || alternate.score > best.score)) best = alternate;
          await yieldStep(); valid();
        }
        if (best) verified.push({reference, ...best});
        report('図柄の位置関係を確認しています', 0.5 + 0.44 * (i + 1) / shortlist.length);
        await yieldStep(); valid();
      }
      enter('other');
      verified.sort((a, b) => b.score - a.score || b.inliers - a.inliers);
      const top = verified[0];
      let candidates = selectVisualCandidates(verified, shortlist, index.entries);
      let artResult = null;
      if (wholeCard) {
        artResult = await rankLiveArt({cv,source,art,top,verified,shortlist:matcher.fast?shortlist:shortlist.map(s=>({...s,liveId:index.entries[s.card].cardId})),candidates,allowedCardIds,fast:matcher.fast,valid,yieldStep});
        if (artResult) candidates=artResult.candidates;
      }
      const additionalCandidates = selectAdditionalCandidates(candidates, shortlist, index.entries);
      valid();
      let editionConfidence;
      if(allowedCardIds && wholeCard && candidates.length===1 && candidates[0].evidence==='visual_similarity'){
        const head=candidates[0].cardId;
        const siblings=siblingsOutside(art,head,allowedCardIds);
        if(siblings.length){
          const within=verified.find(v=>v.reference.cardId===head);
          const outside=siblings.map(card=>({card,verified:verify(cv,index,card.ref,queries[0],matcher,verifyDetail)}));
          editionConfidence=await confirmEdition({cv,source,art,head,within,outside,fast:matcher.fast,valid,yieldStep});
          if(!editionConfidence.certain)candidates=[{...candidates[0],evidence:'visual_fallback',similarityScore:null}];
          valid();
        }
      }
      const fallback = candidates.some(candidate => candidate.evidence === 'visual_fallback');
      const warnings = editionConfidence && !editionConfidence.certain ? ['対象外の商品にも同じ番号の別版があります。版を見分ける手掛かりが少ないため、実物を見て版を選んでください。'] : fallback
        ? ['通常の照合では一致を確認できませんでした。特徴点の一致から上位候補を表示しています。正解が含まれない場合もあります。実物と一致しなければ手動検索してください。']
        : candidates.length
        ? ['画像の似かたから候補を表示しています。スコアは正解の確率ではありません。現物のカード番号・レアリティ・箔や加工を確認してください。']
        : ['十分な図柄の一致を確認できませんでした。カード1枚を大きく写すか、手動検索を使ってください。'];
      if (candidates.length > 1) warnings.push('似た図柄や別仕様のカードは画像だけでは確定できません。');
      if (!wholeCard && !regions) warnings.push('輪郭を確定できなかったため、写真全体と中央部分から照合しました。');
      check(token); report(candidates.length ? '候補を確認してください' : '手動検索または撮り直しをお願いします', 1);
      return {status: fallback ? 'fallback_requires_confirmation' : candidates.length > 1 ? 'version_unresolved' : candidates.length ? 'candidate_requires_confirmation' : 'manual_or_retake',
        candidates, additionalCandidates, regions, requiresUserConfirmation: true, registrationEnabled: false, warnings,
        timingsMs: snapshot(performance.now()),
        diagnostics: {artComparison:artResult?.details ?? null, editionConfirmation:editionConfidence?.reason, liveSignals:{applied:false,reason:'point_only'}, matchBackend: matcher.usedFast ? (matcher.usedClassic ? 'mixed' : 'fast') : (matcher.usedClassic ? 'classic' : 'none'),
          referenceCount: index.entries.length, referenceFeatureCount: index.total,
          queryFeatureCount: queries.reduce((sum, q) => sum + q.features.count, 0), queryViews: queries.length,
          shortlistCount: shortlist.length, verifiedCandidateCount: verified.length,
          fallbackCandidateCount: fallback ? candidates.length : 0,
          additionalCandidateCount: additionalCandidates.length,
          topInlierCount: top?.inliers || 0, topArtworkInlierCount: top?.artwork || 0}};
    } finally {
      index?.bucketScan?.query.fill(0); index?.bucketScan?.hits.fill(0);
      matcher?.classic.delete();
      for (const query of queries) {query.mat.delete(); query.bytes = null; query.features = null;}
      canvases.forEach(release);
      if (busy === operation) busy = null;
    }
  }
  async function cancel() {generation++; abort?.abort(); ready = Boolean(index) && !disposed; await tick();}
  async function dispose() {disposed = true; await cancel(); index = null; art = null; cv = null;}
  return {initialize, recognize, cancel, dispose};
}
