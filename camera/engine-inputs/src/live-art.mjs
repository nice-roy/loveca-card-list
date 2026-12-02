import {base64ToBytes} from './visual-features.mjs';

const regions = {standard:[.06,.22,.46,.52],other:[.06,.22,.46,.52]};
const dist=(a,b)=>Math.hypot(a.x-b.x,a.y-b.y);
const artPlans = new WeakMap();
const cellSize = 64;
const cardsPerBlock = 90;
const maxRowsPerCard = 256;
const descriptorBytes = 32;

// Only a reference point that has a close descriptor at a compatible position
// can survive compare(). Batch those necessary checks across nearby points from
// several cards. The final nearest and runner-up distances still use *all* query
// points, including those too far away to pass the position gate.
function buildArtPlan(cards, edge) {
  const blocks = [];
  for (let first = 0; first < cards.length; first += cardsPerBlock) {
    const blockCards = cards.slice(first, first + cardsPerBlock);
    const cells = new Map();
    for (const [cardIndex, card] of blockCards.entries()) {
      const set = card.sets.get(edge);
      for (let row = 0; row < set.count; row++) {
        const x = Math.floor(set.xy[2*row] / cellSize);
        const y = Math.floor(set.xy[2*row+1] / cellSize);
        const key = y * 16 + x; // All validated coordinates are in [0,1000].
        let list = cells.get(key);
        if (!list) cells.set(key, list = []);
        list.push(cardIndex * maxRowsPerCard + row);
      }
    }
    const groups = [];
    for (const [key, list] of cells) {
      const rows = Uint16Array.from(list);
      const bytes = new Uint8Array(rows.length * descriptorBytes);
      for (let i = 0; i < rows.length; i++) {
        const code = rows[i];
        const from = (code % maxRowsPerCard) * descriptorBytes;
        const source = blockCards[Math.floor(code / maxRowsPerCard)].sets.get(edge).bytes;
        bytes.set(source.subarray(from, from + descriptorBytes), i * descriptorBytes);
      }
      groups.push({key, rows, bytes});
    }
    blocks.push({groups, count: blockCards.length});
  }
  return blocks;
}

function nearbyDescriptors(key, query) {
  const left = (key % 16) * cellSize, top = Math.floor(key / 16) * cellSize;
  const result = new Uint8Array(query.bytes.length);
  let length = 0;
  for (let i = 0; i < query.xy.length; i += 2) {
    const x = query.xy[i], y = query.xy[i + 1];
    if (x < left - 58 || x > left + cellSize - 1 + 58 ||
        y < top - 71 || y > top + cellSize - 1 + 71) continue;
    const from = (i / 2) * descriptorBytes;
    result.set(query.bytes.subarray(from, from + descriptorBytes), length);
    length += descriptorBytes;
  }
  return result.subarray(0, length);
}

function eligibleArtRows(block, query, nearbyCache, fast) {
  const eligible = new Uint8Array(block.count * maxRowsPerCard);
  for (const group of block.groups) {
    let nearby = nearbyCache.get(group.key);
    if (!nearby) {
      nearby = nearbyDescriptors(group.key, query);
      nearbyCache.set(group.key, nearby);
    }
    if (!nearby.length) continue;
    // A one-row query has no runner-up. Keep every row in this cell as a
    // conservative bound and let the usual global nearest check decide.
    if (nearby.length === descriptorBytes) {
      for (const row of group.rows) eligible[row] = 1;
      continue;
    }
    // The existing exact matcher has a 64 KiB scratch page. With at most
    // 256 query descriptors, 1,024 reference rows fit including the output.
    for (let first = 0; first < group.rows.length; first += 1024) {
      const end = Math.min(first + 1024, group.rows.length);
      const triples = fast.match(group.bytes.subarray(first * descriptorBytes, end * descriptorBytes), nearby);
      for (let i = first; i < end; i++) {
        if (triples[(i - first)*3 + 1] <= 70) eligible[group.rows[i]] = 1;
      }
    }
  }
  return eligible;
}

export async function loadArtIndex(root,signal,entries,liveIds) {
  const response=await fetch(new URL('data/live-art-points.json',root),{signal,credentials:'same-origin',redirect:'error',cache:'no-store'});
  if(!response.ok)throw Error('イラストの特徴点を読み込めませんでした。');
  const data=await response.json(), cards=new Map(), byId=new Map(entries.map(r=>[r.cardId,r]));
  if(data.version!==1||!Array.isArray(data.cards)||!data.cards.length)throw Error('Invalid illustration index');
  const expected=new Set(liveIds);
  if(expected.size && data.cards.length<expected.size)throw Error('Invalid illustration catalog');
  for(const item of data.cards){
    if(typeof item.standard!=='boolean'||!Array.isArray(item.sets)||item.sets.length!==3)throw Error('Invalid illustration catalog entry');
    const ref=byId.get(item.id);
    if(!ref||cards.has(item.id)||!Array.isArray(item.sets))throw Error('Invalid illustration reference');
    const sets=new Map();
    for(const f of item.sets){
      const bytes=base64ToBytes(f.descriptors);
      if(![176,320,600].includes(f.edge)||!Number.isInteger(f.count)||f.count<0||!Array.isArray(f.xy)||f.xy.some(v=>!Number.isInteger(v)||v<0||v>1000)||f.count*32!==bytes.length||f.count*2!==f.xy.length||f.count>256||sets.has(f.edge))throw Error('Invalid illustration features');
      sets.set(f.edge,{bytes,xy:Uint16Array.from(f.xy),count:f.count});
    }
    cards.set(item.id,{ref,standard:item.standard,sets});
  }
  for(const id of expected)if(!cards.has(id))throw Error('Missing illustration reference');
  artPlans.set(cards, new Map());
  return cards;
}

function imageCorners(w,h){return [{x:0,y:0},{x:w-1,y:0},{x:w-1,y:h-1},{x:0,y:h-1}];}
function ordered(points){
  const cy=points.reduce((s,p)=>s+p.y,0)/4,cx=points.reduce((s,p)=>s+p.x,0)/4;
  const clockwise=points.sort((a,b)=>Math.atan2(a.y-cy,a.x-cx)-Math.atan2(b.y-cy,b.x-cx));
  let first=0;
  for(let i=1;i<4;i++)if(clockwise[i].x+clockwise[i].y<clockwise[first].x+clockwise[first].y)first=i;
  return [...clockwise.slice(first),...clockwise.slice(0,first)];
}
// A contour supplies an independent alignment when the whole-card homography
// cannot be estimated from the old, layout-heavy reference features.
function outline(cv,source){
  const list=[],own=a=>(list.push(a),a);
  try{
    const gray=own(new cv.Mat()),edges=own(new cv.Mat()),cs=own(new cv.MatVector()),hier=own(new cv.Mat());
    cv.cvtColor(source,gray,cv.COLOR_RGBA2GRAY);
    cv.GaussianBlur(gray,gray,new cv.Size(3,3),0); cv.Canny(gray,edges,28,94);
    cv.findContours(edges,cs,hier,cv.RETR_LIST,cv.CHAIN_APPROX_SIMPLE);
    let best=null,maxArea=0;
    for(let i=0;i<Math.min(5000,cs.size());i++){
      const c=cs.get(i),approx=new cv.Mat();
      try{
        const area=Math.abs(cv.contourArea(c));
        if(area<=maxArea||area<gray.cols*gray.rows*.055)continue;
        cv.approxPolyDP(c,approx,.025*cv.arcLength(c,true),true);
        if(approx.rows!==4||!cv.isContourConvex(approx))continue;
        const corners=ordered(Array.from({length:4},(_,p)=>({x:approx.data32S[2*p],y:approx.data32S[2*p+1]})));
        const aspect=(dist(corners[0],corners[1])+dist(corners[2],corners[3]))/(dist(corners[0],corners[3])+dist(corners[1],corners[2]));
        if(aspect<1.15||aspect>1.75)continue;
        best=corners;maxArea=area;
      }finally{approx.delete();c.delete();}
    }
    return best;
  }finally{for(const a of list.reverse())a.delete();}
}
function patchFeatures(cv,gray,roi){
  const list=[],own=a=>(list.push(a),a);
  try{
    const mask=own(cv.Mat.zeros(gray.rows,gray.cols,cv.CV_8UC1));
    const x=Math.ceil(roi[0]*gray.cols),y=Math.ceil(roi[1]*gray.rows);
    const right=Math.ceil(roi[2]*gray.cols),bottom=Math.ceil(roi[3]*gray.rows);
    for(let row=y;row<bottom;row++)mask.data.fill(255,row*gray.cols+x,row*gray.cols+right);
    const orb=own(new cv.ORB(160,1.2,8,9,0,2,0,31,6)),keypoints=own(new cv.KeyPointVector()),des=own(new cv.Mat());
    orb.detectAndCompute(gray,mask,keypoints,des);
    const xy=[];
    for(let i=0;i<keypoints.size();i++){
      const p=keypoints.get(i);xy.push(Math.round(p.pt.x/gray.cols*1000),Math.round(p.pt.y/gray.rows*1000));p.delete?.();
    }
    return {xy,bytes:Uint8Array.from(des.data)};
  }finally{for(const a of list.reverse())a.delete();}
}

// A distant card's thin outline breaks into separate edges. Estimate the table
// colour from the frame perimeter, then test an enclosed four-corner foreground
// component. This suggests a pose only; the illustration must still match.
function foregroundOutline(cv, rgba) {
  const width = rgba.cols, height = rgba.rows, pixels = rgba.data;
  const border = [[], [], []];
  function sample(x, y) {
    const at = 4 * (y * width + x);
    for (let c = 0; c < 3; c++) border[c].push(pixels[at + c]);
  }
  for (let i = 0; i < 24; i++) {
    const x = Math.round(i * (width - 1) / 23), y = Math.round(i * (height - 1) / 23);
    sample(x, 0); sample(x, height - 1); sample(0, y); sample(width - 1, y);
  }
  const background = border.map(channel => channel.sort((a, b) => a - b)[48]);
  const distances = new cv.Mat(height, width, cv.CV_8UC1), mask = new cv.Mat();
  const curves = new cv.MatVector(), hierarchy = new cv.Mat();
  try {
    const values = distances.data;
    for (let i = 0; i < values.length; i++) {
      const at = i * 4;
      values[i] = Math.max(Math.abs(pixels[at] - background[0]),
        Math.abs(pixels[at + 1] - background[1]), Math.abs(pixels[at + 2] - background[2]));
    }
    const threshold = cv.threshold(distances, mask, 0, 255, cv.THRESH_BINARY | cv.THRESH_OTSU);
    if (threshold < 20) return null;
    cv.findContours(mask, curves, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
    let winner = null, largest = width * height * .08;
    for (let i = 0; i < Math.min(1500, curves.size()); i++) {
      const contour = curves.get(i), hull = new cv.Mat(), polygon = new cv.Mat();
      try {
        const area = cv.contourArea(contour);
        if (area < largest || area > .93 * width * height) continue;
        cv.convexHull(contour, hull);
        cv.approxPolyDP(hull, polygon, cv.arcLength(hull, true) * .023, true);
        if (polygon.rows !== 4 || area < .84 * cv.contourArea(polygon)) continue;
        const corners = ordered(Array.from({length: 4}, (_, n) =>
          ({x: polygon.data32S[2 * n], y: polygon.data32S[2 * n + 1]})));
        const aspect = (dist(corners[0], corners[1]) + dist(corners[2], corners[3])) /
          (dist(corners[1], corners[2]) + dist(corners[3], corners[0]));
        if (aspect < 1.17 || aspect > 1.72) continue;
        winner = corners; largest = area;
      } finally { polygon.delete(); hull.delete(); contour.delete(); }
    }
    return winner;
  } finally { hierarchy.delete(); curves.delete(); mask.delete(); distances.delete(); }
}
function queryView(cv,src,corners,edge){
  const h=Math.round(edge*63/88),list=[],own=a=>(list.push(a),a);
  try{
    const from=own(cv.matFromArray(4,1,cv.CV_32FC2,corners.flatMap(p=>[p.x,p.y])));
    const to=own(cv.matFromArray(4,1,cv.CV_32FC2,imageCorners(edge,h).flatMap(p=>[p.x,p.y])));
    const matrix=own(cv.getPerspectiveTransform(from,to)),rgba=own(new cv.Mat()),gray=own(new cv.Mat());
    cv.warpPerspective(src,rgba,matrix,new cv.Size(edge,h),cv.INTER_LINEAR,cv.BORDER_CONSTANT,new cv.Scalar(255,255,255,255));
    cv.cvtColor(rgba,gray,cv.COLOR_RGBA2GRAY);
    // Match all artwork descriptors from the same physical area, regardless of edition layout.
    const common=patchFeatures(cv,gray,regions.standard);
    return {standard:common,other:common};
  }finally{for(const a of list.reverse())a.delete();}
}
// Older browsers may lack the optional raw-WebAssembly matcher. Compare a
// bounded set of candidate editions using the identical Hamming metric.
const pop16=Uint8Array.from({length:65536},(_,i)=>{
  let v=i,count=0;while(v){v&=v-1;count++;}return count;
});
function fallbackNearest(ref,query){
  const r=new Uint32Array(ref.buffer,ref.byteOffset,ref.byteLength/4);
  const q=new Uint32Array(query.buffer,query.byteOffset,query.byteLength/4);
  const matches=new Uint32Array(r.length/8*3);
  for(let i=0,at=0;i<r.length;i+=8,at+=3){
    // For accepted matches d<=70 and 70/.86<82. More distant pairs need
    // no exact distance; capping them at 85 preserves the acceptance test.
    let idx=0,best=85,second=85;
    for(let j=0;j<q.length;j+=8){
      let d=0;
      for(let k=0;k<8&&d<second;k++){
        const v=r[i+k]^q[j+k];d+=pop16[v&65535]+pop16[v>>>16];
      }
      if(d<best){second=best;best=d;idx=j/8;}else if(d<second)second=d;
    }
    matches[at]=idx;matches[at+1]=best;matches[at+2]=second;
  }
  return matches;
}
function compare(set,q,fast,eligible){
  if(!set||set.count<3||q.bytes.length<96)return null;
  let rows = null, referenceBytes = set.bytes;
  if (eligible) {
    let kept = 0;
    for (let i = 0; i < set.count; i++) kept += eligible[i];
    if (kept < 4) return null;
    if (kept < set.count) {
      rows = new Uint16Array(kept);
      referenceBytes = new Uint8Array(kept * descriptorBytes);
      for (let i = 0, at = 0; i < set.count; i++) {
        if (!eligible[i]) continue;
        rows[at] = i;
        referenceBytes.set(set.bytes.subarray(i*descriptorBytes, (i+1)*descriptorBytes), at*descriptorBytes);
        at++;
      }
    }
  }
  const triples=fast?fast.match(referenceBytes,q.bytes):fallbackNearest(referenceBytes,q.bytes);
  const matches=[];
  for(let k=0;k<triples.length/3;k++){
    const i=rows ? rows[k] : k;
    const qi=triples[3*k],d=triples[3*k+1],second=triples[3*k+2];
    if(d>70||d>49 && d>=.86*second)continue;
    const x=set.xy[2*i],y=set.xy[2*i+1],dx=q.xy[2*qi]-x,dy=q.xy[2*qi+1]-y;
    if(Math.abs(dx)>58||Math.abs(dy)>71)continue;
    matches.push({qi,x,y,d,dx,dy});
  }
  if(matches.length<3)return null;
  matches.sort((a,b)=>a.d-b.d);
  const used=new Set(),unique=matches.filter(m=>{if(used.has(m.qi))return false;used.add(m.qi);return true;});
  const median=key=>unique.map(m=>m[key]).sort((a,b)=>a-b)[Math.floor(unique.length/2)];
  const dx=median('dx'),dy=median('dy'),cells=new Set();let sum=0, count=0;
  for(const m of unique){
    if(Math.abs(m.dx-dx)>32||Math.abs(m.dy-dy)>43)continue;
    cells.add(Math.floor(m.x/60)+17*Math.floor(m.y/80));
    sum+=Math.max(.18,(84-m.d)/60);count++;
  }
  if(count<4||cells.size<2)return null;
  return {count,cells:cells.size,value:sum*Math.min(1,cells.size/3)};
}
function printedNumber(card) {
  return card.cardNumber.slice(0, card.cardNumber.lastIndexOf('-'));
}

function supportedArt(match) {
  return match && match.count >= 6 && match.cells >= 3 && match.value >= 4.1;
}

// Two strong matches on the same illustration may identify the song while
// leaving the finish uncertain. Keep both editions available in this case.
function resolveIllustrationFamily(candidates, ranked, verified, art) {
  const [leader, runner] = ranked;
  if (!supportedArt(leader)) return null;
  const family = printedNumber(leader.ref);
  const paired = supportedArt(runner) && printedNumber(runner.ref) === family &&
    leader.value < 1.32 * runner.value + 1.4 &&
    runner.value > 1.32 * (ranked.find(r => printedNumber(r.ref) !== family)?.value ?? 0) + 1.4;
  if (!paired && candidates[0]?.cardId !== leader.ref.cardId) return null;

  // Check the edition against an independently fitted whole-card layout.
  // A match to the shared picture alone cannot establish which foil it is.
  const fitted = verified.filter(v => printedNumber(v.reference) === family);
  const onlyFit = fitted.length === 1 ? fitted[0] : null;
  const fitArt = onlyFit && ranked.find(r => r.ref.cardId === onlyFit.reference.cardId);
  const competingLayout = fitArt && fitArt.cells >= 3 &&
    art.get(fitArt.ref.cardId).standard !== art.get(leader.ref.cardId).standard &&
    onlyFit.score >= Math.max(38, verified[0].score - 24);
  if (!paired && !competingLayout) return null;
  const first = competingLayout ? fitArt : leader;
  const second = first === leader ? runner : leader;
  const editions = [first, second].map(({ref}) => candidates.find(c => c.cardId === ref.cardId) ?? {
    cardId:ref.cardId, cardNumber:ref.cardNumber, evidence:'visual_similarity',
    similarityScore:null, ambiguity:'physical_version_unconfirmed'
  });
  const familyIds = new Set(editions.map(c => c.cardId));
  const list = [...editions, ...candidates.filter(c => !familyIds.has(c.cardId))].slice(0,3);
  if (list.length === candidates.length && list.every((c,i) => c.cardId === candidates[i].cardId)) return null;
  return {
    candidates:list.map((c,i) => ({...c,rank:i+1})),
    evidence:{family, wholeCardChoice:competingLayout ? first.ref.cardNumber : null}
  };
}

function choose(candidates, ranked){
  if(!ranked.length)return null;
  const best=ranked[0],runner=ranked[1];
  const uniqueSupport=best.count>=6&&best.cells>=3&&best.value>=4.1;
  if(!uniqueSupport)return null;
  const id=best.ref.cardId,head=candidates[0],oldEvidence=ranked.find(s=>s.ref.cardId===head?.cardId)?.value||0;
  if(head?.cardId===id)return null;
  if(best.value < 1.32*oldEvidence+1.4 || runner&&best.value<runner.value*1.12+.65)return null;
  const old=candidates.find(c=>c.cardId===id);
  // A decision that changes the first suggestion must keep the previous
  // suggestion selectable; the user still confirms all ambiguous editions.
  const added=old||{cardId:id,cardNumber:best.ref.cardNumber,evidence:'visual_similarity',similarityScore:null,ambiguity:'physical_version_unconfirmed'};
  const newList=[added,...candidates.filter(c=>c.cardId!==id)].slice(0,3);
  if(newList.length===1)return null;
  return newList.map((c,i)=>({...c,rank:i+1}));
}
export async function rankLiveArt({cv,source,art,top,verified,shortlist,candidates,allowedCardIds,fast,valid,yieldStep}){
  if(!art?.size)return null;
  if(top&&!art.has(top.reference.cardId)&&candidates[0]?.evidence==='visual_similarity')return null;
  if(!top&&!candidates.some(c=>art.has(c.cardId))&&source.width<source.height)return null;
  const deadline=fast?Infinity:performance.now()+500;
  const timeLimit=()=>performance.now()>=deadline;
  const defer=()=>({candidates:candidates.length===1?candidates.map(c=>({...c,evidence:'visual_fallback',similarityScore:null})):candidates,details:{changed:false,timeLimited:true,best:[]}});
  const priorityIds=new Set([...candidates.map(c=>c.cardId),...verified.map(v=>v.reference.cardId),...shortlist.map(s=>s.liveId)].filter(id=>art.has(id)));
  const available=fast?art.values():[...priorityIds].slice(0,40).map(id=>art.get(id));
  const pool=[...available].filter(r=>!allowedCardIds||allowedCardIds.has(r.ref.cardId));
  if(!pool.length)return null;
  const src=cv.imread(source);
  try{
    const alignments=[];
    const add=c=>{
      if(!c||!c.every(p=>Number.isFinite(p.x+p.y)))return;
      if(!alignments.some(a=>a.every((p,i)=>dist(p,c[i])<Math.max(3,source.width*.025))))alignments.push(c);
    };
    if(top&&art.has(top.reference.cardId))add(top.corners);
    add(outline(cv,src));
    if(!alignments.length && source.width>source.height)add(imageCorners(src.cols,src.rows));
    const scores=new Map();
    const originalPoses=alignments.length;
    for(let iPose=0;iPose<=originalPoses;iPose++){
      if(iPose===originalPoses){
        if(!fast || Math.max(src.cols,src.rows)>512 || [...scores.values()].some(s=>s.value>=9))break;
        await yieldStep();valid();
        add(foregroundOutline(cv,src));
      }
      const corners=alignments[iPose];
      if(!corners)break;
      const width=(dist(corners[0],corners[1])+dist(corners[2],corners[3]))/2;
      const edges=width>440?[320,600]:[176,320];
      for(const edge of edges){
        const query=queryView(cv,src,corners,edge);
        const plans = fast && !allowedCardIds && query.standard.bytes.length >= 96 ? artPlans.get(art) : null;
        let plan;
        if (plans) {
          plan = plans.get(edge);
          if (!plan) plans.set(edge, plan = buildArtPlan(pool, edge));
        }
        const nearbyCache = new Map();
        let eligible;
        for(let i=0;i<pool.length;i++){
          const withinBlock = i % cardsPerBlock;
          if (plan && withinBlock === 0) {
            eligible = eligibleArtRows(plan[Math.floor(i/cardsPerBlock)], query.standard, nearbyCache, fast);
          }
          const rows = eligible?.subarray(withinBlock*maxRowsPerCard,(withinBlock+1)*maxRowsPerCard);
          const card=pool[i],e=compare(card.sets.get(edge),query[card.standard?'standard':'other'],fast,rows);
          if(e && e.value>(scores.get(card.ref.cardId)?.value||0))scores.set(card.ref.cardId,{...e,ref:card.ref});
          if((fast && i%90===89)||(!fast && (i%4===3||timeLimit()))){await yieldStep();valid();if(timeLimit())return defer();}
        }
      }
    }
    const ranked=[...scores.values()].sort((a,b)=>b.value-a.value);
    const selected=choose(candidates,ranked);
    const sibling=resolveIllustrationFamily(selected??candidates,ranked,verified,art);
    const replacement=sibling?.candidates??selected;
    return {candidates:replacement??candidates,details:{editionOverride:sibling?.evidence??null,alignments:alignments.length,foregroundRecovery:alignments.length>originalPoses,winner:ranked[0]?.ref.cardNumber??null,changed:Boolean(replacement),best:ranked.slice(0,3).map(r=>[r.ref.cardNumber,r.count,r.cells,Math.round(r.value*10)/10])}};
  }finally{src.delete();}
}

// The public candidate set always obeys the selected products. A sibling version
// outside that scope is used only to test confidence in automatic preselection.
export function siblingsOutside(art,id,allowed){
  if(!allowed||!art.has(id))return [];
  const family=printedNumber(art.get(id).ref);
  return [...art.values()].filter(c=>!allowed.has(c.ref.cardId)&&printedNumber(c.ref)===family);
}
export async function confirmEdition({cv,source,art,head,within,outside,fast,valid,yieldStep}){
  const src=cv.imread(source);
  try{
    const stopAt=fast?Infinity:performance.now()+200;
    const target=art.get(head);
    const primaryCorners=within?.corners;
    if(!primaryCorners)return {certain:false,reason:'weak_alignment'};
    const alternatives=outside.map(s=>s.card);
    const group=[target,...alternatives];
    const scores=new Map();
    const poses=[];
    for(const c of [primaryCorners,...outside.map(s=>s.verified?.corners),outline(cv,src)]){
      if(c&&c.every(p=>Number.isFinite(p.x+p.y))&&!poses.some(a=>a.every((p,i)=>dist(p,c[i])<2)))poses.push(c);
    }
    for(const corners of poses){
      const width=(dist(corners[0],corners[1])+dist(corners[2],corners[3]))/2;
      for(const edge of (width>440?[320,600]:[176,320])){
        if(!fast){await yieldStep();valid();if(performance.now()>stopAt)return {certain:false,reason:"limited_edition_evidence"};}
        const q=queryView(cv,src,corners,edge);
        for(const card of group){
          const value=compare(card.sets.get(edge),q[card.standard?'standard':'other'],fast);
          if(value && value.value>(scores.get(card.ref.cardId)?.value||0))scores.set(card.ref.cardId,value);
        }
      }
    }
    const support=scores.get(head);
    const secondary=Math.max(0,...alternatives.map(c=>scores.get(c.ref.cardId)?.value||0));
    const certain=Boolean(support&&support.count>=12&&support.cells>=4 && support.value>1.4*secondary+8);
    return {certain,reason:certain?'independent_edition_support':'similar_edition_outside_scope'};
  }finally{src.delete();}
}
