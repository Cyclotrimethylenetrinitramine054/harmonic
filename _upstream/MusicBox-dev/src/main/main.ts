/**
 * 应用入口文件
 * 使用新架构的 Application 类替代旧的全局变量模式
 */

// ⚠️ 必须是第一条 import：便携模式要在任何模块读取 app.getPath('userData') 之前
// 把 userData / sessionData / logs / crashDumps 改到 exe 同级的 MusicBoxData\ 下。
// ConfigManager、WindowManager 与各 Controller 都在构造时读 userData，晚一步就失效。
import {applyPortablePaths} from './core/PortablePaths';
import {installAppLogger} from './services/AppLogger';

import {app, BrowserWindow, protocol} from 'electron';
import {Application} from './core/Application';
import {getAudioStreamScheme} from './services/audio/AudioStreamProtocol';

// 尽早生效（此时 app 还没 ready，getPath/setPath 均可用）
const portableLayout = applyPortablePaths();
// 可开关的调试日志：默认关闭不写盘；开启后捕获主进程 console 与渲染进程转发
installAppLogger();
// 让相似电台/标签覆盖也走便携目录；目录里还没有 radio.json 时，
// SimilarityService 会退回随包分发的只读快照（首次运行由 ensureRadioData 播种）。
process.env.MUSICBOX_RADIO_DATA = portableLayout.radioDir;

// ---------- 诊断模式：只探测 Python 分析环境，写 JSON 后退出 ----------
// 用途：在干净机器/虚拟机上验证「探测逻辑」而不必开窗口、不必点 UI。
//   MusicBox.exe --env-probe <输出文件路径>
//   MusicBox.exe --prepare-env <日志文件路径>     创建/修复分析环境（会 pip 下载）
// 输出是纯 ASCII 的 JSON（details 字段除外），便于在受限环境里截图/传输。
function readArgValue(argv: string[], flag: string): string | null {
    const i = argv.indexOf(flag);
    if (i < 0) return null;
    const value = argv[i + 1];
    if (!value || value.startsWith('--')) return null;
    return value;
}

const envProbeTarget = readArgValue(process.argv, '--env-probe');
const prepareEnvTarget = readArgValue(process.argv, '--prepare-env');

// 单实例锁：必须在 applyPortablePaths() 之后（锁按 userData 区分）、app ready 之前申请。
// 诊断模式（--env-probe / --prepare-env）不占用锁、也不受已有实例影响。
const isDiagnosticMode = Boolean(envProbeTarget || prepareEnvTarget);
const hasSingleInstanceLock = isDiagnosticMode || app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
    app.quit();
}

// 本机 Chromium 沙箱初始化会崩（0x80000003），打包后没有启动参数可传，
// 这里统一关掉进程沙箱（自用本地播放器）。
app.commandLine.appendSwitch('no-sandbox');

// 必须在 app ready 之前调用（硬件加速设置在 Application.applyConfiguration 中处理）
protocol.registerSchemesAsPrivileged([{
    scheme: getAudioStreamScheme(),
    privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true
    }
}]);

const application = hasSingleInstanceLock ? new Application() : null;

// 第二个实例启动时：恢复并聚焦已有主窗口（启动未完成时由 Application 内部等待）
app.on('second-instance', () => {
    void application?.focusMainWindow();
});

// 下载源插件是第三方脚本，可能在异步回调/定时器里抛错。
// 这里兜住，避免一个插件把整个主进程带走（只记日志，不退出）。
process.on('unhandledRejection', (reason) => {
    console.warn('⚠️ 未处理的 Promise 拒绝（可能是下载源插件内部错误）:', reason);
});
process.on('uncaughtException', (error) => {
    console.error('❌ 未捕获异常（已记录，主进程继续运行）:', error);
});

app.whenReady().then(async () => {
    if (!application) {
        return;
    }

    // 诊断模式：探测完 Python 环境就退出，不建窗口、不注册服务
    if (envProbeTarget) {
        try {
            const {probePythonEnvironment} = await import('./services/analysis/PythonEnvironment');
            const report = probePythonEnvironment({force: true});
            const fs = require('fs');
            fs.writeFileSync(envProbeTarget, JSON.stringify(report, null, 2), 'utf8');
            console.log(
                'ENV-PROBE state=' + report.state +
                ' version=' + (report.version ?? '-') +
                ' missing=[' + report.missingModules.join(',') + ']' +
                ' canPrepare=' + report.canPrepare +
                ' basePython=' + (report.basePython ?? '-')
            );
        } catch (error) {
            console.error('❌ ENV-PROBE 失败:', error);
            process.exitCode = 3;
        }
        app.exit(typeof process.exitCode === 'number' ? process.exitCode : 0);
        return;
    }

    // 诊断模式：创建/修复分析环境（联网 pip 安装），把进度写进日志文件后退出
    if (prepareEnvTarget) {
        const fs = require('fs');
        const append = (line: string): void => {
            console.log(line);
            try { fs.appendFileSync(prepareEnvTarget, line + '\n', 'utf8'); } catch {}
        };
        try {
            const {preparePythonEnvironment} = await import('./services/analysis/PythonEnvironment');
            fs.appendFileSync(prepareEnvTarget, '===== PREPARE START ' + new Date().toISOString() + ' =====\n', 'utf8');
            const result = await preparePythonEnvironment(append);
            const tail = [
                '',
                '===== PREPARE RESULT =====',
                'ok      : ' + result.ok,
                'state   : ' + result.report.state,
                'version : ' + (result.report.version ?? '-'),
                'exe     : ' + (result.report.exe ?? '-'),
                'source  : ' + result.report.source,
                'missing : [' + result.report.missingModules.join(',') + ']',
                'message : ' + result.message
            ].join('\n');
            fs.appendFileSync(prepareEnvTarget, tail + '\n', 'utf8');
            console.log(tail);
            process.exitCode = result.ok ? 0 : 4;
        } catch (error) {
            console.error('❌ PREPARE-ENV 失败:', error);
            try { fs.appendFileSync(prepareEnvTarget, 'EXCEPTION: ' + String(error) + '\n', 'utf8'); } catch {}
            process.exitCode = 5;
        }
        app.exit(typeof process.exitCode === 'number' ? process.exitCode : 0);
        return;
    }

    // 尝试启用垃圾回收
    if (typeof global.gc !== 'function') {
        try {
            require('v8').setFlagsFromString('--expose_gc');
            (global as any).gc = require('vm').runInNewContext('gc');
            console.log('🔧 主进程: 尝试手动启用垃圾回收功能');
        } catch (e: any) {
            console.warn('⚠️ 主进程: 手动启用垃圾回收失败:', e.message);
        }
    }

    await application.start();

    app.on('activate', async () => {
        if (BrowserWindow.getAllWindows().length === 0) {
            await application.createMainWindow();
        }
    });
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
        app.quit();
    }
});

app.on('before-quit', async () => {
    await application?.stop();
});
