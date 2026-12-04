/**
 * MindMove NNUE Trainer v2
 *
 * Usage:
 *   node scripts/train-nnue.mjs [pgn] [epochs] [out.bin] [--max-positions=N]
 *        [--sample-rate=0.5] [--batch=256] [--lr=0.001] [--fresh] [--force]
 *
 * What changed vs v1 (why v1 never improved):
 *   1. v1 trained every game on the STARTING position. v2 replays each game
 *      with chess.js and trains on real middlegame/endgame positions.
 *   2. Target is now from the side-to-move's point of view (v1 always used
 *      White's result, even when Black was to move).
 *   3. Gradient bug fixed: v1 divided the gradient by SCALE a second time
 *      (learning was ~400x too slow).
 *   4. Backprop now trains BOTH accumulators and the correct (mirrored)
 *      feature rows. v1 only updated one side, and the wrong rows for Black.
 *   5. Mini-batch Adam instead of one-sample SGD, with a held-out
 *      validation set and a "predict-the-mean" baseline so you can SEE
 *      whether the net is learning.
 *   6. Continues from the existing weights file (unless --fresh) and only
 *      overwrites it if validation error improved (unless --force).
 *
 * The .bin layout is unchanged (float32, same order and sizes as v1):
 *   L1w[256*768] (index i*768+fi), L1b[256], L2w[32*512], L2b[32], L3w[32], L3b[1]
 */

import { existsSync, readFileSync, writeFileSync, createReadStream } from 'fs';
import { createInterface } from 'readline';
import { fileURLToPath } from 'url';

// ── Architecture (must match the engine loader) ──────────────────────────────
export const INPUT_SIZE = 768;
export const L1_SIZE = 256;
export const L2_SIZE = 32;
// The engine (nnue.ts) quantizes activations by 64 and clips the integer value at 127,
// so in float terms every ClippedReLU clamps to [0, 127/64]. Training must use the SAME clip.
export const CRELU_MAX = 127 / 64;
const PIECE_IDX = { p: 0, n: 1, b: 2, r: 3, q: 4, k: 5 };
const L2_IN = L1_SIZE * 2;
export const TOTAL_FLOATS =
  L1_SIZE * INPUT_SIZE + L1_SIZE + L2_SIZE * L2_IN + L2_SIZE + L2_SIZE + 1;

// Feature index with colour flipped and board mirrored vertically
const MIRROR = new Uint16Array(INPUT_SIZE);
for (let fi = 0; fi < INPUT_SIZE; fi++) {
  const pt = Math.floor(fi / 128), rem = fi % 128;
  const color = Math.floor(rem / 64), sq = rem % 64;
  MIRROR[fi] = pt * 128 + (1 - color) * 64 + (7 - Math.floor(sq / 8)) * 8 + (sq % 8);
}

// ── Weights ──────────────────────────────────────────────────────────────────
// Internally L1 is stored transposed (L1t[fi*256 + i]) so the hot loops are
// contiguous in memory. It is converted back to the file layout on save.
function randn() {
  const u1 = Math.random() + 1e-10, u2 = Math.random();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}
function fillNormal(arr, std) { for (let i = 0; i < arr.length; i++) arr[i] = std * randn(); }

export function createWeights(Arr = Float32Array, init = true) {
  const w = {
    L1t: new Arr(INPUT_SIZE * L1_SIZE),
    L1b: new Arr(L1_SIZE),
    L2w: new Arr(L2_SIZE * L2_IN),
    L2b: new Arr(L2_SIZE),
    L3w: new Arr(L2_SIZE),
    L3b: new Arr(1),
  };
  if (init) {
    fillNormal(w.L1t, Math.sqrt(2 / INPUT_SIZE));
    fillNormal(w.L2w, Math.sqrt(2 / L2_IN));
    fillNormal(w.L3w, Math.sqrt(2 / L2_SIZE));
  }
  return w;
}
const PARAMS = ['L1t', 'L1b', 'L2w', 'L2b', 'L3w', 'L3b'];
function cloneWeights(w) {
  const c = {};
  for (const k of PARAMS) c[k] = w[k].slice();
  return c;
}

export function weightsToFlat(w) {
  const out = new Float32Array(TOTAL_FLOATS);
  for (let fi = 0; fi < INPUT_SIZE; fi++)
    for (let i = 0; i < L1_SIZE; i++) out[i * INPUT_SIZE + fi] = w.L1t[fi * L1_SIZE + i];
  let off = L1_SIZE * INPUT_SIZE;
  for (const k of ['L1b', 'L2w', 'L2b', 'L3w', 'L3b']) { out.set(w[k], off); off += w[k].length; }
  return out;
}
export function flatToWeights(flat) {
  const w = createWeights(Float32Array, false);
  for (let fi = 0; fi < INPUT_SIZE; fi++)
    for (let i = 0; i < L1_SIZE; i++) w.L1t[fi * L1_SIZE + i] = flat[i * INPUT_SIZE + fi];
  let off = L1_SIZE * INPUT_SIZE;
  for (const k of ['L1b', 'L2w', 'L2b', 'L3w', 'L3b']) {
    w[k].set(flat.subarray(off, off + w[k].length));
    off += w[k].length;
  }
  return w;
}
function loadWeightsFile(path) {
  if (!existsSync(path)) return null;
  const buf = readFileSync(path);
  if (buf.length !== TOTAL_FLOATS * 4) {
    console.log(`[NNUE] ${path} has ${buf.length} bytes, expected ${TOTAL_FLOATS * 4}. Ignoring it.`);
    return null;
  }
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  const flat = new Float32Array(ab);
  for (let i = 0; i < flat.length; i++) if (!Number.isFinite(flat[i])) return null;
  return flatToWeights(flat);
}

// ── Forward / backward ───────────────────────────────────────────────────────
const crelu = (x) => (x < 0 ? 0 : x > CRELU_MAX ? CRELU_MAX : x);

export function createWorkspace(Arr = Float32Array) {
  return {
    wAcc: new Arr(L1_SIZE), bAcc: new Arr(L1_SIZE),
    pre1: new Arr(L2_IN), l1: new Arr(L2_IN), dl1: new Arr(L2_IN),
    pre2: new Arr(L2_SIZE), l2: new Arr(L2_SIZE),
  };
}
export function createGrads(Arr = Float32Array) { return createWeights(Arr, false); }

/** Returns raw output o. Predicted win prob (side-to-move POV) = sigmoid(o); centipawns = o * 400. */
export function forward(w, ws, feats, off, n, stmBlack) {
  const { wAcc, bAcc, pre1, l1, pre2, l2 } = ws;
  wAcc.set(w.L1b); bAcc.set(w.L1b);
  const L1t = w.L1t;
  for (let k = 0; k < n; k++) {
    const fi = feats[off + k], mi = MIRROR[fi];
    const a = fi * L1_SIZE, b = mi * L1_SIZE;
    for (let i = 0; i < L1_SIZE; i++) { wAcc[i] += L1t[a + i]; bAcc[i] += L1t[b + i]; }
  }
  const stm = stmBlack ? bAcc : wAcc, opp = stmBlack ? wAcc : bAcc;
  for (let i = 0; i < L1_SIZE; i++) {
    pre1[i] = stm[i]; pre1[i + L1_SIZE] = opp[i];
    l1[i] = crelu(stm[i]); l1[i + L1_SIZE] = crelu(opp[i]);
  }
  const { L2w, L2b, L3w } = w;
  let o = w.L3b[0];
  for (let i = 0; i < L2_SIZE; i++) {
    let s = L2b[i];
    const base = i * L2_IN;
    for (let j = 0; j < L2_IN; j++) s += L2w[base + j] * l1[j];
    pre2[i] = s;
    l2[i] = crelu(s);
    o += L3w[i] * l2[i];
  }
  return o;
}

/** Accumulates d(loss)/d(params) into g, given dO = d(loss)/d(o). Call right after forward(). */
export function backward(w, g, ws, feats, off, n, stmBlack, dO) {
  const { pre1, l1, dl1, pre2, l2 } = ws;
  g.L3b[0] += dO;
  dl1.fill(0);
  const { L2w, L3w } = w;
  for (let i = 0; i < L2_SIZE; i++) {
    g.L3w[i] += dO * l2[i];
    if (pre2[i] <= 0 || pre2[i] >= CRELU_MAX) continue;
    const d = dO * L3w[i];
    g.L2b[i] += d;
    const base = i * L2_IN;
    for (let j = 0; j < L2_IN; j++) {
      g.L2w[base + j] += d * l1[j];
      dl1[j] += d * L2w[base + j];
    }
  }
  for (let j = 0; j < L2_IN; j++) if (pre1[j] <= 0 || pre1[j] >= CRELU_MAX) dl1[j] = 0;

  // dl1[0..255] is the grad of the side-to-move accumulator, [256..511] the opponent's.
  const dWo = stmBlack ? L1_SIZE : 0;  // offset of the WHITE accumulator's grad
  const dBo = stmBlack ? 0 : L1_SIZE;  // offset of the BLACK accumulator's grad
  for (let i = 0; i < L1_SIZE; i++) g.L1b[i] += dl1[dWo + i] + dl1[dBo + i];
  const gL1t = g.L1t;
  for (let k = 0; k < n; k++) {
    const fi = feats[off + k], mi = MIRROR[fi];
    const a = fi * L1_SIZE, b = mi * L1_SIZE;
    for (let i = 0; i < L1_SIZE; i++) { gL1t[a + i] += dl1[dWo + i]; gL1t[b + i] += dl1[dBo + i]; }
  }
}

// ── Adam ─────────────────────────────────────────────────────────────────────
function createAdam() {
  const m = {}, v = {};
  for (const k of PARAMS) {
    const len = k === 'L1t' ? INPUT_SIZE * L1_SIZE : k === 'L1b' ? L1_SIZE :
      k === 'L2w' ? L2_SIZE * L2_IN : k === 'L2b' ? L2_SIZE : k === 'L3w' ? L2_SIZE : 1;
    m[k] = new Float32Array(len); v[k] = new Float32Array(len);
  }
  return { m, v, t: 0 };
}
function adamStep(w, g, adam, lr, batchSize) {
  const b1 = 0.9, b2 = 0.999, eps = 1e-8;
  adam.t++;
  const c1 = 1 - Math.pow(b1, adam.t), c2 = 1 - Math.pow(b2, adam.t);
  const inv = 1 / batchSize;
  for (const k of PARAMS) {
    const p = w[k], gr = g[k], m = adam.m[k], v = adam.v[k];
    for (let i = 0; i < p.length; i++) {
      const gi = gr[i] * inv;
      m[i] = b1 * m[i] + (1 - b1) * gi;
      v[i] = b2 * v[i] + (1 - b2) * gi * gi;
      p[i] -= lr * (m[i] / c1) / (Math.sqrt(v[i] / c2) + eps);
      gr[i] = 0;
    }
  }
}

// ── Dataset ──────────────────────────────────────────────────────────────────
class Dataset {
  constructor(max) {
    this.max = max; this.n = 0;
    this.feats = new Uint16Array(max * 32);
    this.cnt = new Uint8Array(max);
    this.stmBlack = new Uint8Array(max);
    this.tgt = new Float32Array(max);
    this.isVal = new Uint8Array(max);
  }
  get full() { return this.n >= this.max; }
}

async function loadChess() {
  const mod = await import('chess.js');
  const Chess = mod.Chess || (mod.default && (mod.default.Chess || mod.default));
  if (!Chess) throw new Error('chess.js not found. Run `npm install` first.');
  return Chess;
}
const inCheck = (c) => (c.inCheck ? c.inCheck() : c.in_check());

async function* readPGN(filepath) {
  const rl = createInterface({ input: createReadStream(filepath), crlfDelay: Infinity });
  let headers = {}, moveText = '', hasMoves = false;
  const flush = function* () {
    if (hasMoves) yield { headers, moveText };
    headers = {}; moveText = ''; hasMoves = false;
  };
  for await (const raw of rl) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('[')) {
      if (hasMoves) yield* flush();
      const m = line.match(/^\[(\w+)\s+"(.*)"\]$/);
      if (m) headers[m[1]] = m[2];
    } else {
      moveText += ' ' + line;
      hasMoves = true;
    }
  }
  yield* flush();
}

function tokenizeMoves(text) {
  return text
    .replace(/\{[^}]*\}/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\$\d+/g, ' ')
    .replace(/\d+\.(\.\.)?/g, ' ')
    .replace(/[!?]+/g, '')
    .replace(/1-0|0-1|1\/2-1\/2|\*/g, ' ')
    .trim().split(/\s+/).filter(Boolean);
}

async function loadDataset(pgnFile, Chess, opts) {
  const ds = new Dataset(opts.maxPositions);
  let games = 0, usedGames = 0, skipped = 0;
  for await (const { headers, moveText } of readPGN(pgnFile)) {
    if (ds.full) break;
    games++;
    if (headers.FEN || (headers.Variant && headers.Variant !== 'Standard')) { skipped++; continue; }
    const r = headers.Result;
    const result = r === '1-0' ? 1 : r === '0-1' ? 0 : r === '1/2-1/2' ? 0.5 : null;
    if (result === null) { skipped++; continue; }
    const tokens = tokenizeMoves(moveText);
    if (tokens.length < 20) { skipped++; continue; }

    const chess = new Chess();
    const isVal = games % 20 === 0 ? 1 : 0; // split by GAME so no leakage
    let added = 0;
    for (let ply = 0; ply < tokens.length && !ds.full; ply++) {
      let mv = null;
      try { mv = chess.move(tokens[ply]); } catch { mv = null; }
      if (!mv) break;
      if (ply < opts.minPly) continue;                 // skip opening theory
      if (mv.captured || mv.promotion) continue;       // quiet positions only
      if (inCheck(chess)) continue;
      if (Math.random() > opts.sampleRate) continue;

      const board = chess.board();
      const i = ds.n;
      let c = 0;
      for (let rr = 0; rr < 8; rr++) for (let cc = 0; cc < 8; cc++) {
        const p = board[rr][cc];
        if (!p) continue;
        ds.feats[i * 32 + c++] = PIECE_IDX[p.type] * 128 + (p.color === 'w' ? 0 : 1) * 64 + rr * 8 + cc;
      }
      const black = chess.turn() === 'b';
      ds.cnt[i] = c;
      ds.stmBlack[i] = black ? 1 : 0;
      ds.tgt[i] = black ? 1 - result : result;          // side-to-move POV
      ds.isVal[i] = isVal;
      ds.n++; added++;
    }
    if (added) usedGames++;
    if (games % 500 === 0) process.stdout.write(`  read ${games} games, ${ds.n} positions\r`);
  }
  console.log(`  read ${games} games (${usedGames} usable, ${skipped} skipped) -> ${ds.n} positions`);
  return ds;
}

// ── Training ─────────────────────────────────────────────────────────────────
const sigmoid = (o) => 1 / (1 + Math.exp(-o));

function evalSet(w, ws, ds, idx) {
  let s = 0;
  for (let k = 0; k < idx.length; k++) {
    const i = idx[k];
    const p = sigmoid(forward(w, ws, ds.feats, i * 32, ds.cnt[i], ds.stmBlack[i]));
    const e = p - ds.tgt[i];
    s += e * e;
  }
  return s / Math.max(1, idx.length);
}

function parseArgs(argv) {
  const pos = [], flags = {};
  for (const a of argv) {
    if (a.startsWith('--')) { const [k, v] = a.slice(2).split('='); flags[k] = v === undefined ? true : v; }
    else pos.push(a);
  }
  return { pos, flags };
}

async function main() {
  const { pos, flags } = parseArgs(process.argv.slice(2));
  const pgnFile = pos[0] || 'games.pgn';
  const epochs = parseInt(pos[1] || '10');
  const outFile = pos[2] || 'public/weights.bin';
  const opts = {
    maxPositions: parseInt(flags['max-positions'] || '1000000'),
    sampleRate: parseFloat(flags['sample-rate'] || '0.5'),
    minPly: 8,
  };
  const batch = parseInt(flags.batch || '256');

  console.log(`[NNUE] pgn=${pgnFile} epochs=${epochs} out=${outFile}`);
  console.log(`[NNUE] network ${INPUT_SIZE} -> ${L1_SIZE}x2 -> ${L2_SIZE} -> 1`);

  const Chess = await loadChess();
  console.log('[NNUE] replaying games...');
  const ds = await loadDataset(pgnFile, Chess, opts);

  const trainIdx = [], valIdx = [];
  for (let i = 0; i < ds.n; i++) (ds.isVal[i] ? valIdx : trainIdx).push(i);
  if (trainIdx.length < 5000 || valIdx.length < 200) {
    console.error(`[NNUE] Not enough data (${trainIdx.length} train / ${valIdx.length} val positions). ` +
      'Check that games.pgn downloaded correctly (Lichess rate limit?). Aborting without touching weights.');
    process.exit(1);
  }
  const train = Uint32Array.from(trainIdx), val = Uint32Array.from(valIdx);

  // Baseline: always predict the average result. The net must beat this to have learned anything.
  let mean = 0; for (const i of trainIdx) mean += ds.tgt[i]; mean /= trainIdx.length;
  let base = 0; for (const i of valIdx) base += (ds.tgt[i] - mean) ** 2; base /= valIdx.length;
  console.log(`[NNUE] ${train.length} train / ${val.length} val positions | baseline val MSE (predict mean) = ${base.toFixed(5)}`);

  // Init: continue from existing weights unless --fresh
  let w = flags.fresh ? null : loadWeightsFile(outFile);
  const continuing = !!w;
  if (!w) w = createWeights();
  const ws = createWorkspace(), g = createGrads(), adam = createAdam();

  const before = evalSet(w, ws, ds, val);
  console.log(continuing
    ? `[NNUE] continuing from existing ${outFile} | val MSE before training = ${before.toFixed(5)}`
    : `[NNUE] starting from random init | val MSE = ${before.toFixed(5)}`);

  let lr = parseFloat(flags.lr || (continuing ? '0.0003' : '0.001'));
  let best = continuing ? before : Infinity;
  let bestW = continuing ? cloneWeights(w) : null;

  for (let epoch = 1; epoch <= epochs; epoch++) {
    for (let i = train.length - 1; i > 0; i--) {   // shuffle
      const j = Math.floor(Math.random() * (i + 1));
      const t = train[i]; train[i] = train[j]; train[j] = t;
    }
    let loss = 0, seen = 0;
    for (let s = 0; s < train.length; s += batch) {
      const e = Math.min(train.length, s + batch);
      for (let k = s; k < e; k++) {
        const i = train[k];
        const o = forward(w, ws, ds.feats, i * 32, ds.cnt[i], ds.stmBlack[i]);
        const p = sigmoid(o), err = p - ds.tgt[i];
        loss += err * err; seen++;
        backward(w, g, ws, ds.feats, i * 32, ds.cnt[i], ds.stmBlack[i], 2 * err * p * (1 - p));
      }
      adamStep(w, g, adam, lr, e - s);
    }
    const vm = evalSet(w, ws, ds, val);
    const tag = vm < best ? '  <- best' : '';
    console.log(`  epoch ${epoch}/${epochs} lr=${lr.toExponential(1)} | train MSE ${(loss / seen).toFixed(5)} | val MSE ${vm.toFixed(5)} (baseline ${base.toFixed(5)})${tag}`);
    if (vm < best) { best = vm; bestW = cloneWeights(w); }
    lr *= 0.85;
  }

  if (!bestW) { console.log('[NNUE] No usable result; weights not written.'); return; }
  const improved = !continuing || best < before;
  console.log(`[NNUE] best val MSE ${best.toFixed(5)} vs baseline ${base.toFixed(5)} -> ${best < base ? 'net has learned something' : 'NOT better than predicting the mean'}`);
  if (!improved && !flags.force) {
    console.log(`[NNUE] No improvement over existing weights (${before.toFixed(5)}). Keeping the old ${outFile}.`);
    return;
  }
  if (!(best < base) && !flags.force) {
    console.log('[NNUE] Refusing to write weights that are no better than predicting the mean. Use --force to override.');
    return;
  }
  const flat = weightsToFlat(bestW);
  writeFileSync(outFile, Buffer.from(flat.buffer));
  console.log(`[NNUE] Weights saved -> ${outFile} (${(flat.byteLength / 1024).toFixed(0)} KB)`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
