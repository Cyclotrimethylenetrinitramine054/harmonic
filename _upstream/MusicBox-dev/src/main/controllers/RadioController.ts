// 相似电台 IPC 控制器：把 SimilarityService 暴露给渲染进程

import {BaseController, Controller, IpcHandle} from '../decorators/IpcHandler';
import type {RadioNextOptions, RadioPick, RadioStatus, RadioTrack, SimilarityService} from '../services/radio/SimilarityService';

export interface RadioNextPayload {
    filePath: string;
    history?: string[];
    explore?: number;
}

@Controller('radio')
export class RadioController extends BaseController {
    private readonly similarity: SimilarityService;

    constructor(similarity: SimilarityService) {
        super();
        this.similarity = similarity;
    }

    @IpcHandle('radio:status')
    async status(): Promise<RadioStatus> {
        await this.similarity.load();
        return this.similarity.status;
    }

    @IpcHandle('radio:info')
    async info(filePath: string): Promise<RadioTrack | null> {
        await this.similarity.load();
        return this.similarity.info(filePath);
    }

    @IpcHandle('radio:similar')
    async similar(payload: {filePath: string; k?: number}): Promise<RadioPick[]> {
        await this.similarity.load();
        if (!payload || typeof payload.filePath !== 'string') return [];
        return this.similarity.similar(payload.filePath, payload.k ?? 20);
    }

    @IpcHandle('radio:next')
    async next(payload: RadioNextPayload): Promise<RadioPick | null> {
        await this.similarity.load();
        if (!payload || typeof payload.filePath !== 'string') return null;
        const options: RadioNextOptions = {
            history: Array.isArray(payload.history) ? payload.history : [],
            explore: typeof payload.explore === 'number' ? payload.explore : undefined
        };
        return this.similarity.next(payload.filePath, options);
    }

    @IpcHandle('radio:tracks')
    async tracks(): Promise<RadioTrack[]> {
        await this.similarity.load();
        return this.similarity.tracks;
    }

    /**
     * 生成电台模式的整条播放计划：从当前曲目出发，按相似度平滑游走、不重复。
     * 渲染端拿到后直接替换播放列表，队列面板就能显示真实顺序。
     */
    @IpcHandle('radio:playlist')
    async playlist(payload: {
        filePath: string;
        limit?: number;
        explore?: number;
        /** 只在给定曲目集合内重排（电台模式基于当前歌单） */
        pool?: string[];
    }): Promise<RadioPick[]> {
        await this.similarity.load();
        if (!payload || typeof payload.filePath !== 'string') return [];
        return this.similarity.buildChain(payload.filePath, {
            limit: typeof payload.limit === 'number' ? payload.limit : undefined,
            explore: typeof payload.explore === 'number' ? payload.explore : undefined,
            pool: Array.isArray(payload.pool) ? payload.pool : undefined
        });
    }
}
