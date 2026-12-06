/**
 * 设置页「GPU 加速（CUDA）」一行的渲染端服务。
 *
 * 主进程负责真正的下载/安装（pip 从 PyTorch 索引拉 CUDA 版 torch），
 * 这里只做三件事：读状态、点按钮、轮询进度。
 *
 * 为什么用直接访问 window.electronAPI.analysis 而不是走 SettingsShellService：
 * 这条属性和「分析流水线」是一体的（同一个 runner、同一份环境），
 * 挂在 settings 网关里会让设置模块反向依赖分析模块。
 */

export type GpuAccelState = 'unknown' | 'no-gpu' | 'not-installed' | 'installing' | 'ready' | 'error';

export interface GpuAccelStatus {
    state: GpuAccelState;
    gpuName: string | null;
    torchVersion: string | null;
    cudaAvailable: boolean;
    message: string;
    log: string[];
    stage: string;
    installing: boolean;
    /** 正在取消/回滚：此时 installing 仍为 true，按钮应显示「正在取消…」 */
    cancelling?: boolean;
    /**
     * 主进程当前所处阶段（旧主进程没有这个字段）：
     * - installing：下载/安装中，点「取消」有效；
     * - rolling-back：正在卸载 CUDA 版并装回 CPU 版，**不可中断**，按钮应禁用并显示「正在回滚…」。
     */
    phase?: 'idle' | 'downloading' | 'installing' | 'rolling-back';
    diskFreeGb: number | null;
}

export interface GpuAccelInstallResult {
    started: boolean;
    status: GpuAccelStatus;
}

export interface GpuAccelCancelResult {
    /** true = 本次取消被受理（已开始杀 pip + 回滚） */
    cancelled: boolean;
    status: GpuAccelStatus;
}

interface AnalysisBridge {
    cudaStatus?: () => Promise<GpuAccelStatus>;
    installCuda?: () => Promise<GpuAccelInstallResult>;
    cancelCuda?: () => Promise<GpuAccelCancelResult>;
}

/** 主进程还是旧版本（没有这两个通道）时给一个能解释清楚的兜底状态 */
function unsupported(message: string): GpuAccelStatus {
    return {
        state: 'unknown',
        gpuName: null,
        torchVersion: null,
        cudaAvailable: false,
        message,
        log: [],
        stage: '',
        installing: false,
        cancelling: false,
        phase: 'idle',
        diskFreeGb: null
    };
}

class GpuAccelerationService {
    private bridge(): AnalysisBridge | null {
        const api = (window as unknown as {electronAPI?: {analysis?: AnalysisBridge}}).electronAPI;
        return api?.analysis ?? null;
    }

    async status(): Promise<GpuAccelStatus> {
        const bridge = this.bridge();
        if (!bridge?.cudaStatus) {
            return unsupported('当前版本不支持在应用内安装 GPU 加速');
        }
        try {
            return await bridge.cudaStatus();
        } catch (error) {
            console.warn('⚠️ 读取 GPU 加速状态失败:', error);
            return unsupported('读取 GPU 加速状态失败，请查看主进程日志');
        }
    }

    async install(): Promise<GpuAccelInstallResult> {
        const bridge = this.bridge();
        if (!bridge?.installCuda) {
            return {started: false, status: unsupported('当前版本不支持在应用内安装 GPU 加速')};
        }
        try {
            return await bridge.installCuda();
        } catch (error) {
            console.warn('⚠️ 启动 GPU 加速安装失败:', error);
            return {started: false, status: unsupported('启动安装失败，请查看主进程日志')};
        }
    }

    /**
     * 取消正在进行的安装（主进程会杀 pip 进程树并回滚到 CPU 版 torch）。
     * 回滚可能耗时几十秒：返回时 installing 仍为 true 是正常现象，继续轮询即可。
     */
    async cancel(): Promise<GpuAccelCancelResult> {
        const bridge = this.bridge();
        if (!bridge?.cancelCuda) {
            return {cancelled: false, status: unsupported('当前版本不支持取消 GPU 加速安装')};
        }
        try {
            return await bridge.cancelCuda();
        } catch (error) {
            console.warn('⚠️ 取消 GPU 加速安装失败:', error);
            return {cancelled: false, status: unsupported('取消安装失败，请查看主进程日志')};
        }
    }
}

export const gpuAccelerationService = new GpuAccelerationService();
