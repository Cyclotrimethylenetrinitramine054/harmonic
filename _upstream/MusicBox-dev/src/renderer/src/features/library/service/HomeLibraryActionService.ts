import type {Track} from "@api/types/library";
import {mediaFileDialogService} from "@/features/media/service";
import {appFileImportActionService, settingsShellService} from "@/features/appShell/service";
import {
    countNewTracks,
    requestAutoAnalysisAfterLibraryChange
} from "@/features/radio/autoAnalysis";
import {libraryService} from "./LibraryService";

export interface HomeLibraryActionResult {
    changed: boolean;
    tracks: Track[];
    /** 用户在目录选择框里主动取消：既不是成功也不是失败，调用方不应提示 */
    cancelled?: boolean;
    /** 目录读取 / 扫描 / 解析失败：调用方应给出错误提示 */
    failed?: boolean;
    /** 本次操作实际新增的曲目数（按操作前后曲库对比；读不到操作前快照时省略） */
    added?: number;
    /** 刷新曲库：没有任何已登记的音乐文件夹 */
    noFolders?: boolean;
    /** 刷新曲库：扫描失败的目录数（部分失败时仍有 changed=true） */
    failedFolders?: number;
}

export class HomeLibraryActionService {
    async loadTracks(): Promise<Track[]> {
        return await libraryService.getTracks();
    }

    /** 读取曲库快照；失败返回 null（调用方据此跳过「新增曲目」判断，避免把整个曲库误判成新增） */
    private async readTracksSnapshot(): Promise<Track[] | null> {
        try {
            return await libraryService.getTracks();
        } catch (error) {
            console.warn('⚠️ 读取曲库曲目快照失败:', error);
            return null;
        }
    }

    /**
     * 选择目录并扫描：区分「取消」「失败」「成功」三种结果。
     *
     * 以前取消和失败都只是 `changed: false`，调用方无法给出准确反馈，
     * 因此新增 `cancelled` / `failed` 两个标记（`changed` / `tracks` 保持不变）。
     */
    async scanSelectedFolder(): Promise<HomeLibraryActionResult> {
        const directory = await mediaFileDialogService.openDirectory();
        if (!directory) {
            // 用户主动取消选择目录
            return {changed: false, tracks: [], cancelled: true};
        }

        const beforeTracks = await this.readTracksSnapshot();
        const success = await libraryService.scanDirectory(directory);
        if (!success) {
            // 扫描返回 false：目录读取或元数据解析出错
            return {changed: false, tracks: [], failed: true};
        }

        // 扫描成功 ≠ 已登记为「曲库目录」：library:scanDirectory 只写音乐库缓存，
        // 从不写主进程的 music-folders-settings.json。不补这一步，设置页看不到该目录，
        // 「分析曲库」也拿不到根目录（AnalysisRunner 读的正是这个文件）。
        try {
            const registered = await settingsShellService.addMusicFolder(directory);
            if (!registered.success) {
                console.warn('⚠️ 曲库目录登记失败:', registered.error);
            }
        } catch (error) {
            console.warn('⚠️ 曲库目录登记异常:', error);
        }

        const tracks = await libraryService.getTracks();
        const added = beforeTracks ? countNewTracks(beforeTracks, tracks) : undefined;
        if (beforeTracks) {
            // 只有确实新增了歌曲才安排自动分析（设置关闭 / 无新增时内部直接返回）
            requestAutoAnalysisAfterLibraryChange(beforeTracks, tracks);
        }
        return {
            changed: true,
            tracks,
            failed: false,
            ...(typeof added === 'number' ? {added} : {})
        };
    }

    /**
     * 刷新曲库：重新扫描当前已登记的全部音乐文件夹（主进程 music-folders-settings.json）。
     *
     * - 没有登记目录：返回 noFolders=true；
     * - 所有目录都扫描失败：返回 failed=true；
     * - 至少一个成功：返回最新曲目列表与新增数量，并按新增情况触发自动分析。
     */
    async refreshLibrary(): Promise<HomeLibraryActionResult> {
        let folders: string[];
        try {
            const listed = await settingsShellService.getMusicFolders();
            folders = Array.isArray(listed)
                ? listed.filter((folder): folder is string => typeof folder === 'string' && folder.trim().length > 0)
                : [];
        } catch (error) {
            console.warn('⚠️ 读取已登记的音乐文件夹失败:', error);
            return {changed: false, tracks: [], failed: true};
        }

        if (folders.length === 0) {
            return {changed: false, tracks: [], noFolders: true};
        }

        const beforeTracks = await this.readTracksSnapshot();
        let succeeded = 0;
        let failedFolders = 0;
        // 顺序扫描：避免多个目录同时写曲库缓存互相覆盖，失败也继续扫下一个
        for (const folder of folders) {
            try {
                const success = await libraryService.scanDirectory(folder);
                if (success) {
                    succeeded++;
                } else {
                    failedFolders++;
                }
            } catch (error) {
                failedFolders++;
                console.warn(`⚠️ 刷新曲库：扫描目录失败（${folder}）:`, error);
            }
        }

        if (succeeded === 0) {
            return {changed: false, tracks: [], failed: true, failedFolders};
        }

        const tracks = await libraryService.getTracks();
        const added = beforeTracks ? countNewTracks(beforeTracks, tracks) : undefined;
        if (beforeTracks) {
            requestAutoAnalysisAfterLibraryChange(beforeTracks, tracks);
        }
        return {
            changed: true,
            tracks,
            failed: false,
            failedFolders,
            ...(typeof added === 'number' ? {added} : {})
        };
    }

    async addMusicFiles(): Promise<HomeLibraryActionResult> {
        const beforeTracks = await this.readTracksSnapshot();
        await appFileImportActionService.addMusicFiles();
        const tracks = await libraryService.getTracks();
        const added = beforeTracks ? countNewTracks(beforeTracks, tracks) : undefined;
        return {
            changed: true,
            tracks,
            ...(typeof added === 'number' ? {added} : {})
        };
    }
}

export const homeLibraryActionService = new HomeLibraryActionService();
