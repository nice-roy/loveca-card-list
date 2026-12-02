// Fixed pixel-center sampling for small card crops. Larger images keep the
// existing downsampling path. No card IDs or matching thresholds are used here.
function mitchell(distance) {
  const t = Math.abs(distance);
  const b = 1 / 3, c = 1 / 3;
  if (t < 1) return ((12-9*b-6*c)*t*t*t + (-18+12*b+6*c)*t*t + 6-2*b)/6;
  if (t < 2) return ((-b-6*c)*t*t*t + (6*b+30*c)*t*t + (-12*b-48*c)*t + 8*b+24*c)/6;
  return 0;
}

function cubicAxis(origin, span, length, bound) {
  const indices = new Int32Array(length * 4);
  const weights = new Float64Array(length * 4);
  for (let i = 0; i < length; i++) {
    const position = origin + (i + 0.5)*span/length - 0.5;
    const base = Math.floor(position);
    for (let tap = 0; tap < 4; tap++) {
      const offset = tap - 1;
      indices[i*4+tap] = Math.max(0, Math.min(bound-1, base+offset));
      weights[i*4+tap] = mitchell(position-base-offset);
    }
  }
  return {indices, weights};
}

function premultiplied(image) {
  const bytes = image.data;
  for (let i = 3; i < bytes.length; i += 4) {
    if (bytes[i] === 255) continue;
    const result = new Float32Array(bytes);
    for (let j = 0; j < result.length; j += 4) {
      const alpha = result[j+3] / 255;
      for (let k = 0; k < 3; k++) result[j+k] *= alpha;
    }
    return result;
  }
  return bytes;
}

function store(out, position, rgba, transparent) {
  const alpha = rgba[3];
  const factor = transparent ? (alpha > 0 ? 255/alpha : 0) : 1;
  for (let k = 0; k < 3; k++) out[position+k] = rgba[k]*factor;
  out[position+3] = alpha;
}

export function cropSmallCard(source, target, rect) {
  const left = Math.max(0, Math.floor(rect.x)-2), top = Math.max(0, Math.floor(rect.y)-2);
  const width = Math.min(source.width-left, Math.ceil(rect.x+rect.width)-left+2);
  const height = Math.min(source.height-top, Math.ceil(rect.y+rect.height)-top+2);
  const image = source.getContext('2d', {willReadFrequently:true}).getImageData(left,top,width,height);
  const pixels = premultiplied(image);
  const xs = cubicAxis(rect.x-left,rect.width,target.width,width);
  const ys = cubicAxis(rect.y-top,rect.height,target.height,height);
  const intermediate = new Float32Array(target.width*height*4);
  const stride = target.width*4;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < target.width; x++) {
      const dst = y*stride + x*4;
      for (let tap = 0; tap < 4; tap++) {
        const index = x*4 + tap;
        const src = (y*width + xs.indices[index])*4;
        const weight = xs.weights[index];
        for (let k = 0; k < 4; k++) intermediate[dst+k] += pixels[src+k]*weight;
      }
    }
  }
  const ctx = target.getContext('2d', {willReadFrequently:true});
  const output = ctx.createImageData(target.width,target.height);
  const rgba = new Float64Array(4);
  for (let y = 0; y < target.height; y++) {
    for (let x = 0; x < target.width; x++) {
      rgba.fill(0);
      for (let tap = 0; tap < 4; tap++) {
        const index = y*4 + tap, src = ys.indices[index]*stride + x*4;
        const weight = ys.weights[index];
        for (let k = 0; k < 4; k++) rgba[k] += intermediate[src+k]*weight;
      }
      store(output.data,y*stride+x*4,rgba,pixels !== image.data);
    }
  }
  ctx.putImageData(output,0,0);
}

function linearAxis(span, length) {
  const first = new Int32Array(length), next = new Int32Array(length), frac = new Float64Array(length);
  for (let i = 0; i < length; i++) {
    const position = Math.max(0,Math.min(span-1,(i+0.5)*span/length-0.5));
    first[i] = Math.floor(position);
    next[i] = Math.min(span-1,first[i]+1);
    frac[i] = position-first[i];
  }
  return {first,next,frac};
}

export function enlargeSmallCard(source,target) {
  const img = source.getContext('2d', {willReadFrequently:true}).getImageData(0,0,source.width,source.height);
  const pixels = premultiplied(img);
  const xs = linearAxis(source.width,target.width), ys = linearAxis(source.height,target.height);
  const ctx = target.getContext('2d', {willReadFrequently:true});
  const output = ctx.createImageData(target.width,target.height), rgba = new Float64Array(4);
  for (let y = 0; y < target.height; y++) {
    const row0 = ys.first[y]*source.width, row1 = ys.next[y]*source.width;
    const dy = ys.frac[y];
    for (let x = 0; x < target.width; x++) {
      const dx = xs.frac[x];
      const a = (row0+xs.first[x])*4, b = (row0+xs.next[x])*4;
      const c = (row1+xs.first[x])*4, d = (row1+xs.next[x])*4;
      for (let k = 0; k < 4; k++) {
        rgba[k] = (1-dy)*(pixels[a+k]+dx*(pixels[b+k]-pixels[a+k])) + dy*(pixels[c+k]+dx*(pixels[d+k]-pixels[c+k]));
      }
      store(output.data,(y*target.width+x)*4,rgba,pixels !== img.data);
    }
  }
  ctx.putImageData(output,0,0);
}
