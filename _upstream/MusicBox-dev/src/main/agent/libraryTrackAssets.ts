/**
 * 单曲详情（B2）封面/歌词载荷的归一化与截断（纯 Node，无 Electron 依赖）。
 *
 * 渲染端经 AgentBridge 返回的载荷不可直接信任：
 * - 封面只保留来源/本地路径/可服务 URL 等元信息，丢弃任何二进制或 blob:/data: 大字段；
 * - 歌词原文按 MAX_TRACK_LYRICS_CHARS 截断（渲染端先截一次，主进程再兜底一次），
 *   并给出 totalLength / truncated，避免超大歌词穿过桥或写进审计/工具结果。
 */

import type {
    TrackCoverInfo,
    TrackLyricsFormat,
    TrackLyricsInfo
} from './contracts';

/** 单曲详情返回的歌词原文最大长度（字符） */
export const MAX_TRACK_LYRICS_CHARS = 4000;

const MAX_URL_LENGTH = 2048;
const MAX_PATH_LENGTH = 4096;
const MAX_FIELD_LENGTH = 128;

const COVER_SOURCE_ALIASES: Readonly<Record<string, TrackCoverInfo['source']>> = {
    manual: 'manual',
    embedded: 'embedded',
    'embedded-cover': 'embedded',
    local: 'local',
    'local-cache': 'local',
    'local-file': 'local',
    network: 'network',
    api: 'network',
    blob: 'network',
    url: 'network'
};

const LYRICS_FORMATS: ReadonlySet<string> = new Set(['lrc', 'ttml', 'plain']);
const LRC_TIMESTAMP_RE = /\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/;
const TTML_TAG_RE = /<(?:\/)?(?:tt|ttml|body|div|p)(?:\s|>)/i;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalText(value: unknown, maxLength: number): string | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    return trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed;
}

function optionalSize(value: unknown): number | null {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
    return Math.floor(value);
}

/** 只允许 http(s):// 或 file://；blob:/data: 等渲染进程临时 URL 一律丢弃 */
export function safeCoverUrl(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > MAX_URL_LENGTH) return null;
    if (!/^(?:https?|file):\/\//i.test(trimmed)) return null;
    return trimmed;
}

/** 判定歌词格式：显式 lrc/ttml/plain 优先，否则按内容特征识别（默认 plain） */
export function detectLyricsFormat(value: unknown, content: string): TrackLyricsFormat {
    if (typeof value === 'string') {
        const normalized = value.trim().toLowerCase();
        if (LYRICS_FORMATS.has(normalized)) return normalized as TrackLyricsFormat;
    }
    if (TTML_TAG_RE.test(content)) return 'ttml';
    if (LRC_TIMESTAMP_RE.test(content)) return 'lrc';
    return 'plain';
}

/** 归一化渲染端返回的封面信息；无/非法返回 null */
export function normalizeTrackCover(raw: unknown): TrackCoverInfo | null {
    if (!isRecord(raw)) return null;
    const rawSource = typeof raw.source === 'string' ? raw.source.trim().toLowerCase() : '';
    let source = COVER_SOURCE_ALIASES[rawSource];
    if (!source) {
        // 有些调用链只给 type（embedded / local-file / blob / url），按类型兜底
        const rawType = typeof raw.type === 'string' ? raw.type.trim().toLowerCase() : '';
        source = COVER_SOURCE_ALIASES[rawType];
    }
    if (!source) return null;
    return {
        source,
        type: optionalText(raw.type, MAX_FIELD_LENGTH),
        filePath: optionalText(raw.filePath, MAX_PATH_LENGTH),
        url: safeCoverUrl(raw.url ?? raw.imageUrl),
        format: optionalText(raw.format, MAX_FIELD_LENGTH),
        mimeType: optionalText(raw.mimeType, MAX_FIELD_LENGTH),
        size: optionalSize(raw.size)
    };
}

/** 归一化渲染端返回的歌词信息并做最终截断；无内容返回 null */
export function normalizeTrackLyrics(raw: unknown): TrackLyricsInfo | null {
    if (!isRecord(raw)) return null;
    const rawContent = typeof raw.content === 'string'
        ? raw.content
        : (typeof raw.lrc === 'string' ? raw.lrc : '');
    if (rawContent.trim().length === 0) return null;

    const reportedTotal = optionalSize(raw.totalLength);
    const totalLength = reportedTotal !== null && reportedTotal >= rawContent.length
        ? reportedTotal
        : rawContent.length;
    const content = rawContent.length > MAX_TRACK_LYRICS_CHARS
        ? rawContent.slice(0, MAX_TRACK_LYRICS_CHARS)
        : rawContent;
    const truncated = raw.truncated === true || totalLength > content.length;
    return {
        source: optionalText(raw.source, MAX_FIELD_LENGTH) ?? 'unknown',
        format: detectLyricsFormat(raw.format, content),
        content,
        totalLength,
        truncated
    };
}

/** 归一化整包 {cover, lyrics}；任何非法结构都退回 null，不抛错 */
export function normalizeTrackAssets(raw: unknown): {
    cover: TrackCoverInfo | null;
    lyrics: TrackLyricsInfo | null;
} {
    if (!isRecord(raw)) {
        return {cover: null, lyrics: null};
    }
    return {
        cover: normalizeTrackCover(raw.cover),
        lyrics: normalizeTrackLyrics(raw.lyrics)
    };
}
