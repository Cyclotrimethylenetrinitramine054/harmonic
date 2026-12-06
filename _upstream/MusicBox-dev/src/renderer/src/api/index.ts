/**
 * MusicBox API
 * 统一的 API 导出接口
 */

// api.ts 仅保留兼容重导出；具体 API 实现在 MusicBoxAPI.ts 和 modules/ 中

// 导出 API 实例
import {
    coverAPI,
    fileAPI,
    libraryAPI,
    lyricsAPI,
    networkAPI,
    trayAPI,
    updateAPI,
    windowAPI
} from '@api/modules';

export {
    coverAPI,
    fileAPI,
    libraryAPI,
    lyricsAPI,
    networkAPI,
    trayAPI,
    updateAPI,
    windowAPI
};

export const MusicBoxAPI = {
    file: fileAPI,
    tray: trayAPI,
    window: windowAPI,
    library: libraryAPI,
    network: networkAPI,
    lyrics: lyricsAPI,
    cover: coverAPI,
    update: updateAPI
} as const;

export default MusicBoxAPI;

