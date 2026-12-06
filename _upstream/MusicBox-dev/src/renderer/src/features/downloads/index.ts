/**
 * 下载源（设置页分区）对外出口。
 *
 * 使用方式：在渲染端组合根里调用一次即可，例如
 * `src/renderer/src/api/MusicBoxAPI.ts` 构造函数中：
 *     bindDownloadSourcesSettings();
 */

export {bindDownloadSourcesSettings} from './DownloadSourcesSettingsSection';
export type {
    DownloadDirectoryResult,
    DownloadMediaItem,
    DownloadMutationResult,
    DownloadResolveResult,
    DownloadResultBase,
    DownloadSaveResult,
    DownloadSearchResult,
    DownloadSourceInfo,
    DownloadSourcesListResult
} from './types';
