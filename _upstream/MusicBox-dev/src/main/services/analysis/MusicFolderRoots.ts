/**
 * 「分析用曲库根目录」的唯一来源。
 *
 * 读的是主进程 SettingsController 写的那份 `<userData>\music-folders-settings.json`
 * （userData 已由 PortablePaths 指向便携数据根），而不是 ConfigManager 的启动快照 ——
 * ConfigManager 的 configs 是永久缓存、没有失效机制，用户刚添加的目录它看不见。
 *
 * 为什么在主进程解析、再把结果显式传给 Python，而不是让 Python 自己读 json：
 * 1. 便携模式下 userData 的真实位置只有 PortablePaths 知道（MUSICBOX_PORTABLE_DIR /
 *    portable.txt / exe 同级 MusicBoxData / 不可写回退系统默认），Python 猜不到；
 * 2. 「目录不存在 / 网络盘断开 / 不是目录」必须能写进 status.message 让用户看见，
 *    交给 Python 的静默 continue 只会再变成一次莫名的「曲库为空」；
 * 3. 路径去重与父子嵌套剔除在 Node 侧做，Python 只管「给定根目录 → 找文件」。
 */

import * as fs from 'fs';
import * as path from 'path';

export interface UnusableRoot {
    path: string;
    reason: string;
}

export interface MusicFolderRoots {
    /** 规范化、去重、已剔除「被父目录包含的子目录」的绝对路径 */
    roots: string[];
    /** 设置里写了但当前用不了（含原因），用于给用户具体提示 */
    missing: UnusableRoot[];
    /** 设置文件本身的读取结论 */
    source: 'ok' | 'no-file' | 'empty' | 'parse-error' | 'unreadable';
    /** 实际读取的设置文件路径（排障用） */
    settingsFile: string;
}

/** 去掉末尾分隔符：Windows 下 `D:\Music\` 与 `D:\Music` 是同一目录 */
function stripTrailingSep(dir: string): string {
    return dir.length > 1 ? dir.replace(/[\\/]+$/, '') : dir;
}

/** Windows 大小写不敏感的等价键 */
function rootKey(dir: string): string {
    return stripTrailingSep(path.resolve(dir)).replace(/\//g, '\\').toLowerCase();
}

/**
 * 从 music-folders-settings.json 读出可用于分析的曲库根目录。
 *
 * Args:
 *     settingsFile: 完整路径（`<userData>\music-folders-settings.json`）。
 *
 * Returns:
 *     规范化目录列表 + 不可用项 + 读取结论。纯函数，不抛异常。
 */
export function readMusicFolderRoots(settingsFile: string): MusicFolderRoots {
    let raw: string;
    try {
        raw = fs.readFileSync(settingsFile, 'utf8');
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return {
            roots: [],
            missing: [],
            source: code === 'ENOENT' ? 'no-file' : 'unreadable',
            settingsFile
        };
    }

    let folders: unknown;
    try {
        folders = (JSON.parse(raw) as {musicFolders?: unknown}).musicFolders;
    } catch {
        return {roots: [], missing: [], source: 'parse-error', settingsFile};
    }
    if (!Array.isArray(folders) || folders.length === 0) {
        return {roots: [], missing: [], source: 'empty', settingsFile};
    }

    // 1) 规范化 + 去重。相对路径直接丢弃：Python 的 cwd 是代码根，
    //    相对路径会被解释到安装目录里，扫出一堆无关文件。
    const seen = new Set<string>();
    const candidates: string[] = [];
    for (const item of folders) {
        if (typeof item !== 'string') continue;
        const trimmed = item.trim();
        if (!trimmed || !path.isAbsolute(trimmed)) continue;
        const normalized = stripTrailingSep(path.resolve(trimmed));
        const key = rootKey(normalized);
        if (seen.has(key)) continue;
        seen.add(key);
        candidates.push(normalized);
    }
    // 短路径优先，便于后面剔除「被父目录包含的子目录」
    candidates.sort((a, b) => a.length - b.length);

    // 2) 存在性 + 类型校验；网络盘断开时 statSync 会抛错，正好归入 missing
    const roots: string[] = [];
    const missing: UnusableRoot[] = [];
    for (const dir of candidates) {
        let stat: fs.Stats;
        try {
            stat = fs.statSync(dir);
        } catch {
            missing.push({path: dir, reason: '目录不存在或当前不可访问（网络盘未连接？）'});
            continue;
        }
        if (!stat.isDirectory()) {
            missing.push({path: dir, reason: '不是目录'});
            continue;
        }
        // 3) 父目录已经收了，子目录就跳过，避免同一首歌被扫两遍
        if (roots.some((parent) => rootKey(dir).startsWith(rootKey(parent) + '\\'))) continue;
        roots.push(dir);
    }

    return {
        roots,
        missing,
        source: roots.length > 0 ? 'ok' : 'empty',
        settingsFile
    };
}
