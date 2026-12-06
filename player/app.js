/* 相似电台播放器原型
 *
 * 数据来自 library.data.js（window.LIBRARY）：曲目元数据 + float16 embedding。
 * 调度逻辑与 Python 侧 analysis/radio.py 保持一致，探索度可实时调。
 *
 * 为什么放在浏览器里：这一版的目的不是音质（独占 WASAPI 是后面的事），
 * 而是把"曲库 → 播放 → 电台选曲"这条体验链先跑通、可听、可调。
 */

(() => {
  "use strict";

  const LIB = window.LIBRARY;
  if (!LIB) { document.body.innerHTML = "<p style='padding:24px'>找不到 library.data.js</p>"; return; }

  /* ---------------- 权重（与 radio.py 对齐） ---------------- */
  const WEIGHTS = { emb: 1.00, style: 0.10, mood: 0.35, bpm: 0.15, key: 0.05 };
  const HISTORY_WINDOW = 20;
  const ARTIST_WINDOW = 5;
  const ARTIST_PENALTY = 0.15;
  const TITLE_PENALTY = 0.60;
  const ENERGY_GUARD = 0.25;
  const BPM_TAU = 0.06;
  const KEY_COMPAT = { 0: 1.0, 7: 0.8, 5: 0.8, 3: 0.5, 9: 0.5, 2: 0.3, 10: 0.3 };
  const NOTES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

  /* ---------------- 数据解码 ---------------- */
  function base64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  // IEEE 754 half → float
  function f16ToF32(h) {
    const s = (h & 0x8000) >> 15;
    const e = (h & 0x7c00) >> 10;
    const f = h & 0x03ff;
    if (e === 0) return (s ? -1 : 1) * Math.pow(2, -14) * (f / 1024);
    if (e === 0x1f) return f ? NaN : (s ? -Infinity : Infinity);
    return (s ? -1 : 1) * Math.pow(2, e - 15) * (1 + f / 1024);
  }

  const N = LIB.count;
  const DIM = LIB.dim;
  const bytes = base64ToBytes(LIB.embeddings);
  const halves = new Uint16Array(bytes.buffer, bytes.byteOffset, N * DIM);
  const EMB = new Float32Array(N * DIM);
  for (let i = 0; i < N * DIM; i++) EMB[i] = f16ToF32(halves[i]);

  // 逐首 L2 归一化，之后余弦 = 点积
  function normalizeRows(mat, n, dim) {
    for (let i = 0; i < n; i++) {
      let sum = 0;
      const off = i * dim;
      for (let d = 0; d < dim; d++) sum += mat[off + d] * mat[off + d];
      const inv = sum > 1e-12 ? 1 / Math.sqrt(sum) : 0;
      for (let d = 0; d < dim; d++) mat[off + d] *= inv;
    }
    return mat;
  }
  normalizeRows(EMB, N, DIM);

  function normalizeVec(vec) {
    let sum = 0;
    for (const v of vec) sum += v * v;
    const inv = sum > 1e-12 ? 1 / Math.sqrt(sum) : 0;
    return vec.map((v) => v * inv);
  }

  const tracks = LIB.tracks.map((t, i) => {
    const note = (t.key || "").split(" ")[0];
    let keyIndex = NOTES.indexOf(note);
    if (keyIndex < 0) keyIndex = 0;
    return {
      i,
      path: t.p,
      name: t.n,
      title: t.t,
      artist: t.a,
      mood: t.mood,
      style: t.style,
      bpm: t.bpm,
      key: t.key,
      keyIndex,
      valence: t.v,
      arousal: t.ar,
      emo: normalizeVec(t.emo && t.emo.length ? t.emo : new Array(LIB.emotions.length).fill(0)),
      sty: normalizeVec(t.sty && t.sty.length ? t.sty : new Array(LIB.styles.length).fill(0)),
      el: null,
    };
  });

  /* ---------------- 相似度 ---------------- */
  function cos(i, j) {
    const a = i * DIM, b = j * DIM;
    let s = 0;
    for (let d = 0; d < DIM; d++) s += EMB[a + d] * EMB[b + d];
    return s;
  }

  function vecCos(a, b) {
    let s = 0;
    const n = Math.min(a.length, b.length);
    for (let k = 0; k < n; k++) s += a[k] * b[k];
    return s;
  }

  function bpmSim(a, b) {
    if (!a || !b) return 0.5;
    const ratio = Math.abs(Math.log2(a / b));
    const frac = Math.abs(ratio - Math.round(ratio));
    return Math.exp(-frac / BPM_TAU);
  }

  function keySim(a, b) {
    const diff = (((b - a) % 12) + 12) % 12;
    return KEY_COMPAT[diff] ?? 0;
  }

  const simCache = new Map();
  function simTo(i) {
    if (simCache.has(i)) return simCache.get(i);
    const out = new Float32Array(N);
    const base = tracks[i];
    for (let j = 0; j < N; j++) {
      if (j === i) { out[j] = 1; continue; }
      const t = tracks[j];
      out[j] =
        WEIGHTS.emb * cos(i, j) +
        WEIGHTS.style * vecCos(base.sty, t.sty) +
        WEIGHTS.mood * vecCos(base.emo, t.emo) +
        WEIGHTS.bpm * bpmSim(base.bpm, t.bpm) +
        WEIGHTS.key * keySim(base.keyIndex, t.keyIndex);
    }
    simCache.set(i, out);
    return out;
  }

  /* ---------------- 电台选曲 ---------------- */
  function exploreParams(t) {
    const k = Math.max(2, Math.min(Math.round(4 + 36 * t), N - 1));
    const temp = 0.08 + 0.30 * t;
    return { k, temp };
  }

  function pickNext(currentIdx, history, explore) {
    const sims = simTo(currentIdx);
    const banned = new Set(history.slice(-HISTORY_WINDOW));
    banned.add(currentIdx);

    const order = Array.from({ length: N }, (_, i) => i)
      .filter((i) => !banned.has(i))
      .sort((a, b) => sims[b] - sims[a]);
    if (!order.length) return { index: currentIdx, score: 0 };

    const { k, temp } = exploreParams(explore);
    const pool = order.slice(0, k);

    // 候选池内归一化，让固定惩罚量与相似度量纲可比
    let lo = Infinity, hi = -Infinity;
    for (const i of pool) { const s = sims[i]; if (s < lo) lo = s; if (s > hi) hi = s; }
    const span = hi - lo;

    const recentArtists = new Set(
      history.slice(-ARTIST_WINDOW).map((i) => tracks[i].artist).filter(Boolean)
    );
    const usedTitles = new Set(history.map((i) => tracks[i].title));
    const curArousal = tracks[currentIdx].arousal;

    const scores = pool.map((i) => {
      const raw = span > 1e-9 ? (sims[i] - lo) / span : 1;
      let s = raw;
      if (tracks[i].artist && recentArtists.has(tracks[i].artist)) s -= ARTIST_PENALTY;
      if (usedTitles.has(tracks[i].title)) s -= TITLE_PENALTY;
      s -= ENERGY_GUARD * Math.abs(tracks[i].arousal - curArousal);
      return s;
    });

    const maxScore = Math.max(...scores);
    const probs = scores.map((s) => Math.exp((s - maxScore) / temp));
    const total = probs.reduce((a, b) => a + b, 0);
    let r = Math.random() * total;
    let chosen = pool[0];
    for (let p = 0; p < pool.length; p++) {
      r -= probs[p];
      if (r <= 0) { chosen = pool[p]; break; }
    }
    return { index: chosen, score: sims[chosen] };
  }

  function previewQueue(currentIdx, history, explore, count) {
    const out = [];
    const hist = history.slice();
    let cur = currentIdx;
    for (let n = 0; n < count; n++) {
      const { index, score } = pickNext(cur, hist, explore);
      out.push({ index, score });
      hist.push(index);
      cur = index;
    }
    return out;
  }

  /* ---------------- 状态 ---------------- */
  const STORE_KEY = "player-prototype-v1";
  const state = {
    mode: "radio",
    explore: 0.35,
    volume: 0.8,
    current: -1,
    history: [],
    orderIndex: 0,
    filter: "",
  };
  try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY) || "{}");
    Object.assign(state, saved);
    if (!["order", "shuffle", "radio"].includes(state.mode)) state.mode = "radio";
  } catch { /* 忽略损坏的本地状态 */ }

  function saveState() {
    localStorage.setItem(STORE_KEY, JSON.stringify({
      mode: state.mode, explore: state.explore, volume: state.volume,
      current: state.current, history: state.history, orderIndex: state.orderIndex,
    }));
  }

  /* ---------------- DOM ---------------- */
  const $ = (id) => document.getElementById(id);
  const audio = $("audio");
  const trackList = $("trackList");
  const queueList = $("queueList");
  const historyList = $("historyList");
  const search = $("search");
  const exploreEl = $("explore");
  const exploreVal = $("exploreVal");
  const exploreBox = $("exploreBox");
  const modeTag = $("modeTag");
  const MODE_LABEL = { order: "顺序", shuffle: "随机", radio: "相似电台" };

  function fmtTime(sec) {
    if (!isFinite(sec) || sec < 0) return "0:00";
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}:${String(s).padStart(2, "0")}`;
  }

  function renderLibrary() {
    const kw = state.filter.trim().toLowerCase();
    const rows = tracks.filter((t) => !kw ||
      t.name.toLowerCase().includes(kw) ||
      t.artist.toLowerCase().includes(kw) ||
      t.style.toLowerCase().includes(kw) ||
      t.mood.toLowerCase().includes(kw));

    $("libCount").textContent = `${rows.length} / ${tracks.length} 首`;
    trackList.innerHTML = "";
    const frag = document.createDocumentFragment();
    rows.forEach((t, n) => {
      const li = document.createElement("li");
      li.className = "track" + (t.i === state.current ? " playing" : "");
      li.innerHTML =
        `<span class="idx">${n + 1}</span>` +
        `<span class="name">${escapeHtml(t.name)}` +
        `<br><span class="meta">${escapeHtml(t.artist || "—")}</span></span>` +
        `<span class="meta">${escapeHtml(t.style)} · ${escapeHtml(t.mood)}</span>` +
        `<span class="bpm">${t.bpm ? Math.round(t.bpm) : "—"} bpm</span>`;
      li.addEventListener("click", () => playTrack(t.i, true));
      frag.appendChild(li);
    });
    trackList.appendChild(frag);
  }

  function escapeHtml(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function renderNow() {
    const t = tracks[state.current];
    if (!t) return;
    $("nowTitle").textContent = t.name;
    $("nowMeta").innerHTML =
      `${escapeHtml(t.artist || "—")} · ${escapeHtml(t.style)} · ` +
      `${escapeHtml(t.mood)} · ${t.bpm ? Math.round(t.bpm) : "?"} BPM · ${escapeHtml(t.key)}`;
    modeTag.textContent = MODE_LABEL[state.mode];
    // 只在曲目真的变了时才换源，否则切模式会把正在播的歌打断重播
    if (audio.dataset.trackIndex !== String(t.i)) {
      audio.src = t.path;
      audio.dataset.trackIndex = String(t.i);
    }
    audio.volume = state.volume;
    renderLibrary();
  }

  /* 预取下一首：浏览器里做不到真正 gapless，但先把数据拉下来能少一次等待 */
  let prefetchEl = null;
  function prefetchTrack(index) {
    const t = tracks[index];
    if (!t) return;
    if (!prefetchEl) {
      prefetchEl = new Audio();
      prefetchEl.preload = "auto";
    }
    if (prefetchEl.src !== t.path) prefetchEl.src = t.path;
  }

  function renderQueue() {
    queueList.innerHTML = "";
    if (state.mode !== "radio") {
      $("queueHint").textContent = state.mode === "order" ? "按列表顺序" : "随机抽取";
      return;
    }
    if (state.current < 0) { $("queueHint").textContent = ""; return; }
    const preview = previewQueue(state.current, state.history, state.explore, 5);
    if (preview.length) prefetchTrack(preview[0].index);
    $("queueHint").textContent = `探索度 ${state.explore.toFixed(2)} · top-${exploreParams(state.explore).k}`;
    const frag = document.createDocumentFragment();
    preview.forEach(({ index, score }, n) => {
      const t = tracks[index];
      const li = document.createElement("li");
      li.innerHTML = `<span class="idx">${n + 1}</span>` +
        `<span class="q-name">${escapeHtml(t.name)}` +
        `<br><small class="muted">${escapeHtml(t.style)} · ${t.bpm ? Math.round(t.bpm) : "?"}bpm</small></span>` +
        `<span class="q-score">${score.toFixed(2)}</span>`;
      li.addEventListener("click", () => playTrack(index, true));
      frag.appendChild(li);
    });
    queueList.appendChild(frag);
  }

  function renderHistory() {
    historyList.innerHTML = "";
    const recent = state.history.slice(-8).reverse();
    const frag = document.createDocumentFragment();
    for (const i of recent) {
      const t = tracks[i];
      const li = document.createElement("li");
      li.innerHTML = `<span class="idx"></span><span class="q-name">${escapeHtml(t.name)}</span><span></span>`;
      li.addEventListener("click", () => playTrack(i, true));
      frag.appendChild(li);
    }
    historyList.appendChild(frag);
  }

  /* ---------------- 播放 ---------------- */
  function playTrack(index, userInitiated = false) {
    if (index < 0 || index >= N) return;
    if (state.current >= 0 && state.current !== index) state.history.push(state.current);
    if (state.history.length > 200) state.history = state.history.slice(-200);
    state.current = index;
    if (state.mode === "order") state.orderIndex = index;
    renderNow();
    renderQueue();
    renderHistory();
    saveState();
    audio.play().catch(() => { /* 浏览器可能要求用户手势，失败就等用户点播放 */ });
    $("playBtn").textContent = "❚❚";
  }

  function nextTrack(auto = false) {
    if (state.current < 0) {
      playTrack(pickStartIndex(), true);
      return;
    }
    if (state.mode === "order") {
      playTrack((state.current + 1) % N, auto);
    } else if (state.mode === "shuffle") {
      playTrack(Math.floor(Math.random() * N), auto);
    } else {
      const { index } = pickNext(state.current, state.history, state.explore);
      playTrack(index, auto);
    }
  }

  function prevTrack() {
    if (state.current <= 0) return;
    if (state.history.length) {
      const prev = state.history.pop();
      state.current = prev;
      renderNow(); renderQueue(); renderHistory(); saveState();
      audio.play().catch(() => {});
    }
  }

  function pickStartIndex() {
    return state.current >= 0 ? state.current : Math.floor(Math.random() * N);
  }

  /* ---------------- 事件 ---------------- */
  $("playBtn").addEventListener("click", () => {
    if (state.current < 0) { playTrack(pickStartIndex(), true); return; }
    if (audio.paused) { audio.play().catch(() => {}); $("playBtn").textContent = "❚❚"; }
    else { audio.pause(); $("playBtn").textContent = "▶"; }
  });
  $("nextBtn").addEventListener("click", () => nextTrack(false));
  $("prevBtn").addEventListener("click", prevTrack);

  audio.addEventListener("ended", () => nextTrack(true));
  audio.addEventListener("timeupdate", () => {
    if (!audio.duration) return;
    $("progress").value = String(Math.round((audio.currentTime / audio.duration) * 1000));
    $("curTime").textContent = fmtTime(audio.currentTime);
    $("durTime").textContent = fmtTime(audio.duration);
  });
  audio.addEventListener("pause", () => { $("playBtn").textContent = "▶"; });
  audio.addEventListener("play", () => { $("playBtn").textContent = "❚❚"; });

  $("progress").addEventListener("input", (e) => {
    if (audio.duration) audio.currentTime = (Number(e.target.value) / 1000) * audio.duration;
  });
  $("volume").addEventListener("input", (e) => {
    state.volume = Number(e.target.value);
    audio.volume = state.volume;
    saveState();
  });

  search.addEventListener("input", (e) => { state.filter = e.target.value; renderLibrary(); });

  exploreEl.addEventListener("input", (e) => {
    state.explore = Number(e.target.value);
    exploreVal.textContent = state.explore.toFixed(2);
    renderQueue();
    saveState();
  });

  document.querySelectorAll(".mode").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.mode = btn.dataset.mode;
      document.querySelectorAll(".mode").forEach((b) =>
        b.classList.toggle("active", b === btn));
      exploreBox.classList.toggle("hidden", state.mode !== "radio");
      renderNow();
      renderQueue();
      saveState();
    });
  });

  /* ---------------- 快捷键 ---------------- */
  document.addEventListener("keydown", (e) => {
    if (e.target instanceof HTMLInputElement) return;
    if (e.code === "Space") { e.preventDefault(); $("playBtn").click(); }
    else if (e.code === "ArrowRight") nextTrack(false);
    else if (e.code === "ArrowLeft") prevTrack();
  });

  /* ---------------- 启动 ---------------- */
  $("libInfo").textContent =
    `${LIB.count} 首 · ${LIB.dim} 维 · ${LIB.model} · ${LIB.generatedAt}`;
  exploreEl.value = String(state.explore);
  exploreVal.textContent = state.explore.toFixed(2);
  $("volume").value = String(state.volume);
  document.querySelectorAll(".mode").forEach((b) => {
    const on = b.dataset.mode === state.mode;
    b.classList.toggle("active", on);
  });
  exploreBox.classList.toggle("hidden", state.mode !== "radio");

  renderLibrary();
  if (state.current >= 0 && state.current < N) {
    const t = tracks[state.current];
    $("nowTitle").textContent = t.name;
    $("nowMeta").innerHTML =
      `${escapeHtml(t.artist || "—")} · ${escapeHtml(t.style)} · ${escapeHtml(t.mood)}`;
    audio.src = t.path;
    audio.dataset.trackIndex = String(t.i);
    audio.volume = state.volume;
    renderQueue();
    renderHistory();
  }
})();
