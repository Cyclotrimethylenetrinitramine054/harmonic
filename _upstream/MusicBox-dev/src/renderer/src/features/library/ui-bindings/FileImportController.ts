import {showToast} from '@utils/index.js';
import type {Track} from '@api/types/library';
import {libraryDataService} from "@/features/library/service/LibraryDataService";
import {requestAutoAnalysisAfterLibraryChange} from "@/features/radio/autoAnalysis";

export interface FileImportHost {
    addManagedEventListener(
        element: EventTarget,
        event: string,
        handler: EventListenerOrEventListenerObject,
        options?: boolean | AddEventListenerOptions
    ): void;
    showScanProgress(): void;
    /** 扫描结束（成功/失败/异常）后必须调用，否则 #content-area 会一直停在「加载中...」 */
    hideScanProgress(): void;
    showSuccess(message: string): void;
    showError(message: string): void;
    showInfo(message: string): void;
}

interface FileImportIntegrations {
    openDirectory(): Promise<string | null>;
    openDirectoryDialog(): Promise<string | null>;
    openFiles(): Promise<string[]>;
    loadTrack(filePath: string): Promise<boolean>;
    play(): Promise<boolean>;
}

interface FileImportControllerOptions {
    app: FileImportHost;
    integrations: FileImportIntegrations;
}

interface LocalAudioFile extends File {
    path: string;
}

export class FileImportController {
    private readonly app: FileImportHost;
    private readonly integrations: FileImportIntegrations;

    constructor({app, integrations}: FileImportControllerOptions) {
        this.app = app;
        this.integrations = integrations;
    }

    async scanMusicFolder(): Promise<void> {
        let showedProgress = false;
        try {
            const folderPath = await this.integrations.openDirectory();
            if (!folderPath) {
                return;
            }

            this.app.showScanProgress();
            showedProgress = true;
            const beforeTracks = await this.readTracksSnapshot();
            const success = await libraryDataService.scanDirectory(folderPath);
            if (success) {
                const afterTracks = await this.readTracksSnapshot();
                if (beforeTracks && afterTracks) {
                    requestAutoAnalysisAfterLibraryChange(beforeTracks, afterTracks);
                }
                showToast(await this.buildScanSuccessMessage(), 'success');
            } else {
                showToast('音乐目录扫描失败：请检查目录权限或文件格式', 'error', 3000);
            }
        } catch (error) {
            console.error('❌ [App] 音乐目录扫描失败:', error);
            showToast('音乐目录扫描失败：请检查目录权限或文件格式', 'error', 3000);
        } finally {
            // 之前的 showScanProgress() 会把 #content-area 整块换成进度视图，且没有任何收尾，
            // 扫完界面就一直卡在「扫描音乐库 / 加载中...」，用户完全不知道结果。
            // 这里统一收尾：恢复成首页（曲库刚变过，正好重新渲染一遍）。
            if (showedProgress) {
                if (typeof this.app.hideScanProgress === 'function') {
                    this.app.hideScanProgress();
                } else {
                    console.warn('⚠️ [App] hideScanProgress 未实现，扫描进度视图无法收尾');
                }
            }
        }
    }

    private async buildScanSuccessMessage(): Promise<string> {
        try {
            const tracks = await libraryDataService.getTracks();
            return `扫描完成：曲库共 ${tracks.length} 首`;
        } catch (error) {
            console.error('❌ [App] 读取曲库统计失败:', error);
            return '音乐目录扫描成功';
        }
    }

    async addMusicFiles(): Promise<void> {
        try {
            const filePaths = await this.integrations.openFiles();
            if (filePaths.length > 0) {
                // 只有确实新增了曲目才触发自动分析：以导入前后的曲库快照为准
                const beforeTracks = await this.readTracksSnapshot();
                let successCount = 0;
                for (const filePath of filePaths) {
                    const metadata = await libraryDataService.getTrackMetadata(filePath);
                    if (metadata) {
                        const result = await libraryDataService.addTrackToLibrary(metadata);
                        if (result && result.success) {
                            successCount++;
                            console.log('🎉 [App] 文件添加成功:', metadata.title);
                        }
                    }
                }

                if (successCount > 0) {
                    const afterTracks = await this.readTracksSnapshot();
                    if (beforeTracks && afterTracks) {
                        requestAutoAnalysisAfterLibraryChange(beforeTracks, afterTracks);
                    }
                    showToast(`成功添加 ${successCount} 首音乐`, 'success');
                } else {
                    showToast('添加音乐失败', 'error');
                }
            }
        } catch (error) {
            showToast('添加音乐失败', 'error');
        }
    }

    setupFileLoading(): void {
        this.app.addManagedEventListener(document, 'dragover', (event) => {
            const e = event as DragEvent;
            e.preventDefault();
            if (e.dataTransfer) {
                e.dataTransfer.dropEffect = 'copy';
            }
        });

        this.app.addManagedEventListener(document, 'drop', async (event) => {
            const e = event as DragEvent;
            e.preventDefault();
            await this.handleFileDrop(e);
        });

        this.addFileMenuItems();
    }

    async handleFileDrop(e: DragEvent): Promise<void> {
        const files = Array.from(e.dataTransfer?.files || []) as LocalAudioFile[];
        const audioFiles = files.filter(file =>
            file.type.startsWith('audio/') ||
            /\.(mp3|wav|flac|ogg|m4a|aac)$/i.test(file.name)
        );

        if (audioFiles.length > 0) {
            if (audioFiles.length === 1) {
                const filePath = audioFiles[0].path;
                if (filePath) {
                    await this.loadAndPlayFile(filePath);
                }
            } else {
                await this.addFilesToPlaylist(audioFiles);
            }
        }
    }

    async openDirectoryDialog(): Promise<void> {
        try {
            const directory = await this.integrations.openDirectoryDialog();
            if (directory) {
                await this.scanDirectory(directory);
            }
        } catch (error) {
            this.app.showError('无法打开目录选择框');
        }
    }

    async loadAndPlayFile(filePath: string): Promise<void> {
        try {
            const success = await this.integrations.loadTrack(filePath);
            if (success) {
                await this.integrations.play();
                this.app.showSuccess(`正常播放: ${filePath.split(/[/\\]/).pop()}`);
            } else {
                this.app.showError(`无法加载文件: ${filePath}`);
            }
        } catch (error) {
            this.app.showError('无法加载音乐文件');
        }
    }

    async addFilesToPlaylist(files: Array<LocalAudioFile | string>): Promise<void> {
        try {
            if (files.length > 0) {
                const firstFile = files[0];
                const filePath = typeof firstFile === 'string' ? firstFile : firstFile.path;
                if (filePath) {
                    await this.loadAndPlayFile(filePath);
                }
            }
            this.app.showSuccess(`Added ${files.length} files to playlist`);
        } catch (error) {
            console.error('Failed to add files to playlist:', error);
            this.app.showError('Failed to add files to playlist');
        }
    }

    async scanDirectory(directoryPath: string): Promise<void> {
        try {
            this.app.showInfo('扫描音乐文件...');
            const beforeTracks = await this.readTracksSnapshot();
            const success = await libraryDataService.scanDirectory(directoryPath);
            if (success) {
                const afterTracks = await this.readTracksSnapshot();
                if (beforeTracks && afterTracks) {
                    requestAutoAnalysisAfterLibraryChange(beforeTracks, afterTracks);
                }
                this.app.showSuccess('音乐目录扫描完成');
            } else {
                this.app.showError('扫描失败');
            }
        } catch (error) {
            console.error('扫描失败：', error);
            this.app.showError('扫描失败');
        }
    }

    /** 读取曲库快照；失败返回 null（拿不到操作前基线时不触发自动分析，避免误把整个曲库当新增） */
    private async readTracksSnapshot(): Promise<Track[] | null> {
        try {
            return await libraryDataService.getTracks();
        } catch (error) {
            console.warn('⚠️ [App] 读取曲库曲目快照失败:', error);
            return null;
        }
    }

    addFileMenuItems(): void {
        const searchInput = document.getElementById('search-input') as HTMLInputElement | null;
        if (searchInput) {
            searchInput.placeholder = '搜索... (Ctrl+O 添加音乐, Ctrl+Shift+O 添加音乐目录)';
        }
    }
}
