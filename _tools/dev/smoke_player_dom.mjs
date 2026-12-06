/* 用极简 DOM 桩在 Node 里跑一遍 player/app.js，验证初始化与基本交互不抛异常。
 *
 * 这不是浏览器测试，只能抓运行时错误（空引用、类型错、事件绑定失败）。
 * 视觉与音频播放仍需人工在浏览器里看/听。
 *
 * 用法：node _tools/smoke_player_dom.mjs
 */
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");

/* ---------- 极简 DOM ---------- */
class El {
  constructor(id = "") {
    this.id = id;
    this.dataset = {};
    this.style = {};
    this.value = "";
    this.textContent = "";
    this._html = "";
    this.className = "";
    this.children = [];
    this.listeners = new Map();
    this.classList = {
      add: () => {}, remove: () => {}, toggle: () => {},
      contains: () => false,
    };
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  emit(type, evt = {}) {
    for (const fn of this.listeners.get(type) || []) fn({ target: this, ...evt });
  }
  set innerHTML(v) { this._html = v; this.children = []; }
  get innerHTML() { return this._html; }
  appendChild(child) {
    if (child.id === "fragment") { this.children.push(...child.children); return child; }
    this.children.push(child);
    return child;
  }
  getBoundingClientRect() { return { width: 100, height: 20 }; }
}

const registry = new Map();
const getEl = (id) => {
  if (!registry.has(id)) registry.set(id, new El(id));
  return registry.get(id);
};

const modeButtons = ["order", "shuffle", "radio"].map((mode) => {
  const b = new El();
  b.dataset = { mode };
  return b;
});

const document = {
  getElementById: getEl,
  querySelectorAll: (sel) => (sel === ".mode" ? modeButtons : []),
  createElement: () => new El(),
  createDocumentFragment: () => new El("fragment"),
  body: new El("body"),
  addEventListener: () => {},
};

class HTMLInputElement {}
class AudioStub {
  constructor() { this.preload = ""; this.src = ""; this.volume = 1; this.paused = true; }
  play() { return Promise.resolve(); }
  pause() {}
  addEventListener() {}
  set currentTime(v) { this._t = v; }
  get currentTime() { return this._t || 0; }
  get duration() { return 0; }
}

const store = new Map();
const localStorage = {
  getItem: (k) => store.get(k) ?? null,
  setItem: (k, v) => store.set(k, v),
  removeItem: (k) => store.delete(k),
};

/* ---------- 载入数据与脚本 ---------- */
const window = { LIBRARY: null };
const sandbox = {
  window, document, localStorage, atob, console, Math, JSON, Number, String, Array, Object,
  Float32Array, Uint8Array, Uint16Array, Set, Map, Infinity, NaN, isFinite, parseInt, HTMLInputElement, Audio: AudioStub,
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);

vm.runInContext(fs.readFileSync(path.join(root, "player", "library.data.js"), "utf8"), sandbox);
console.log("曲目数:", sandbox.window.LIBRARY.count);

vm.runInContext(fs.readFileSync(path.join(root, "player", "app.js"), "utf8"), sandbox);

/* ---------- 交互冒烟 ---------- */
const audio = getEl("audio");
audio.play = () => Promise.resolve();
audio.pause = () => {};
audio.duration = 200;
audio.currentTime = 0;
audio.paused = false;
const list = getEl("trackList");
console.log("曲库列表渲染条目:", list.children.length);

// 模拟点击第一首
const first = list.children[0];
first.emit("click");
console.log("点击第一首后 nowTitle:", getEl("nowTitle").textContent);

// 切模式
for (const b of modeButtons) b.emit("click");
console.log("切换模式后 modeTag:", getEl("modeTag").textContent);

// 拖探索度
const explore = getEl("explore");
explore.value = "0.8";
explore.emit("input");
console.log("探索度显示:", getEl("exploreVal").textContent);

// 下一首（电台模式）
getEl("nextBtn").emit("click");
console.log("下一首后 nowTitle:", getEl("nowTitle").textContent);
console.log("队列条目:", getEl("queueList").children.length);
console.log("历史条目:", getEl("historyList").children.length);
console.log("SMOKE OK");
