/**
 * 收藏（红心）曲目存储：数据源保持在渲染端 localStorage 的 `favoriteTrackPaths`（按 filePath 存），
 * 供 Player 红心按钮与 Agent 桥命令（library.setFavorite）共用，避免两处各写一份缓存。
 */

import {cacheManager} from '@/shared/cache';

export const FAVORITES_CACHE_KEY = 'favoriteTrackPaths';

export interface FavoriteSetResult {
    favorite: boolean;
    count: number;
}

type FavoriteChangeListener = () => void;

export class FavoriteTracksStore {
    private readonly listeners = new Set<FavoriteChangeListener>();

    /** 读取全部收藏路径（去重、过滤非法项、保持写入顺序） */
    getPaths(): string[] {
        try {
            const cached = cacheManager.getLocalCache<unknown>(FAVORITES_CACHE_KEY);
            if (!Array.isArray(cached)) return [];
            const seen = new Set<string>();
            const paths: string[] = [];
            for (const item of cached) {
                if (typeof item !== 'string' || item.trim().length === 0) continue;
                if (seen.has(item)) continue;
                seen.add(item);
                paths.push(item);
            }
            return paths;
        } catch (error) {
            console.warn('⚠️ FavoriteTracksStore: 读取收藏缓存失败:', error);
            return [];
        }
    }

    isFavorite(filePath: string): boolean {
        if (!filePath) return false;
        return this.getPaths().includes(filePath);
    }

    /** 设置收藏状态（幂等：重复设置同值不重写缓存、不通知）；返回实际状态与收藏总数 */
    setFavorite(filePath: string, favorite: boolean): FavoriteSetResult {
        const key = typeof filePath === 'string' ? filePath : '';
        const current = this.getPaths();
        if (!key) {
            return {favorite: false, count: current.length};
        }
        const has = current.includes(key);
        const next = favorite
            ? (has ? current : [...current, key])
            : current.filter((item) => item !== key);
        const changed = favorite !== has;
        if (changed) {
            cacheManager.setLocalCache(FAVORITES_CACHE_KEY, next);
            this.notify();
        }
        return {favorite: next.includes(key), count: next.length};
    }

    toggle(filePath: string): FavoriteSetResult {
        return this.setFavorite(filePath, !this.isFavorite(filePath));
    }

    subscribe(listener: FavoriteChangeListener): () => void {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }

    private notify(): void {
        for (const listener of Array.from(this.listeners)) {
            try {
                listener();
            } catch (error) {
                console.warn('⚠️ FavoriteTracksStore: 收藏变化监听器执行失败:', error);
            }
        }
    }
}

export const favoriteTracksStore = new FavoriteTracksStore();
