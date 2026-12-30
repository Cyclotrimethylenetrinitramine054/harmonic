/**
 * 曲目稳定内容 ID（contentId）的格式约定与纯 Node 实现。
 *
 * 格式：`sha256:<64 位小写十六进制>`，对文件全部原始字节做流式 SHA-256。
 * 不含路径/mtime/元数据，因此文件改 mtime、移动、重命名后内容 ID 不变；
 * 与既有 `fileId = md5(filePath + size + mtime)` 并存，不改动 fileId 语义。
 *
 * 本文件不依赖 electron，便于主进程与普通 Node 测试直接引用。
 */

import * as crypto from 'crypto';
import * as fs from 'fs';

export const CONTENT_ID_PREFIX = 'sha256:';

const CONTENT_ID_PATTERN = /^sha256:[0-9a-f]{64}$/;

/** 规范化 contentId：trim + 小写；格式非法返回 null（不抛异常）。 */
export function normalizeContentId(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const normalized = value.trim().toLowerCase();
    return CONTENT_ID_PATTERN.test(normalized) ? normalized : null;
}

/** 是否形如 contentId（`sha256:<64 位十六进制>`，忽略大小写与首尾空白）。 */
export function isContentId(value: unknown): value is string {
    return normalizeContentId(value) !== null;
}

/**
 * 流式计算本地文件的内容哈希。失败（文件不存在/不可读/目录等）时 reject，
 * 由调用方决定容错策略；不一次性把文件读进内存。
 */
export function computeFileContentId(filePath: string): Promise<string> {
    return new Promise<string>((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        const stream = fs.createReadStream(filePath);
        let settled = false;
        const fail = (error: unknown): void => {
            if (settled) return;
            settled = true;
            stream.destroy();
            reject(error);
        };
        stream.on('data', (chunk: string | Buffer) => {
            try {
                hash.update(chunk);
            } catch (error) {
                fail(error);
            }
        });
        stream.on('error', fail);
        stream.on('end', () => {
            if (settled) return;
            settled = true;
            try {
                resolve(`${CONTENT_ID_PREFIX}${hash.digest('hex')}`);
            } catch (error) {
                reject(error);
            }
        });
    });
}
