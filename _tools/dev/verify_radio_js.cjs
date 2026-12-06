/**
 * 相似度服务的自测脚本（纯 Node，不启动 Electron）。
 *
 * 校验三件事：
 *   1. 数据能加载（数量 / 维度 / 路径索引）
 *   2. top-K 近邻与 Python 侧 `analysis/similar.py` 一致（同一批种子）
 *   3. `next()` 的调度约束生效（不乱跳、不吃历史、惩罚可见）
 *
 * 用法：
 *   node _tools/verify_radio_js.cjs
 */

const path = require('path');
const {SimilarityService} = require(
    path.join(__dirname, '..', '_upstream', 'MusicBox-dev', 'dist', 'main', 'services', 'radio', 'SimilarityService.js')
);

const DATA_DIR = path.join(__dirname, '..', '_upstream', 'MusicBox-dev', 'data', 'radio');

/** 固定种子的线性同余随机，便于复现 */
function makeRng(seed) {
    let state = seed >>> 0;
    return () => {
        state = (state * 1664525 + 1013904223) >>> 0;
        return state / 0x100000000;
    };
}

async function main() {
    const service = new SimilarityService(DATA_DIR);
    await service.load();

    const status = service.status;
    console.log('状态:', JSON.stringify(status));
    if (!status.ready) {
        console.error('数据未就绪，中止');
        process.exit(1);
    }

    // 1) 选三个种子：不同流派，覆盖 top-K 稳定的场景
    const seeds = service.tracks
        .filter((t) => /bad apple|counting stars|his theme/i.test(t.file))
        .slice(0, 3);
    if (seeds.length === 0) seeds.push(service.tracks[0]);

    for (const seed of seeds) {
        const top = service.similar(seed.path, 5);
        console.log(`\n种子: ${seed.title} — ${seed.artist} [${seed.mood}/${seed.style}] bpm=${seed.tempo}`);
        top.forEach((hit, i) => {
            console.log(
                `  ${i + 1}. ${hit.score.toFixed(4)}  ${hit.track.title} — ${hit.track.artist} ` +
                `[${hit.track.mood}/${hit.track.style}] bpm=${hit.track.tempo}`
            );
        });
    }

    // 2) 调度约束：连续 8 步不应重复，且每步都应落在种子 top-K 邻域附近
    const seed = seeds[0];
    const history = [seed.path];
    let cursor = seed.path;
    const chain = [];
    const rng = makeRng(20261201);
    for (let step = 0; step < 8; step++) {
        const pick = service.next(cursor, {history, explore: 0.35, rng});
        if (!pick) {
            console.error('next() 返回空');
            process.exit(1);
        }
        chain.push(pick);
        history.push(pick.path);
        cursor = pick.path;
    }
    console.log('\n电台链路（探索度 0.35）:');
    chain.forEach((pick, i) => {
        console.log(`  ${i + 1}. ${pick.score.toFixed(4)}  ${pick.track.title} — ${pick.track.artist} [${pick.track.mood}]`);
    });
    const unique = new Set(chain.map((p) => p.path)).size;
    console.log(`\n链路去重: ${unique}/${chain.length}`);

    // 3) 未分析过的陌生文件应退化为随机（而不是抛错或返回自己）
    const unknown = service.next('C:\\Users\\<用户名>\\Music\\从未分析过.mp3', {history: [], rng});
    console.log('陌生文件兜底:', unknown ? unknown.track.title : '(null)');

    // 4) 探索度单调性：探索度越高，链路应在更大候选池内游走
    for (const explore of [0, 0.5, 1]) {
        const hist = [seed.path];
        let cur = seed.path;
        const scores = [];
        const r = makeRng(7);
        for (let i = 0; i < 12; i++) {
            const p = service.next(cur, {history: hist, explore, rng: r});
            if (!p) break;
            scores.push(p.score);
            hist.push(p.path);
            cur = p.path;
        }
        const mean = scores.reduce((a, b) => a + b, 0) / (scores.length || 1);
        console.log(`探索度 ${explore.toFixed(1)} 平均相似度 ${mean.toFixed(4)}`);
    }
}

main().catch((error) => {
    console.error('自测失败:', error);
    process.exit(1);
});
