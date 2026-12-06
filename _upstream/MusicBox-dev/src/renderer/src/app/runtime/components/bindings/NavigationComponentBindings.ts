import type {Playlist} from "@api/types/playlist";
import type {Track} from "@api/types/track";
import type {AppView} from "@/shared/types/AppContracts";

import type {NavigationComponentBindingContext} from "./ComponentBindingTypes";

export function bindNavigationComponentEvents({
    app,
    components,
    dialogs
}: NavigationComponentBindingContext): void {
    components.search.on('searchResults', async (results: Track[]) => {
        // 搜索结果只属于音乐库页：先走路由（同步状态 + 高亮），再灌数据，
        // 否则会出现「内容变成歌曲列表、侧边栏还停在主页」的错位。
        await app.handleViewChange('library');
        app.handleSearchResults(results);
    });

    components.search.on('searchCleared', () => {
        app.handleSearchCleared();
    });

    components.navigation.on('viewChanged', async (view: AppView) => {
        await app.handleViewChange(view);
    });

    components.navigation.on('showSettings', async () => {
        await dialogs.toggleSettings();
    });

    components.navigation.on('playlistSelected', async (playlist: Playlist) => {
        await app.handlePlaylistSelected(playlist);
    });

    components.navigation.on('networkDriveSelected', async (drive: unknown) => {
        await app.handleNetworkDriveSelected(drive);
    });

    components.navigation.on('showRenameDialog', (playlist: Playlist) => {
        dialogs.showRenamePlaylistDialog(playlist);
    });
}
