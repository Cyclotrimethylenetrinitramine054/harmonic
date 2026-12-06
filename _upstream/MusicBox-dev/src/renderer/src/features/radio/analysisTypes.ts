/** 与主进程 AnalysisRunner 对应的渲染端类型（只读状态） */

export type AnalysisStage = 'idle' | 'analyzing' | 'exporting' | 'preparing' | 'done' | 'empty' | 'error';

/** Python 分析环境的探测结论（主进程 PythonEnvironment 的渲染端镜像） */
export type AnalysisEnvironmentState = 'ready' | 'missing-packages' | 'too-old' | 'not-found' | 'broken';

export interface AnalysisEnvironment {
    state: AnalysisEnvironmentState;
    exe: string | null;
    version: string | null;
    missingModules: string[];
    details: string;
    canPrepare: boolean;
}

export interface AnalysisStatus {
    running: boolean;
    stage: AnalysisStage;
    exitCode: number | null;
    log: string[];
    root: string | null;
    message: string;
    // 以下字段用可选：主进程若尚未升级（没有探测/准备能力），渲染端依然能正常运行
    environment?: AnalysisEnvironment;
    canPrepare?: boolean;
    preparing?: boolean;
}
