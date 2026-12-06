import type {Track} from "@api/types/library";
import {mediaFileDialogService} from "@/features/media/service";
import {appFileImportActionService, settingsShellService} from "@/features/appShell/service";
import {libraryService} from "./LibraryService";

export interface HomeLibraryActionResult {
    changed: boolean;
    tracks: Track[];
    /** 用户在目录选择框里主动取消：既不是成功也不是失败，调用方不应提示 */
    cancelled?: boolean;
    /** 目录读取 / 扫描 / 解析失败：调用方应给出错误提示 */
    failed?: boolean;
}

export class HomeLibraryActionService {
    async loadTracks(): Promise<Track[]> {
        return await libraryService.getTracks();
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
        return {changed: true, tracks, failed: false};
    }

    async addMusicFiles(): Promise<HomeLibraryActionResult> {
        await appFileImportActionService.addMusicFiles();
        const tracks = await libraryService.getTracks();
        return {changed: true, tracks};
    }
}

export const homeLibraryActionService = new HomeLibraryActionService();
