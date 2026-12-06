// 音乐分析流水线的 IPC 控制器：音乐库页面的「分析新歌」按钮走这里

import {BaseController, Controller, IpcHandle} from '../decorators/IpcHandler';
import type {PythonEnvReport} from '../services/analysis/PythonEnvironment';
import type {AnalysisRunner, AnalysisStatus} from '../services/analysis/AnalysisRunner';
import type {CudaStatus} from '../services/analysis/CudaInstaller';

@Controller('analysis')
export class AnalysisController extends BaseController {
    private readonly runner: AnalysisRunner;

    constructor(runner: AnalysisRunner) {
        super();
        this.runner = runner;
    }

    @IpcHandle('analysis:status')
    async status(): Promise<AnalysisStatus> {
        return this.runner.status();
    }

    /**
     * 立即返回是否成功启动（真正的进度靠 status 轮询），
     * 避免一次 IPC 调用挂上几分钟。
     */
    @IpcHandle('analysis:run')
    async run(): Promise<{started: boolean; status: AnalysisStatus}> {
        const started = this.runner.start();
        return {started, status: this.runner.status()};
    }

    /**
     * 「检查环境」按钮：强制重探（绕开 60s 缓存），拿到实时结论。
     * 走 runner 的 refreshEnvironment 而不是直接调 probe：探测结果要同步回 runner，
     * 否则紧接着的 analysis:status 还会在 TTL 内报旧状态（用户装完依赖会以为没生效）。
     */
    @IpcHandle('analysis:env')
    async env(): Promise<PythonEnvReport> {
        return this.runner.refreshEnvironment();
    }

    /**
     * 「准备环境」按钮：同步返回是否已启动，安装进度走 status 轮询。
     * `status` 里带着刚置上的 stage='preparing'，渲染端可以直接进准备态。
     */
    @IpcHandle('analysis:prepare')
    async prepare(): Promise<{started: boolean; status: AnalysisStatus}> {
        const started = this.runner.prepare();
        return {started, status: this.runner.status()};
    }

    /** 设置页「GPU 加速」一行：显卡、torch 版本、是否可用、安装进度 */
    @IpcHandle('analysis:cudaStatus')
    async cudaStatus(): Promise<CudaStatus> {
        return this.runner.cudaStatus();
    }

    /** 点「安装 GPU 加速」：立即返回，真正的下载/安装进度靠 cudaStatus 轮询 */
    @IpcHandle('analysis:installCuda')
    async installCuda(): Promise<{started: boolean; status: CudaStatus}> {
        return this.runner.installCuda();
    }

    /**
     * 点「取消」：杀掉正在跑的 pip 并回滚到 CPU 版 torch。
     * 立即返回是否受理；回滚耗时靠 cudaStatus 轮询（期间 installing 仍为 true）。
     */
    @IpcHandle('analysis:cancelCuda')
    async cancelCuda(): Promise<{cancelled: boolean; status: CudaStatus}> {
        return this.runner.cancelCuda();
    }
}
