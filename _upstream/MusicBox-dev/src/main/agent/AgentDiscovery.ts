/**
 * Agent API 发现文件（纯 Node，<userData>/agent-api-info.json）。
 *
 * - 原子写 tmp + rename，内容不含令牌；
 * - 删除时只移除 pid 等于当前进程的文件，避免误删其它实例的发现信息。
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {LOOPBACK_HOST} from './AgentAuth';

export const AGENT_API_INFO_FILE = 'agent-api-info.json';

export interface AgentDiscoveryInfo {
    version: 1;
    pid: number;
    host: '127.0.0.1';
    port: number;
    mcpUrl: string;
    restBase: string;
    startedAt: string;
}

export function buildDiscoveryInfo(port: number, startedAt: Date, pid: number = process.pid): AgentDiscoveryInfo {
    const base = `http://${LOOPBACK_HOST}:${port}`;
    return {
        version: 1,
        pid,
        host: LOOPBACK_HOST,
        port,
        mcpUrl: `${base}/mcp`,
        restBase: `${base}/api/v1`,
        startedAt: startedAt.toISOString()
    };
}

export class AgentDiscovery {
    readonly filePath: string;

    constructor(userDataDir: string) {
        this.filePath = path.join(userDataDir, AGENT_API_INFO_FILE);
    }

    write(port: number, startedAt: Date = new Date()): AgentDiscoveryInfo {
        const info = buildDiscoveryInfo(port, startedAt);
        fs.mkdirSync(path.dirname(this.filePath), {recursive: true});
        const tmpPath = `${this.filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
        try {
            fs.writeFileSync(tmpPath, `${JSON.stringify(info, null, 2)}\n`, {encoding: 'utf8'});
            fs.renameSync(tmpPath, this.filePath);
        } catch (error) {
            try {
                fs.unlinkSync(tmpPath);
            } catch {
                /* 忽略清理失败 */
            }
            throw error;
        }
        return info;
    }

    read(): AgentDiscoveryInfo | null {
        try {
            const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as AgentDiscoveryInfo;
            if (!parsed || typeof parsed !== 'object' || typeof parsed.pid !== 'number') return null;
            return parsed;
        } catch {
            return null;
        }
    }

    /** 仅当发现文件中的 pid 等于当前进程时才删除 */
    removeIfOwned(): boolean {
        const info = this.read();
        if (!info || info.pid !== process.pid) return false;
        try {
            fs.unlinkSync(this.filePath);
            return true;
        } catch {
            return false;
        }
    }
}
