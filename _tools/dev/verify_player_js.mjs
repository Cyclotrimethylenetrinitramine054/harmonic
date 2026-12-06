/* 校验：浏览器端解码与相似度计算是否与 Python 侧一致。
 *
 * 用法：node _tools/verify_player_js.mjs
 * 输出前 5 首的 top-5 近邻，与 `analysis/radio.py` 的调试输出对照。
 */
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const code = fs.readFileSync(path.join(root, "player", "library.data.js"), "utf8");
const sandbox = { window: {} };
vm.createContext(sandbox);
vm.runInContext(code, sandbox);
const LIB = sandbox.window.LIBRARY;

const N = LIB.count, DIM = LIB.dim;
const bytes = Buffer.from(LIB.embeddings, "base64");

function f16ToF32(h) {
  const s = (h & 0x8000) >> 15, e = (h & 0x7c00) >> 10, f = h & 0x03ff;
  if (e === 0) return (s ? -1 : 1) * 2 ** -14 * (f / 1024);
  if (e === 0x1f) return f ? NaN : (s ? -Infinity : Infinity);
  return (s ? -1 : 1) * 2 ** (e - 15) * (1 + f / 1024);
}

const halves = new Uint16Array(bytes.buffer, bytes.byteOffset, N * DIM);
const EMB = new Float32Array(N * DIM);
for (let i = 0; i < N * DIM; i++) EMB[i] = f16ToF32(halves[i]);

for (let i = 0; i < N; i++) {
  let sum = 0;
  for (let d = 0; d < DIM; d++) sum += EMB[i * DIM + d] ** 2;
  const inv = sum > 1e-12 ? 1 / Math.sqrt(sum) : 0;
  for (let d = 0; d < DIM; d++) EMB[i * DIM + d] *= inv;
}

function cos(i, j) {
  let s = 0;
  for (let d = 0; d < DIM; d++) s += EMB[i * DIM + d] * EMB[j * DIM + d];
  return s;
}

function norm(vec) {
  let s = 0;
  for (const v of vec) s += v * v;
  const inv = s > 1e-12 ? 1 / Math.sqrt(s) : 0;
  return vec.map((v) => v * inv);
}
function vecCos(a, b) {
  let s = 0;
  for (let k = 0; k < Math.min(a.length, b.length); k++) s += a[k] * b[k];
  return s;
}
const KEY_COMPAT = { 0: 1.0, 7: 0.8, 5: 0.8, 3: 0.5, 9: 0.5, 2: 0.3, 10: 0.3 };
const NOTES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const W = { emb: 1.0, style: 0.1, mood: 0.35, bpm: 0.15, key: 0.05 };

const tracks = LIB.tracks.map((t) => ({
  name: t.n,
  bpm: t.bpm,
  keyIndex: Math.max(0, NOTES.indexOf((t.key || "").split(" ")[0])),
  emo: norm(t.emo), sty: norm(t.sty),
}));

function bpmSim(a, b) {
  if (!a || !b) return 0.5;
  const r = Math.abs(Math.log2(a / b));
  return Math.exp(-Math.abs(r - Math.round(r)) / 0.06);
}
function keySim(a, b) {
  const diff = (((b - a) % 12) + 12) % 12;
  return KEY_COMPAT[diff] ?? 0;
}

const probes = [0, 1, 2, 3, 4];
for (const i of probes) {
  const scored = [];
  for (let j = 0; j < N; j++) {
    if (j === i) continue;
    const s =
      W.emb * cos(i, j) +
      W.style * vecCos(tracks[i].sty, tracks[j].sty) +
      W.mood * vecCos(tracks[i].emo, tracks[j].emo) +
      W.bpm * bpmSim(tracks[i].bpm, tracks[j].bpm) +
      W.key * keySim(tracks[i].keyIndex, tracks[j].keyIndex);
    scored.push([j, s]);
  }
  scored.sort((a, b) => b[1] - a[1]);
  console.log(`\n种子 ${tracks[i].name.slice(0, 34)}`);
  for (const [j, s] of scored.slice(0, 5)) {
    console.log(`  ${s.toFixed(3)}  ${tracks[j].name.slice(0, 46)}`);
  }
}

const meta = { count: N, dim: DIM, model: LIB.model, generatedAt: LIB.generatedAt };
console.log("\n元信息:", JSON.stringify(meta));
