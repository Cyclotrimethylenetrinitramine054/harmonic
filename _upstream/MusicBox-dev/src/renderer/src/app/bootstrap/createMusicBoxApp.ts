import {MusicBoxApp} from '@/app/runtime/MusicBoxApp';
import {debugLogService} from '@/features/settings/service/DebugLogService';

export function createMusicBoxApp(): MusicBoxApp {
    // 尽早接管 console：设置里开启调试日志时才会真正转发到主进程写文件
    debugLogService.init();
    return new MusicBoxApp();
}
