/**
 * 应用主类
 * 负责应用的初始化、启动和生命周期管理
 */

import {app} from 'electron';
import * as fs from 'fs';
import {ServiceContainer} from './ServiceContainer';
import {WindowManager} from './WindowManager';
import {ConfigManager} from './ConfigManager';
import {BaseController} from '../decorators/IpcHandler';
import {registerAudioStreamProtocol} from '../services/audio/AudioStreamProtocol';
import {getPortableLayout} from './PortablePaths';
import {LabelOverrideService} from '../services/labels/LabelOverrideService';
import {resolveShippedRadioDir} from '../services/radio/RadioDataBootstrap';
import type {AgentApiController} from '../agent/AgentApiController';

/**
 * 性能计时器
 */
class PerformanceTimer {
    private marks = new Map<string, number>();

    mark(name: string): void {
        this.marks.set(name, Date.now());
    }

    measure(name: string, startMark: string): number {
        const start = this.marks.get(startMark);
        if (!start) return 0;
        const duration = Date.now() - start;
        console.log(`⏱️ ${name}: ${duration}ms`);
        return duration;
    }

    getStats(): Record<string, number> {
        const stats: Record<string, number> = {};
        const entries = Array.from(this.marks.entries());
        for (let i = 1; i < entries.length; i++) {
            const [name, time] = entries[i];
            const [prevName, prevTime] = entries[i - 1];
            stats[`${prevName}->${name}`] = time - prevTime;
        }
        return stats;
    }
}

/**
 * 应用类
 */
export class Application {
    private container: ServiceContainer;
    private windowManager: WindowManager;
    private configManager: ConfigManager;
    private controllers: BaseController[] = [];
    private isInitialized = false;
    private isConfigured = false;
    private perfTimer = new PerformanceTimer();
    private agentApiController: AgentApiController | null = null;
    private isStarted = false;
    private startWaiters: Array<() => void> = [];

    constructor() {
        this.container = new ServiceContainer();
        this.configManager = new ConfigManager();
        this.windowManager = new WindowManager();
        this.applyConfiguration();
    }

    /**
     * 启动应用
     */
    async start(): Promise<void> {
        if (this.isInitialized) {
            console.warn('⚠️ 应用已经初始化');
            return;
        }

        this.perfTimer.mark('start');
        console.log('🚀 应用启动中...');

        try {
            // 1. 应用配置
            this.applyConfiguration();
            this.perfTimer.mark('config');

            // 2. 初始化核心服务
            // 仅注册，不实例化
            await this.initializeCoreServices();
            this.perfTimer.mark('services');

            // 3. 注册启动 IPC 控制器
            // 渲染进程加载后会立即调用 preload 暴露的多个 IPC，因此 handler 必须先于窗口创建完成。
            await this.registerStartupControllers();
            this.perfTimer.mark('startup-controllers');

            // 4. 创建主窗口
            // 优先显示界面
            await this.windowManager.createMainWindow();
            this.perfTimer.mark('window');

            // 4.5 启动内嵌 Agent API（窗口已创建；监听失败只记录状态，不阻塞应用启动）
            try {
                await this.agentApiController?.start();
            } catch (error) {
                console.error('❌ Agent API 启动失败:', error);
            }

            this.isInitialized = true;

            const windowTime = this.perfTimer.measure('窗口显示总耗时', 'start');
            console.log('✅ 应用窗口已显示');
            console.log(`📊 启动性能: ${windowTime}ms`);

            if (!this.isBenchmarkMode()) {
                // 5. 后台初始化重型服务
                this.initializeHeavyServices().catch(e => console.error('❌ 后台服务初始化失败:', e));

                // 6. 启动自动扫描调度器
                this.startAutoScanner().catch(e => console.error('❌ 自动扫描调度器启动失败:', e));
            }

            this.runBenchmarkScriptIfRequested().catch(e => console.error('❌ Benchmark脚本执行失败:', e));
        } catch (error) {
            console.error('❌ 应用启动失败:', error);
            throw error;
        } finally {
            this.markStarted();
        }
    }

    private markStarted(): void {
        this.isStarted = true;
        const waiters = this.startWaiters;
        this.startWaiters = [];
        for (const resolve of waiters) {
            resolve();
        }
    }

    private isBenchmarkMode(): boolean {
        return Boolean(
            process.env.MUSICBOX_BENCHMARK_SCRIPT ||
            process.argv.some(arg => arg.startsWith('--benchmark-script='))
        );
    }

    private async runBenchmarkScriptIfRequested(): Promise<void> {
        const scriptArg = process.argv.find(arg => arg.startsWith('--benchmark-script='));
        const scriptPath = scriptArg ? scriptArg.slice('--benchmark-script='.length) : process.env.MUSICBOX_BENCHMARK_SCRIPT;
        if (!scriptPath) return;

        const win = this.windowManager.getMainWindow();
        if (!win || win.isDestroyed()) {
            throw new Error('主窗口不可用，无法执行benchmark脚本');
        }

        const script = await fs.promises.readFile(scriptPath, 'utf8');
        await win.webContents.executeJavaScript('new Promise(resolve => setTimeout(resolve, 1000))');
        const result = await win.webContents.executeJavaScript(script, true);
        console.log(`__MUSICBOX_BENCHMARK_RESULT__${JSON.stringify(result)}`);
    }

    private async startAutoScanner(): Promise<void> {
        try {
            const scheduler = await this.container.get<any>('autoScanScheduler');
            const networkFileAdapter = await this.container.get<any>('networkFileAdapter');
            const {parseMetadata} = await import('../utils/metadata');

            const settingsLoader = async () => {
                const config = await this.configManager.loadConfig('music-folders-settings');
                return config || {
                    musicFolders: [],
                    autoScanEnabled: false,
                    scanFrequency: 'on_startup',
                    lastScanTime: 0
                };
            };

            const scanHandler = async (folders: string[]) => {
                for (const folder of folders) {
                    const isNetwork = networkFileAdapter.isNetworkPath(folder);
                    // 简化扫描：依赖 LibraryController 的扫描逻辑
                    console.log(`🔍 AutoScan: 扫描文件夹 ${folder} (${isNetwork ? '网络' : '本地'})`);
                }
                void parseMetadata; // keep import used
            };

            scheduler.initialize(scanHandler, settingsLoader);
            await scheduler.start();
        } catch (error) {
            console.warn('⚠️ 自动扫描调度器启动失败:', error);
        }
    }

    /**
     * 应用配置
     */
    private applyConfiguration(): void {
        if (this.isConfigured) {
            return;
        }

        console.log('🔧 应用配置...');

        // 硬件加速设置
        const hardwareAcceleration = this.configManager.loadHardwareAccelerationSettings();
        if (!hardwareAcceleration) {
            console.log('🔧 禁用硬件加速');
            if (app.isReady()) {
                console.warn('⚠️ 硬件加速只能在 app ready 前禁用，本次启动已跳过');
            } else {
                app.disableHardwareAcceleration();
            }
        } else {
            console.log('✅ 硬件加速已启用');
        }

        // GC 标志
        app.commandLine.appendSwitch('js-flags', '--expose-gc');
        this.isConfigured = true;
    }

    /**
     * 初始化核心服务（仅注册，不实例化）
     */
    private async initializeCoreServices(): Promise<void> {
        console.log('📦 注册核心服务...');

        // 注册核心服务
        // 立即注册
        this.container.register('windowManager', () => this.windowManager);
        this.container.register('configManager', () => this.configManager);

        // 注册网络服务
        // 延迟实例化
        const {initializeGlobalDriveRegistry} = await import('../services/network/DriveRegistry');
        this.container.register('driveRegistry', async () => {
            return initializeGlobalDriveRegistry();
        });

        const {NetworkDriveManager} = await import('../services/network/NetworkDriveManager');
        this.container.register('networkDriveManager', async () => {
            const manager = new NetworkDriveManager();
            await manager.initialize();
            return manager;
        });

        const {NetworkFileAdapter} = await import('../services/network/NetworkFileAdapter');
        this.container.register('networkFileAdapter', async () => {
            const manager = await this.container.get<InstanceType<typeof NetworkDriveManager>>('networkDriveManager');
            return new NetworkFileAdapter(manager);
        });

        // 注册音乐库服务
        // 延迟加载缓存
        const {LibraryCacheManager} = await import('../services/library/LibraryCacheManager');
        this.container.register('libraryCacheManager', async () => {
            const adapter = await this.container.get<InstanceType<typeof NetworkFileAdapter>>('networkFileAdapter');
            const manager = new LibraryCacheManager(adapter);

            // 不在这里加载缓存，延迟到后台，因此注释
            // await manager.loadCache();

            return manager;
        });

        // 注册元数据处理器（按需初始化）
        const {MetadataHandler} = await import('../services/library/MetadataHandler');
        this.container.register('metadataHandler', async () => {
            const handler = new MetadataHandler();

            // 不在这里初始化 Python 进程，首次使用时再初始化，因此注释
            // await handler.initialize();

            return handler;
        });

        const {AutoScanScheduler} = await import('../services/library/AutoScanScheduler');
        this.container.register('autoScanScheduler', () => new AutoScanScheduler());

        const {ExtensionInstaller} = await import('../services/extensions/ExtensionInstaller');
        this.container.register('extensionInstaller', () => new ExtensionInstaller());

        const {ExtensionStorageService} = await import('../services/extensions/ExtensionStorageService');
        this.container.register('extensionStorageService', () => new ExtensionStorageService());

        console.log(`✅ 核心服务注册完成 (${this.container.getStats().registered} 个)`);
    }

    /**
     * 后台初始化重型服务
     */
    private async initializeHeavyServices(): Promise<void> {
        console.log('🔄 加载音乐库缓存...');
        try {
            // 加载音乐库缓存（可能很慢）
            const libraryCacheManager = await this.container.get<any>('libraryCacheManager');
            await libraryCacheManager.loadCache();
            // 后台低并发补齐旧缓存/新曲目的稳定内容 ID（不阻塞启动、不阻塞搜索热路径）
            if (typeof libraryCacheManager.scheduleContentIdBackfill === 'function') {
                libraryCacheManager.scheduleContentIdBackfill();
            }
            console.log('✅ 音乐库缓存加载完成');

            this.windowManager.sendToMainWindow('library:updated', libraryCacheManager.getAllTracks());
        } catch (error) {
            console.error('❌ 重型服务初始化失败:', error);
        }
    }

    /**
     * 注册启动 IPC 控制器（窗口创建前必需）
     */
    private async registerStartupControllers(): Promise<void> {
        const startTime = Date.now();
        console.log('🎮 注册启动 IPC 控制器...');

        const [
            {WindowController},
            {AppController},
            {DialogController},
            {AudioController},
            {NativeAudioController},
            {FileController},
            {BenchmarkController},
            {DesktopLyricsController},
            {NetworkController},
            {LibraryController},
            {SystemController},
            {SettingsController},
            {MemoryController},
            {HardwareAccelerationController},
            {GlobalShortcutsController},
            {ExtensionsController},
            {CoversController},
            {EqualizerPresetController},
            {LyricsController},
            {TrayController},
            {HttpServerController},
            {RadioController},
            {LabelController},
            {AnalysisController},
            {DownloadController},
            {AgentApiController},
            {DownloadSourceManager},
            {SimilarityService},
            {AnalysisRunner},
            {parseMetadata}
        ] = await Promise.all([
            import('../controllers/WindowController'),
            import('../controllers/AppController'),
            import('../controllers/DialogController'),
            import('../controllers/AudioController'),
            import('../controllers/NativeAudioController'),
            import('../controllers/FileController'),
            import('../controllers/BenchmarkController'),
            import('../controllers/DesktopLyricsController'),
            import('../controllers/NetworkController'),
            import('../controllers/LibraryController'),
            import('../controllers/SystemController'),
            import('../controllers/SettingsController'),
            import('../controllers/MemoryController'),
            import('../controllers/HardwareAccelerationController'),
            import('../controllers/GlobalShortcutsController'),
            import('../controllers/ExtensionsController'),
            import('../controllers/CoversController'),
            import('../controllers/EqualizerPresetController'),
            import('../controllers/LyricsController'),
            import('../controllers/TrayController'),
            import('../controllers/HttpServerController'),
            import('../controllers/RadioController'),
            import('../controllers/LabelController'),
            import('../controllers/AnalysisController'),
            import('../controllers/DownloadController'),
            import('../agent/AgentApiController'),
            import('../services/downloads/DownloadSourceManager'),
            import('../services/radio/SimilarityService'),
            import('../services/analysis/AnalysisRunner'),
            import('../utils/metadata')
        ]);

        const networkDriveManager = await this.container.get<any>('networkDriveManager');
        const networkFileAdapter = await this.container.get<any>('networkFileAdapter');
        const libraryCacheManager = await this.container.get<any>('libraryCacheManager');
        const metadataHandler = await this.container.get<any>('metadataHandler');
        const extensionInstaller = await this.container.get<any>('extensionInstaller');
        const extensionStorageService = await this.container.get<any>('extensionStorageService');
        registerAudioStreamProtocol(networkFileAdapter);

        const boundParseMetadata = (filePath: string) =>
            parseMetadata(filePath, networkFileAdapter.isNetworkPath(filePath) ? networkFileAdapter : null, {skipCover: true});

        // 尝试加载原生音频模块
        let nativeAudioModule: any = null;
        try {
            nativeAudioModule = require('../NativeAudio.node');
        } catch {
            console.warn('⚠️ 原生音频模块未找到，NativeAudio功能不可用');
        }

        const audioController = new AudioController(boundParseMetadata);
        const trayController = new TrayController(this.windowManager);
        this.windowManager.setTraySettingsGetter(() => trayController.getSettings());

        // 相似电台：数据是 Python 分析层导出的只读快照，随应用分发，运行期不需要 Python
        // 目录取便携布局的 radioDir（<dataRoot>\data\radio），不再从 app.getAppPath() 猜
        const radioDataDir = getPortableLayout().radioDir;
        // 标签手动覆盖与电台快照共用同一数据目录、同一份覆盖实例
        const labelOverrides = new LabelOverrideService(radioDataDir);
        // 第三个参数：首次运行时用来播种的「随包只读快照」目录（resources\data\radio）。
        // 显式传入，避免依赖 cwd 自动定位。
        const radioSimilarity = new SimilarityService(
            radioDataDir,
            labelOverrides,
            resolveShippedRadioDir(app.getAppPath()) ?? undefined
        );
        void radioSimilarity.load();

        // 下载源：MusicFree 插件宿主，插件与清单放在 userData/download-plugins
        const downloadSources = new DownloadSourceManager({userDataPath: app.getPath('userData')});

        // 分析流水线：跑完一轮后重新加载快照，让新歌立刻可用于电台与标签
        // 不传 app.getAppPath()：代码根/Python/产物目录全部由便携布局（PortablePaths）解析
        const analysisRunner = new AnalysisRunner();
        analysisRunner.on('finished', () => {
            void radioSimilarity.reload();
        });

        const libraryController = new LibraryController(
            libraryCacheManager, metadataHandler, networkDriveManager,
            networkFileAdapter, this.windowManager, parseMetadata, audioController.state
        );
        const settingsController = new SettingsController();
        const analysisController = new AnalysisController(analysisRunner);
        const agentApiController = new AgentApiController({
            userDataDir: getPortableLayout().userDataDir,
            appVersion: this.resolveAppVersion(),
            windowManager: this.windowManager,
            libraryCacheManager,
            similarity: radioSimilarity,
            libraryController,
            settingsController,
            analysisController
        });
        this.agentApiController = agentApiController;

        const startupControllers = [
            new WindowController(this.windowManager),
            new AppController(this.windowManager),
            new DialogController(this.windowManager),
            audioController,
            new NativeAudioController(nativeAudioModule, this.windowManager, networkFileAdapter),
            new FileController(networkFileAdapter),
            new BenchmarkController(),
            new DesktopLyricsController(this.windowManager),
            new NetworkController(networkDriveManager, networkFileAdapter, this.windowManager),
            libraryController,
            new SystemController(),
            settingsController,
            new MemoryController(),
            new HardwareAccelerationController(),
            new GlobalShortcutsController(this.windowManager),
            new ExtensionsController(extensionInstaller, extensionStorageService, this.windowManager),
            new CoversController(),
            new EqualizerPresetController(this.windowManager),
            new LyricsController(networkFileAdapter),
            trayController,
            new HttpServerController(),
            new RadioController(radioSimilarity),
            new LabelController(labelOverrides, radioSimilarity),
            analysisController,
            new DownloadController(downloadSources),
            agentApiController
        ];

        for (const controller of startupControllers) {
            controller.register();
            this.controllers.push(controller);
        }

        const duration = Date.now() - startTime;
        console.log(`✅ 启动 IPC 控制器注册完成 (${startupControllers.length} 个, ${duration}ms)`);
    }

    /**
     * 应用版本号：打包版取 Electron 读到的 package version；
     * 开发版 Electron 的 app.getVersion() 返回的是 Electron 自身版本（如 41.2.1），改读工程 package.json。
     */
    private resolveAppVersion(): string {
        if (app.isPackaged) return app.getVersion();
        try {
            const pkg = require('../../../package.json') as {version?: unknown};
            if (pkg && typeof pkg.version === 'string' && pkg.version) return pkg.version;
        } catch {
            // 读不到工程 package.json 时退回 Electron 的版本值
        }
        return app.getVersion();
    }

    /**
     * 停止应用
     */
    async stop(): Promise<void> {
        console.log('🛑 应用关闭中...');

        try {
            // 停止内嵌 Agent API（关闭端口、清理本进程发现文件、注销桥）
            try {
                await this.agentApiController?.stop();
            } catch (error) {
                console.error('❌ 停止 Agent API 失败:', error);
            }

            // 停止自动扫描
            if (this.container.isInstantiated('autoScanScheduler')) {
                const scheduler = this.container.getSync<any>('autoScanScheduler');
                scheduler.stop();
            }

            // 保存缓存
            if (this.container.isInstantiated('libraryCacheManager')) {
                await this.container.getSync<any>('libraryCacheManager').saveCache();
            }

            // 清理网络磁盘
            if (this.container.isInstantiated('networkDriveManager')) {
                this.container.getSync<any>('networkDriveManager').cleanup();
            }

            // 注销所有控制器
            for (const controller of this.controllers) {
                controller.unregister();
            }

            // 关闭所有窗口
            this.windowManager.closeAllWindows();

            console.log('✅ 应用已关闭');
        } catch (error) {
            console.error('❌ 应用关闭失败:', error);
        }
    }

    /**
     * 创建主窗口
     */
    async createMainWindow(): Promise<void> {
        await this.windowManager.createMainWindow();
    }

    /**
     * 第二个实例启动时恢复并聚焦已有主窗口（见 main.ts 的 second-instance）；
     * 启动尚未完成时先等待 start() 收尾；窗口已销毁则重建。
     */
    async focusMainWindow(): Promise<void> {
        if (!this.isStarted) {
            await new Promise<void>(resolve => {
                this.startWaiters.push(resolve);
            });
        }
        const win = this.windowManager.getMainWindow();
        if (win && !win.isDestroyed()) {
            if (win.isMinimized()) win.restore();
            if (!win.isVisible()) win.show();
            win.focus();
            return;
        }
        if (!this.isInitialized) return;
        try {
            const created = await this.windowManager.createMainWindow();
            if (created && !created.isDestroyed()) {
                if (created.isMinimized()) created.restore();
                created.show();
                created.focus();
            }
        } catch (error) {
            console.error('❌ 聚焦主窗口失败:', error);
        }
    }
}
