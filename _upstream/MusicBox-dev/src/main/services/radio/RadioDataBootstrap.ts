/**
 * 电台数据播种（首次运行把随包的只读快照搬进可写数据目录）
 *
 * 背景：打包后可变数据落在 `<exe>\MusicBoxData\data\radio`（便携目录），但首次运行时
 * 这个目录是空的，真正的数据在随包分发的只读快照 `<resources>\data\radio` 里。
 * 如果不播种，运行期就会一直读只读副本，而分析流水线把新数据写进便携目录 ——
 * 界面永远看不到新分析结果。
 *
 * 语义：
 * 1. **幂等**：目标目录已有 `radio.json` 就直接返回，不做任何复制；
 * 2. **不抛异常**：权限不足、磁盘满、文件被占用都只 `console.warn`，
 *    返回值告诉调用方「播种后是否可用」，绝不打断启动；
 * 3. **不覆盖用户标签**：`label-overrides.json` 是用户手改的标签，目标已存在时一律保留；
 * 4. `vectors.f32` 只有 350KB 量级，用 `fs.copyFileSync` 整拷即可，不需要手写流。
 *
 * 本文件刻意只依赖 fs/path（不 import electron / PortablePaths），
 * 既避免与 `PortablePaths` 形成耦合，也方便用普通 node 脚本单测。
 */

import * as fs from 'fs';
import * as path from 'path';

/** 播种时同步复制的内容；`overwrite` 为 false 表示目标已存在时保留目标 */
const SEED_FILES: ReadonlyArray<{name: string; overwrite: boolean}> = [
    {name: 'radio.json', overwrite: true},
    {name: 'vectors.f32', overwrite: true},
    // 用户手改的标签最宝贵，绝不用随包快照覆盖
    {name: 'label-overrides.json', overwrite: false}
];

/** `existsSync` 不会抛，但在某些只读卷上仍可能异常，这里统一兜住 */
function fileExists(filePath: string): boolean {
    try {
        return fs.existsSync(filePath);
    } catch {
        return false;
    }
}

function dirExists(dirPath: string): boolean {
    try {
        return fs.statSync(dirPath).isDirectory();
    } catch {
        return false;
    }
}

/**
 * 把随包快照播种到可写数据目录。
 *
 * @param radioDir   目标目录（便携目录，可写）；不存在时会递归创建
 * @param shippedDir 随包分发的只读快照目录，其下应有 `radio.json`
 * @returns 播种后数据目录是否可用（`radio.json` 存在且本次复制无失败）；
 *          已播种过时直接返回 `true`
 */
export function ensureRadioData(radioDir: string, shippedDir: string): boolean {
    if (!radioDir || !shippedDir) {
        console.warn(`⚠️ 电台数据播种参数不完整：radioDir=${radioDir} shippedDir=${shippedDir}`);
        return false;
    }

    const targetJson = path.join(radioDir, 'radio.json');
    // 幂等：已经有快照就什么都不做（分析产出的新数据也在这里，不能被随包快照盖掉）
    if (fileExists(targetJson)) return true;

    if (!dirExists(shippedDir)) {
        console.warn(`⚠️ 随包电台快照目录不存在，无法播种：${shippedDir}`);
        return false;
    }

    const shippedJson = path.join(shippedDir, 'radio.json');
    if (!fileExists(shippedJson)) {
        console.warn(`⚠️ 随包电台快照缺少 radio.json，无法播种：${shippedDir}`);
        return false;
    }

    try {
        fs.mkdirSync(radioDir, {recursive: true});
    } catch (error) {
        console.warn(`⚠️ 电台数据目录创建失败，无法播种：${radioDir}`, error);
        return false;
    }

    let copied = 0;
    let failed = 0;
    for (const item of SEED_FILES) {
        const source = path.join(shippedDir, item.name);
        const target = path.join(radioDir, item.name);
        if (!fileExists(source)) continue; // 随包没有的可选文件就跳过
        if (!item.overwrite && fileExists(target)) {
            console.log(`🛡️ 保留已有标签覆盖文件，不覆盖：${target}`);
            continue;
        }
        try {
            fs.copyFileSync(source, target);
            copied++;
        } catch (error) {
            failed++;
            console.warn(`⚠️ 电台数据复制失败：${source} → ${target}`, error);
        }
    }

    const ok = failed === 0 && fileExists(targetJson);
    if (ok && copied > 0) {
        console.log(`🌱 电台数据已播种：${shippedDir} → ${radioDir}（${copied} 个文件）`);
    }
    return ok;
}

/**
 * 定位随包分发的只读电台快照目录（含 `radio.json` 的那一层）。
 *
 * 打包后是 `<resources>\data\radio`；开发版 / 绿色版则从 appPath 与 cwd 逐级向上找
 * `data\radio`（与 `resolveRadioDataDir` 的兜底搜索同源）。找不到返回 `null`。
 */
export function resolveShippedRadioDir(appPath: string): string | null {
    const candidates: string[] = [];
    const push = (dir: string): void => {
        if (dir && !candidates.includes(dir)) candidates.push(dir);
    };

    // 打包后：<resources>\data\radio（node 环境下没有 resourcesPath，跳过）
    const resourcesPath = (process as NodeJS.Process & {resourcesPath?: string}).resourcesPath;
    if (typeof resourcesPath === 'string' && resourcesPath) {
        push(path.join(resourcesPath, 'data', 'radio'));
    }

    for (const start of [appPath, process.cwd()]) {
        if (!start) continue;
        let dir = path.resolve(start);
        for (let depth = 0; depth < 6; depth++) {
            push(path.join(dir, 'data', 'radio'));
            const parent = path.dirname(dir);
            if (parent === dir) break;
            dir = parent;
        }
    }

    for (const candidate of candidates) {
        if (fileExists(path.join(candidate, 'radio.json'))) return candidate;
    }
    return null;
}
