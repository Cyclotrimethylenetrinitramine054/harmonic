import type {Track} from "@api/types/library";
import {coverLookupService} from "@/features/mediaAssets/service/CoverLookupService";
import {libraryDataService} from "./LibraryDataService";

/**
 * 已知「名字里自带逗号/斜杠」的乐队（小写比对，整体命中就不拆）。
 * 这类名字若按 ASCII 逗号拆分会产生 "Earth" + "Wind & Fire" 这种假艺术家，
 * 直接污染艺术家列表与统计，因此用显式白名单兜底。
 */
const KNOWN_GROUP_NAMES: ReadonlySet<string> = new Set([
    'earth, wind & fire',
    'crosby, stills, nash & young',
    'simon & garfunkel',
    'guns n\' roses',
    'tyler, the creator',
    'ac/dc',
    'hall & oates',
    'the mamas & the papas'
]);

/**
 * 中文/全角分隔符（、；，;）。中文标点在乐队名里几乎不会出现，
 * 因此可以放心当作「多作者分隔符」。
 */
const CJK_ARTIST_SEPARATORS = /[、;；，]/;

/**
 * 出现这些「合作/连接标记」时，ASCII 逗号更可能是名字本身的一部分
 * （"Earth, Wind & Fire"、"Tyler, The Creator" 的变体写法、"A feat. B" 等），
 * 一律不按 ASCII 逗号拆分。
 */
const ARTIST_JOIN_MARKERS = /&|\bfeat\b|\bft\b|\bvs\b|\bwith\b/i;

/**
 * ASCII 逗号分段中一旦出现这些短词，说明该段不是独立艺术家，
 * 而是乐队名剩下的半截（"Wind"、"Fire"、"N"、"Young"、"The" 等）。
 * 命中即放弃拆分，宁可少拆也不能拆坏。
 */
const GROUP_CONNECTORS: ReadonlySet<string> = new Set([
    'the',
    'and',
    'of',
    'n',
    'wind',
    'fire',
    'young'
]);

/** 归一化艺术家名用于白名单/连接词比对：小写、统一撇号、压缩空白。 */
function normalizeArtistKey(value: string): string {
    return value
        .toLowerCase()
        .replace(/[’‘`]/g, '\'')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * 按 ASCII 逗号拆分单个片段。保守策略：只要有一点「这是完整乐队名」的迹象就不拆。
 */
function splitByAsciiComma(text: string): string[] {
    if (!text.includes(',')) return [text];
    // 1) 含 & / feat / ft / vs / with → 逗号属于名字内部，不拆。
    if (ARTIST_JOIN_MARKERS.test(text)) return [text];

    const segments = text.split(',').map((part) => part.trim());
    // 2) 出现空分段（"A,,B"）说明格式不规范，保持原样。
    if (segments.some((segment) => !segment)) return [text];
    // 3) 每段都得像个名字（长度 >= 2），且不能是连接词。
    const suspicious = segments.some((segment) => segment.length < 2 || GROUP_CONNECTORS.has(normalizeArtistKey(segment)));
    if (suspicious) return [text];

    return segments;
}

/**
 * 艺术家字段可能包含多位作者（常见分隔符：顿号、分号、全角逗号、半角逗号）。
 * 这里拆成独立艺术家名，去重后返回；空值回退「未知艺术家」。
 *
 * 拆分优先级（保守优先，宁可少拆也不要拆坏乐队名）：
 * 1. 命中 {@link KNOWN_GROUP_NAMES} → 整体返回；
 * 2. 中文/全角分隔符直接拆（乐队名里基本不出现）；
 * 3. ASCII 逗号仅在「无 &/feat/ft/vs/with、分段都像完整名字」时才拆。
 * 只有 & 没有逗号的情况（"Simon & Garfunkel"）永不按 & 拆。
 */
export function splitArtistNames(raw: string | null | undefined): string[] {
    const text = String(raw ?? '').trim();
    if (!text) return ['未知艺术家'];

    if (KNOWN_GROUP_NAMES.has(normalizeArtistKey(text))) return [text];

    const names: string[] = [];
    const pushName = (value: string): void => {
        const name = value.trim();
        if (!name) return;
        if (!names.includes(name)) names.push(name);
    };

    for (const part of text.split(CJK_ARTIST_SEPARATORS)) {
        for (const name of splitByAsciiComma(part)) pushName(name);
    }

    return names.length > 0 ? names : ['未知艺术家'];
}
export interface LibraryArtistInfo {
    name: string;
    tracks: Track[];
    albums: Set<string>;
    totalDuration: number;
    cover: string | null;
}

export interface LibraryAlbumItem {
    key: string;
    name: string;
    artist: string;
    year: string | number | null;
    cover: string | null;
    tracks: Track[];
    totalDuration: number;
    album?: string;
}

export interface CoverLookupResult {
    success?: boolean;
    imageUrl?: string;
    error?: string;
}

export interface StatisticsPageData {
    tracks: Track[];
}

export class LibraryPageDataService {
    async getTracks(): Promise<Track[]> {
        return await libraryDataService.getTracks();
    }

    async getHomeTracks(): Promise<Track[]> {
        return await this.getTracks();
    }

    async getArtists(): Promise<{tracks: Track[]; artists: LibraryArtistInfo[]}> {
        const tracks = await this.getTracks();
        return {
            tracks,
            artists: this.buildArtists(tracks)
        };
    }

    async getAlbums(sortBy: 'name' | 'artist' | 'tracks' | 'year' = 'name'): Promise<{tracks: Track[]; albums: LibraryAlbumItem[]}> {
        const tracks = await this.getTracks();
        const albums = this.buildAlbums(tracks);
        this.sortAlbums(albums, sortBy);
        return {tracks, albums};
    }

    async getStatisticsPageData(): Promise<StatisticsPageData> {
        const tracks = await this.getTracks();
        return {tracks};
    }

    async findArtistCover(artistName: string): Promise<CoverLookupResult> {
        return await coverLookupService.getCover('', artistName.trim(), '', null, false) as CoverLookupResult;
    }

    async findAlbumCover(artistName: string, albumName: string): Promise<CoverLookupResult> {
        return await coverLookupService.getCover('', artistName.trim(), albumName.trim(), null, false) as CoverLookupResult;
    }

    buildArtists(tracks: Track[]): LibraryArtistInfo[] {
        const artistMap = new Map<string, LibraryArtistInfo>();
        tracks.forEach((track) => {
            // 一个曲目可能有多位作者：按分隔符拆开，分别计入各自的艺术家
            for (const artistName of splitArtistNames(track.artist)) {
                if (!artistMap.has(artistName)) {
                    artistMap.set(artistName, {
                        name: artistName,
                        tracks: [],
                        albums: new Set(),
                        totalDuration: 0,
                        cover: null
                    });
                }

                const artist = artistMap.get(artistName)!;
                artist.tracks.push(track);
                artist.totalDuration += track.duration || 0;

                if (track.album) {
                    artist.albums.add(track.album);
                }

                if (!artist.cover && track.cover) {
                    artist.cover = track.cover;
                }
            }
        });

        return Array.from(artistMap.values())
            .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    }

    buildAlbums(tracks: Track[]): LibraryAlbumItem[] {
        const map = new Map<string, LibraryAlbumItem>();
        tracks.forEach(track => {
            const albumName = track.album || '未知专辑';
            const albumArtist = track.albumArtist || track.albumartist || track.artist || '未知艺术家';
            const key = `${albumName}:::${albumArtist}`;
            if (!map.has(key)) {
                map.set(key, {
                    key,
                    name: albumName,
                    artist: albumArtist,
                    year: track.year || null,
                    cover: track.cover || null,
                    tracks: [],
                    totalDuration: 0
                });
            }

            const album = map.get(key)!;
            album.tracks.push(track);
            album.totalDuration += track.duration || 0;
            if (!album.cover && track.cover) album.cover = track.cover;
            if (!album.year && track.year) album.year = track.year;
        });

        return Array.from(map.values());
    }

    sortAlbums(albums: LibraryAlbumItem[], sortBy: 'name' | 'artist' | 'tracks' | 'year'): void {
        switch (sortBy) {
            case 'name':
                albums.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
                break;
            case 'artist':
                albums.sort((a, b) => a.artist.localeCompare(b.artist, 'zh-CN'));
                break;
            case 'tracks':
                albums.sort((a, b) => b.tracks.length - a.tracks.length);
                break;
            case 'year':
                albums.sort((a, b) => Number(b.year || 0) - Number(a.year || 0));
                break;
            default:
                break;
        }
    }
}

export const libraryPageDataService = new LibraryPageDataService();

