/**
 * Agent 工具注册表：工具名、描述、JSON Schema、参数校验与分发。
 *
 * 这是 MCP 与 REST 的共同唯一事实来源：
 * - McpHandler 的 `tools/list` / `tools/call` 与 RestRouter 的路由都从这里取定义；
 * - 参数校验不依赖第三方库（离线、零新依赖），只支持本项目用到的 JSON Schema 子集：
 *   type / properties / required / additionalProperties / items / enum / minimum / maximum /
 *   minItems / maxItems / minLength / maxLength / anyOf。
 *
 * 纯 Node 模块：不 import electron，可在普通 Node 进程中做单测。
 */

import * as crypto from 'crypto';
import {LABEL_MOODS, LABEL_STYLES} from '../services/labels/LabelOverrideService';
import type {AgentTokenScope} from './contracts';

export type JsonSchemaType = 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null';

export interface JsonSchema {
    type?: JsonSchemaType | JsonSchemaType[];
    description?: string;
    properties?: Record<string, JsonSchema>;
    required?: string[];
    additionalProperties?: boolean;
    items?: JsonSchema;
    enum?: Array<string | number | boolean | null>;
    minimum?: number;
    maximum?: number;
    minItems?: number;
    maxItems?: number;
    minLength?: number;
    maxLength?: number;
    anyOf?: JsonSchema[];
}

export interface ToolAnnotations {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
}

export interface ToolDefinition {
    name: string;
    description: string;
    inputSchema: JsonSchema;
    annotations: ToolAnnotations;
    /** 调用该工具所需的最低令牌权限：control（查询+播放控制）或 admin（全部）。 */
    requiredScope: AgentTokenScope;
}

export type ToolHandler = (args: Record<string, unknown>) => Promise<unknown> | unknown;

export interface ToolErrorPayload {
    code: string;
    message: string;
    details?: unknown;
}

export type ToolCallResult =
    | {ok: true; data: unknown}
    | {ok: false; error: ToolErrorPayload};

/** 单次调用的权限上下文；不传 scope 仅用于进程内测试/内部调用，跳过 scope 校验。 */
export interface ToolCallContext {
    scope?: AgentTokenScope;
}

export interface ToolCallBeforeInfo {
    tool: string;
    definition: ToolDefinition;
    args: Record<string, unknown>;
    scope: AgentTokenScope | 'unknown';
}

/** 每次工具调用结束（成功/业务失败/参数或权限错误）后的观测事件，供审计日志使用。 */
export interface ToolCallObserverEvent {
    tool: string;
    args: Record<string, unknown>;
    scope: AgentTokenScope | 'unknown';
    readOnly: boolean;
    ok: boolean;
    data?: unknown;
    error?: ToolErrorPayload;
    errorCode?: string;
    durationMs: number;
    /** 同一 clientRequestId 命中缓存、未再次执行 handler 时为 true */
    replayed?: boolean;
    /** 写操作执行前的摘要（由 beforeCall 钩子提供，可为空） */
    before?: unknown;
}

export interface ToolRegistryOptions {
    observer?: (event: ToolCallObserverEvent) => void;
    beforeCall?: (info: ToolCallBeforeInfo) => Promise<unknown> | unknown;
    now?: () => number;
}

/** 写工具幂等键的有效期（进程内内存表；应用/渲染进程重启即清空）。 */
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const IDEMPOTENCY_MAX_ENTRIES = 500;

/** 工具 handler 抛出该错误 → 作为结构化业务错误返回（ToolRegistry 不记堆栈） */
export class ToolError extends Error {
    readonly code: string;
    readonly details?: unknown;
    readonly httpStatus?: number;

    constructor(code: string, message: string, details?: unknown, httpStatus?: number) {
        super(message);
        this.name = 'ToolError';
        this.code = code;
        this.details = details;
        this.httpStatus = httpStatus;
    }
}

const PLAY_MODES = ['sequence', 'shuffle', 'repeat-one', 'radio'] as const;
const QUEUE_MODES = ['replace', 'append', 'insertNext'] as const;
const KEY_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;
const SEARCH_SORTS = ['title', 'artist', 'bpm', 'valence', 'arousal', 'duration', 'addedAt'] as const;

const NO_ARGS: JsonSchema = {type: 'object', properties: {}, additionalProperties: false};

/** 写工具通用幂等键（由 ToolRegistry 提取并从 handler 参数中移除）。 */
const CLIENT_REQUEST_ID_SCHEMA: JsonSchema = {
    type: 'string',
    minLength: 1,
    maxLength: 128,
    description:
        'Optional idempotency key (1-128 chars). Repeating the same write tool with the same key and identical ' +
        'arguments returns the first result without executing again (in-memory, 24h). Reusing a key with ' +
        'different arguments returns INVALID_ARGUMENT/IDEMPOTENCY_KEY_CONFLICT. Use a new key for a fresh attempt.'
};

/** 无参写工具的参数对象：只暴露 clientRequestId。 */
const WRITE_NO_ARGS: JsonSchema = {
    type: 'object',
    properties: {clientRequestId: CLIENT_REQUEST_ID_SCHEMA},
    additionalProperties: false
};

/** 长任务入口工具（library_add_tracks / library_add_folder / analysis_run）共用的作业等待参数。 */
const JOB_WAIT_SCHEMA_PROPERTIES: Record<string, JsonSchema> = {
    wait: {
        type: 'boolean',
        description:
            'Wait for the job to finish before returning (default true). true keeps the legacy result shape ' +
            '(with an extra jobId) for add tools; for analysis_run it waits only for the run to be started. ' +
            'false returns immediately with a job snapshot {jobId, status:"queued", phase, progress, ...}.'
    },
    waitMs: {
        type: 'integer',
        minimum: 0,
        maximum: 600000,
        description:
            'Optional synchronous wait cap in milliseconds (0..600000). If the job is still running when it expires, ' +
            'returns the running job snapshot instead of a timeout error. For analysis_run, supplying waitMs waits ' +
            'up to waitMs for the whole analysis pipeline to finish.'
    }
};

const PLAYBACK_TRACK_REF_DESC =
    'Track reference: fileId, contentId (stable content hash sha256:<hex>) or filePath (exact or normalized: backslashes + case-insensitive).';

function objectSchema(
    properties: Record<string, JsonSchema>,
    required: string[] = []
): JsonSchema {
    return {
        type: 'object',
        properties,
        ...(required.length ? {required} : {}),
        additionalProperties: false
    };
}

/** 歌单引用参数：字符串（id / 精确名 / 唯一大小写不敏感名）或对象（id/name 恰好一个） */
const PLAYLIST_REF_SCHEMA: JsonSchema = {
    description:
        'Existing playlist: a string (id, exact name, or unique case-insensitive name) or an object {id?|name?}.',
    anyOf: [
        {type: 'string', minLength: 1},
        objectSchema({
            id: {type: 'string', minLength: 1},
            name: {type: 'string', minLength: 1}
        })
    ]
} as JsonSchema;

const PLAYLIST_TRACK_REFS_DESC =
    'Track reference(s): each is a fileId (preferred stable id) or filePath (exact or normalized: backslashes + case-insensitive).';

/**
 * 全部对外工具定义（37 个；19 个基线 + 5 个 P0 播放/操作工具 + 2 个 P1 长任务工具 job_status/job_cancel
 * + 2 个 P1 播放可靠性工具 playback_cancel_pending / playback_wait_for_change + 1 个 P1 相似推荐工具 library_similar_tracks
 * + 8 个 P1 曲库写与详情工具；control 34 / admin 37）。
 * 修改名称/参数 schema 必须同步：
 * - RestRouter 的路由映射（若路由依赖参数名）
 * - docs/34-Agent接口使用说明.md
 * - _tools/dev/agent-api 下的测试
 * 权限：仅 library_add_tracks / library_add_folder / analysis_run 需要 admin（见 ADMIN_ONLY_TOOLS）。
 */
const BASE_TOOL_DEFINITIONS: ReadonlyArray<Omit<ToolDefinition, 'requiredScope'>> = [
    {
        name: 'system_info',
        description:
            'Get HARMONIC API/server, library, radio and analysis status summary. Read-only.',
        inputSchema: NO_ARGS,
        annotations: {readOnlyHint: true, destructiveHint: false, openWorldHint: false}
    },
    {
        name: 'library_get_folders',
        description:
            'Get the music library folders (registered music root folders with availability and track counts, ' +
            'plus historical scanned directories). Read-only.',
        inputSchema: NO_ARGS,
        annotations: {readOnlyHint: true, destructiveHint: false, openWorldHint: false}
    },
    {
        name: 'library_search_tracks',
        description:
            'Search tracks in the local library by style, mood, BPM range, key, valence/arousal range and text, ' +
            'with pagination and sorting. Tags reflect manual label overrides. Tracks without analysis have tags=null. ' +
            'contentId is the stable content hash (sha256:<hex>) or null when not yet computed (search never hashes files). ' +
            'When any tag filter is provided, unanalyzed tracks are excluded unless analyzed:false is requested. Read-only.',
        inputSchema: objectSchema({
            text: {
                type: 'string',
                description: 'Case-insensitive substring match over title, artist, album and fileName.'
            },
            style: {
                type: 'string',
                description: `Style label (case-insensitive). One of: ${LABEL_STYLES.join(', ')}.`
            },
            mood: {
                type: 'string',
                description: `Mood label (case-insensitive). One of: ${LABEL_MOODS.join(', ')}.`
            },
            bpmMin: {type: 'number', minimum: 0, maximum: 400, description: 'Minimum BPM (inclusive).'},
            bpmMax: {type: 'number', minimum: 0, maximum: 400, description: 'Maximum BPM (inclusive).'},
            keyName: {type: 'string', enum: [...KEY_NAMES], description: 'Key pitch class, e.g. C, F#, A.'},
            keyMode: {type: 'string', enum: ['major', 'minor'], description: 'Key mode.'},
            valenceMin: {type: 'number', minimum: -1, maximum: 1},
            valenceMax: {type: 'number', minimum: -1, maximum: 1},
            arousalMin: {type: 'number', minimum: -1, maximum: 1},
            arousalMax: {type: 'number', minimum: -1, maximum: 1},
            analyzed: {
                type: 'boolean',
                description: 'true = analyzed only; false = unanalyzed only; omit = all (or analyzed only when tag filters are present).'
            },
            sort: {type: 'string', enum: [...SEARCH_SORTS], description: 'Sort key (default title).'},
            order: {type: 'string', enum: ['asc', 'desc'], description: 'Sort order (default asc).'},
            limit: {type: 'integer', minimum: 1, maximum: 200, description: 'Page size (default 50, max 200).'},
            offset: {type: 'integer', minimum: 0, maximum: 1000000000}
        }),
        annotations: {readOnlyHint: true, destructiveHint: false, openWorldHint: false}
    },
    {
        name: 'library_similar_tracks',
        description:
            'Recommend tracks similar to a seed track from the local library using the same scoring as radio mode. ' +
            'seed accepts a track reference (fileId, contentId sha256:<hex>, or filePath). Returns up to k candidates ' +
            '(default 10, 1..50), excluding the seed; only tracks currently in the library are returned and tags reflect ' +
            'manual label overrides. pool optionally restricts candidates to the given track references (unanalyzed pool ' +
            'tracks are ignored; unresolvable references fail with TRACK_NOT_FOUND). explain=true adds the weighted score ' +
            'breakdown (emb/style/mood/bpm/key contributions whose sum is score). If the seed is not analyzed or radio ' +
            'data is unavailable, returns an empty results array with reason and hint (not an error). Read-only.',
        inputSchema: objectSchema({
            seed: {
                type: 'string',
                minLength: 1,
                description: 'Seed track reference: fileId, contentId (sha256:<hex>) or filePath.'
            },
            k: {
                type: 'integer',
                minimum: 1,
                maximum: 50,
                description: 'Maximum number of recommendations (default 10, max 50).'
            },
            pool: {
                type: 'array',
                items: {type: 'string', minLength: 1},
                minItems: 1,
                description:
                    'Optional candidate pool of track references (fileId, contentId or filePath). ' +
                    'If omitted, all library tracks are candidates.'
            },
            explain: {
                type: 'boolean',
                description: 'Include per-component score breakdown (emb/style/mood/bpm/key) in each result (default false).'
            }
        }, ['seed']),
        annotations: {readOnlyHint: true, destructiveHint: false, openWorldHint: false}
    },
    {
        name: 'library_list_playlists',
        description: 'List playlists defined in the app library (id, name, description, track count). Read-only.',
        inputSchema: NO_ARGS,
        annotations: {readOnlyHint: true, destructiveHint: false, openWorldHint: false}
    },
    {
        name: 'library_get_playlist',
        description:
            'Get a playlist and its tracks by id or name (exactly one of id/name). Missing track ids are reported. Read-only.',
        inputSchema: objectSchema({
            id: {type: 'string', minLength: 1},
            name: {type: 'string', minLength: 1}
        }),
        annotations: {readOnlyHint: true, destructiveHint: false, openWorldHint: false}
    },
    {
        name: 'library_get_track',
        description:
            'Get full details for one library track: metadata (title/artist/album/albumArtist/genre/year/track/disc/' +
            'duration/bitrate/sampleRate/format/filePath/fileId/fileSize etc.), effective tags with their sources ' +
            '(manual label overrides take priority over analyzed tags; per-field and overall source are manual|analyzed|none), ' +
            'cover info (manual/embedded/local/network; no binary data) and lyrics info (source, format lrc|ttml|plain, ' +
            'content truncated to 4000 chars with truncated flag). Cover/lyrics come from the renderer lookup services ' +
            'used by the player. Provide at least one of fileId / contentId / filePath (lookup order: fileId, ' +
            'contentId, filePath). Read-only.',
        inputSchema: objectSchema({
            fileId: {type: 'string', minLength: 1, description: 'Library fileId (md5 of path + size + mtime).'},
            contentId: {type: 'string', minLength: 1, description: 'Stable content id (sha256:<64 hex>).'},
            filePath: {type: 'string', minLength: 1, description: 'Track file path (exact or normalized: backslashes + case-insensitive).'}
        }),
        annotations: {readOnlyHint: true, destructiveHint: false, openWorldHint: false}
    },
    {
        name: 'library_get_favorites',
        description:
            'List favorite tracks (the heart/favorite list stored in the app renderer as favoriteTrackPaths by filePath). ' +
            'Each item is matched to the library by filePath: in-library items carry library metadata (inLibrary:true); ' +
            'paths not in the library are still returned with basic info and inLibrary:false. Newest order as stored; ' +
            'limit defaults to 20 and max 100. Read-only.',
        inputSchema: objectSchema({
            limit: {type: 'integer', minimum: 1, maximum: 100, description: 'Max items (default 20, max 100).'}
        }),
        annotations: {readOnlyHint: true, destructiveHint: false, openWorldHint: false}
    },
    {
        name: 'library_get_recent',
        description:
            'List recently played tracks (the renderer play history, newest first, each with playTime epoch ms). ' +
            'Entries are enriched from the library by filePath when available (inLibrary:true). ' +
            'limit defaults to 20 and max 100. Read-only.',
        inputSchema: objectSchema({
            limit: {type: 'integer', minimum: 1, maximum: 100, description: 'Max items (default 20, max 100).'}
        }),
        annotations: {readOnlyHint: true, destructiveHint: false, openWorldHint: false}
    },
    {
        name: 'library_set_favorite',
        description:
            'Set or clear the favorite (heart) flag for a library track. The favorite list stays in the renderer ' +
            'localStorage (favoriteTrackPaths by filePath); the currently playing track heart button refreshes immediately. ' +
            'Idempotent: setting the same value again keeps the state and count unchanged. Returns {favorite, count, track}.',
        inputSchema: objectSchema({
            track: {type: 'string', minLength: 1, description: 'Track reference: fileId or filePath.'},
            favorite: {type: 'boolean', description: 'true = add to favorites, false = remove from favorites.'},
            clientRequestId: CLIENT_REQUEST_ID_SCHEMA
        }, ['track', 'favorite']),
        annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false}
    },
    {
        name: 'library_create_playlist',
        description:
            'Create an empty playlist. The name is trimmed; duplicate names (same trimmed name, case-sensitive) ' +
            'return PLAYLIST_NAME_CONFLICT. Saves the library cache and broadcasts library:updated. Returns {playlist} ' +
            'with {id, name, description, trackCount, createdAt, updatedAt}.',
        inputSchema: objectSchema({
            name: {type: 'string', minLength: 1, maxLength: 200, description: 'Playlist name (trimmed, 1-200 chars).'},
            description: {type: 'string', maxLength: 1000, description: 'Optional description (max 1000 chars).'},
            clientRequestId: CLIENT_REQUEST_ID_SCHEMA
        }, ['name']),
        annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: false}
    },
    {
        name: 'library_add_to_playlist',
        description:
            'Add one or more library tracks to a playlist by track reference (fileId or filePath). Provide the playlist ' +
            '(id or name) and exactly one of track (single reference) or tracks (1-200 references). All references are ' +
            'resolved first: any unknown reference fails the whole call with TRACK_NOT_FOUND and nothing is changed. ' +
            'Tracks already in the playlist (or repeated in the request) are skipped and reported in skipped. ' +
            'Saves the library cache and broadcasts library:updated when at least one track is added. ' +
            'Returns {playlist, added, skipped, changed}.',
        inputSchema: objectSchema({
            playlist: PLAYLIST_REF_SCHEMA,
            track: {type: 'string', minLength: 1, description: `A single track reference. ${PLAYLIST_TRACK_REFS_DESC}`},
            tracks: {
                type: 'array',
                items: {type: 'string', minLength: 1},
                minItems: 1,
                maxItems: 200,
                description: `Multiple track references, in order. ${PLAYLIST_TRACK_REFS_DESC}`
            },
            clientRequestId: CLIENT_REQUEST_ID_SCHEMA
        }, ['playlist']),
        annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false}
    },
    {
        name: 'library_remove_from_playlist',
        description:
            'Remove one or more library tracks from a playlist by track reference (fileId or filePath). Provide the ' +
            'playlist (id or name) and exactly one of track (single reference) or tracks (1-200 references). All ' +
            'references are resolved first: any unknown reference fails the whole call with TRACK_NOT_FOUND and nothing ' +
            'is changed. Tracks not currently in the playlist are skipped and reported in skipped. ' +
            'Saves the library cache and broadcasts library:updated when at least one track is removed. ' +
            'Returns {playlist, removed, skipped, changed}.',
        inputSchema: objectSchema({
            playlist: PLAYLIST_REF_SCHEMA,
            track: {type: 'string', minLength: 1, description: `A single track reference. ${PLAYLIST_TRACK_REFS_DESC}`},
            tracks: {
                type: 'array',
                items: {type: 'string', minLength: 1},
                minItems: 1,
                maxItems: 200,
                description: `Multiple track references, in order. ${PLAYLIST_TRACK_REFS_DESC}`
            },
            clientRequestId: CLIENT_REQUEST_ID_SCHEMA
        }, ['playlist']),
        annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false}
    },
    {
        name: 'library_rename_playlist',
        description:
            'Rename a playlist (id or name) to newName (trimmed, 1-200 chars). Renaming to the same trimmed name is a ' +
            'no-op with changed:false. A name already used by another playlist returns PLAYLIST_NAME_CONFLICT. ' +
            'Saves the library cache and broadcasts library:updated when changed. Returns {playlist, changed}.',
        inputSchema: objectSchema({
            playlist: PLAYLIST_REF_SCHEMA,
            newName: {type: 'string', minLength: 1, maxLength: 200, description: 'New playlist name (trimmed, 1-200 chars).'},
            clientRequestId: CLIENT_REQUEST_ID_SCHEMA
        }, ['playlist', 'newName']),
        annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false}
    },
    {
        name: 'library_add_tracks',
        description:
            'Add local audio files to the library by absolute path (existing paths are reported, not duplicated). ' +
            'Optionally triggers one incremental analysis run when analyze is true (default) and the analysis environment is ready. ' +
            'Files outside registered library folders are added but cannot be analyzed until their folder is registered. ' +
            'Runs as an in-memory job: returns the legacy result plus jobId by default (wait=true); ' +
            'wait=false returns a job snapshot immediately; waitMs caps the synchronous wait.',
        inputSchema: objectSchema({
            paths: {
                type: 'array',
                items: {type: 'string', minLength: 1},
                minItems: 1,
                maxItems: 500,
                description: 'Absolute local file paths.'
            },
            analyze: {type: 'boolean', description: 'Trigger incremental analysis after adding (default true).'},
            ...JOB_WAIT_SCHEMA_PROPERTIES,
            clientRequestId: CLIENT_REQUEST_ID_SCHEMA
        }, ['paths']),
        annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: false}
    },
    {
        name: 'library_add_folder',
        description:
            'Recursively scan a local folder and add its audio files to the library. By default also registers it as a ' +
            'music library root folder (needed for analysis) and triggers incremental analysis when files are added. ' +
            'Runs as an in-memory job: returns the legacy result plus jobId by default (wait=true); wait=false returns ' +
            'a job snapshot immediately; waitMs caps the synchronous wait. Cancellation stops after the current batch.',
        inputSchema: objectSchema({
            path: {type: 'string', minLength: 1, description: 'Absolute local directory path.'},
            register: {type: 'boolean', description: 'Register as a music library root folder (default true).'},
            analyze: {type: 'boolean', description: 'Trigger incremental analysis after adding (default true).'},
            ...JOB_WAIT_SCHEMA_PROPERTIES,
            clientRequestId: CLIENT_REQUEST_ID_SCHEMA
        }, ['path']),
        annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: false}
    },
    {
        name: 'analysis_status',
        description: 'Get a summary of the analysis pipeline status (running/phase, environment state, progress). Read-only.',
        inputSchema: NO_ARGS,
        annotations: {readOnlyHint: true, destructiveHint: false, openWorldHint: false}
    },
    {
        name: 'analysis_run',
        description:
            'Start an incremental library analysis run (never installs the analysis environment). Tracked as an in-memory ' +
            'job: default wait=true returns {started, status, jobId} as soon as the run start is attempted and the job ' +
            'continues in the background (poll job_status for completion); wait=false returns a job snapshot immediately; ' +
            'waitMs waits up to that many ms for the whole analysis to finish.',
        inputSchema: objectSchema({
            ...JOB_WAIT_SCHEMA_PROPERTIES,
            clientRequestId: CLIENT_REQUEST_ID_SCHEMA
        }),
        annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: false}
    },
    {
        name: 'playlist_play',
        description:
            'Play a playlist (existing app playlist by name/id, or explicit track references: fileId, contentId or filePath). ' +
            'Exactly one of playlist/tracks is required. queueMode controls how the queue is changed: ' +
            'replace (default) replaces the queue and starts playback immediately using mode/start; ' +
            'append appends tracks to the end of the queue without interrupting playback; ' +
            'insertNext inserts tracks right after the current track without interrupting playback. ' +
            'For append/insertNext, do not pass mode/start/explore/persistExplore (the current mode and playback state are kept). ' +
            'mode defaults to sequence (sequential loop; next from the last track wraps to the first); ' +
            'other modes: shuffle (random), repeat-one (single track loop), radio (similarity radio). ' +
            'start defaults to index 0. For radio, explore is request-scoped unless persistExplore=true ' +
            '(persistExplore=true writes the app radio explore setting).',
        inputSchema: objectSchema({
            playlist: {
                description:
                    'Existing playlist: a string (id, exact name, or unique case-insensitive name) or an object {id?|name?}.',
                anyOf: [
                    {type: 'string', minLength: 1},
                    objectSchema({
                        id: {type: 'string', minLength: 1},
                        name: {type: 'string', minLength: 1}
                    })
                ]
            } as JsonSchema,
            tracks: {
                type: 'array',
                items: {type: 'string', minLength: 1},
                minItems: 1,
                description: `Explicit track list. ${PLAYBACK_TRACK_REF_DESC}`
            },
            mode: {type: 'string', enum: [...PLAY_MODES], description: 'Playback mode (default sequence = sequential loop).'},
            start: {
                description: 'Start position: 0-based index (number) or a track reference string (fileId, contentId or filePath). Default 0.',
                anyOf: [
                    {type: 'integer', minimum: 0},
                    {type: 'string', minLength: 1}
                ]
            } as JsonSchema,
            explore: {
                type: 'number',
                minimum: 0,
                maximum: 1,
                description:
                    'Radio exploration 0..1 (only with queueMode=replace and mode=radio). Request-scoped by default; ' +
                    'set persistExplore=true to also save it as the app radio explore setting.'
            },
            persistExplore: {
                type: 'boolean',
                description: 'Only with queueMode=replace and mode=radio: persist explore as the app radio setting (default false).'
            },
            queueMode: {
                type: 'string',
                enum: [...QUEUE_MODES],
                description: 'replace (default) | append | insertNext. append/insertNext do not start playback or change mode.'
            },
            clientRequestId: CLIENT_REQUEST_ID_SCHEMA
        }),
        annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: false}
    },
    {
        name: 'playback_get_state',
        description:
            'Get the current playback state: playing/paused, current track, position, duration, volume, mode, queue length, ' +
            'monotonic revision, and a lightweight upcoming preview (upcoming/upcomingCount/upcomingMode). ' +
            'includeQueue=true returns at most queueLimit queue entries (default 50, max 500). Read-only.',
        inputSchema: objectSchema({
            includeQueue: {type: 'boolean', description: 'Include queue entries (default false).'},
            queueLimit: {type: 'integer', minimum: 1, maximum: 500, description: 'Max queue items returned when includeQueue=true (default 50, max 500).'},
            upcomingLimit: {type: 'integer', minimum: 0, maximum: 20, description: 'Max upcoming preview entries (default 3, max 20).'}
        }),
        annotations: {readOnlyHint: true, destructiveHint: false, openWorldHint: false}
    },
    {
        name: 'playback_play',
        description: 'Start or resume playback of the current queue/track.',
        inputSchema: WRITE_NO_ARGS,
        annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: false}
    },
    {
        name: 'playback_pause',
        description: 'Pause playback.',
        inputSchema: WRITE_NO_ARGS,
        annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false}
    },
    {
        name: 'playback_toggle',
        description: 'Toggle between play and pause.',
        inputSchema: WRITE_NO_ARGS,
        annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: false}
    },
    {
        name: 'playback_next',
        description: 'Skip to the next track and start playing it.',
        inputSchema: WRITE_NO_ARGS,
        annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: false}
    },
    {
        name: 'playback_previous',
        description: 'Go to the previous track and start playing it.',
        inputSchema: WRITE_NO_ARGS,
        annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: false}
    },
    {
        name: 'playback_seek',
        description: 'Seek the current track to an absolute position in seconds.',
        inputSchema: objectSchema({
            position: {type: 'number', minimum: 0, description: 'Target position in seconds.'},
            clientRequestId: CLIENT_REQUEST_ID_SCHEMA
        }, ['position']),
        annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: false}
    },
    {
        name: 'playback_set_volume',
        description: 'Set playback volume (0..1).',
        inputSchema: objectSchema({
            volume: {type: 'number', minimum: 0, maximum: 1},
            clientRequestId: CLIENT_REQUEST_ID_SCHEMA
        }, ['volume']),
        annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false}
    },
    {
        name: 'playback_set_mode',
        description:
            'Change the playback mode without changing the queue: sequence (sequential loop), shuffle, repeat-one or radio. ' +
            'Switching to radio regenerates the queue from the current queue (existing behavior).',
        inputSchema: objectSchema({
            mode: {type: 'string', enum: [...PLAY_MODES]},
            clientRequestId: CLIENT_REQUEST_ID_SCHEMA
        }, ['mode']),
        annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: false}
    },
    {
        name: 'playback_play_track',
        description:
            'Play one specific library track (track reference: fileId, contentId or filePath). queueMode=insertNext (default): ' +
            'if the track is already in the current queue, jump to it and play without changing the queue; otherwise insert ' +
            'it right after the current track and play it, preserving the rest of the queue. queueMode=replace: replace the ' +
            'queue with this single track and play it. In radio mode the existing radio reorder behavior still applies asynchronously.',
        inputSchema: objectSchema({
            track: {type: 'string', minLength: 1, description: 'Track reference: fileId, contentId or filePath.'},
            queueMode: {
                type: 'string',
                enum: ['insertNext', 'replace'],
                description: 'insertNext (default): keep the rest of the queue; replace: queue becomes only this track.'
            },
            clientRequestId: CLIENT_REQUEST_ID_SCHEMA
        }, ['track']),
        annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: false}
    },
    {
        name: 'playback_insert_next',
        description:
            'Insert one or more tracks right after the current track (next-up) without changing the current track, ' +
            'playback state or the rest of the queue order. Provide exactly one of track (single reference) or tracks ' +
            '(list of references). Does not start playback; in an empty queue the tracks become the queue with no current track.',
        inputSchema: objectSchema({
            track: {type: 'string', minLength: 1, description: 'A single track reference (fileId, contentId or filePath).'},
            tracks: {
                type: 'array',
                items: {type: 'string', minLength: 1},
                minItems: 1,
                maxItems: 200,
                description: 'Multiple track references (fileId, contentId or filePath), in order.'
            },
            clientRequestId: CLIENT_REQUEST_ID_SCHEMA
        }),
        annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: false}
    },
    {
        name: 'playback_jump_to',
        description:
            'Jump to a track already in the current queue and start playing it without changing queue order. ' +
            'target is a 0-based queue index (integer) or a track reference (fileId/contentId/filePath) present in the queue.',
        inputSchema: objectSchema({
            target: {
                description: '0-based queue index (integer) or a track reference string (fileId, contentId or filePath).',
                anyOf: [
                    {type: 'integer', minimum: 0},
                    {type: 'string', minLength: 1}
                ]
            } as JsonSchema,
            clientRequestId: CLIENT_REQUEST_ID_SCHEMA
        }, ['target']),
        annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: false}
    },
    {
        name: 'playback_remove_from_queue',
        description:
            'Remove one track from the current queue by 0-based index (integer) or track reference (fileId/contentId/filePath). ' +
            'Removing a non-current track only adjusts the queue and currentIndex. Removing the current track stops it; ' +
            'if other tracks remain, the next track (or the new last track if it was last) becomes current and is loaded, ' +
            'and if playback was active it starts playing. If the queue becomes empty, playback stops and current is cleared.',
        inputSchema: objectSchema({
            target: {
                description: '0-based queue index (integer) or a track reference string (fileId, contentId or filePath).',
                anyOf: [
                    {type: 'integer', minimum: 0},
                    {type: 'string', minLength: 1}
                ]
            } as JsonSchema,
            clientRequestId: CLIENT_REQUEST_ID_SCHEMA
        }, ['target']),
        annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: false}
    },
    {
        name: 'playback_get_operation',
        description:
            'Get the status/result of a playlist_play operation by operationId (returned by playlist_play, including in ' +
            'TIMEOUT error details). Operation records are in-memory in the renderer and expire after about 1 hour or ' +
            'on app/renderer restart. Read-only.',
        inputSchema: objectSchema({
            operationId: {type: 'string', minLength: 1, maxLength: 128}
        }, ['operationId']),
        annotations: {readOnlyHint: true, destructiveHint: false, openWorldHint: false}
    },
    {
        name: 'job_status',
        description:
            'Get the status/phase/progress counters, result or error of an in-memory job created by library_add_tracks, ' +
            'library_add_folder or analysis_run. Jobs are lost on app restart and expire after about 1 hour (max 100 ' +
            'entries). Read-only.',
        inputSchema: objectSchema({
            jobId: {type: 'string', minLength: 1, maxLength: 128, description: 'Job id returned by a long-running tool call.'}
        }, ['jobId']),
        annotations: {readOnlyHint: true, destructiveHint: false, openWorldHint: false}
    },
    {
        name: 'job_cancel',
        description:
            'Request cancellation of a job by jobId. Cancellable jobs stop after the current batch/item and finish as ' +
            '"canceled" (queued jobs cancel immediately). analysis_run cannot be interrupted: cancelRequested=true and ' +
            'status="canceling" are reported until the current analysis run ends, then the job becomes "canceled". ' +
            'Completed/failed/canceled/unknown jobs are returned unchanged / NOT_FOUND; repeated calls are idempotent.',
        inputSchema: objectSchema({
            jobId: {type: 'string', minLength: 1, maxLength: 128, description: 'Job id to cancel.'},
            clientRequestId: CLIENT_REQUEST_ID_SCHEMA
        }, ['jobId']),
        annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false}
    },
    {
        name: 'playback_cancel_pending',
        description:
            'Cancel renderer write commands that are queued but not yet started (the command currently executing is not ' +
            'aborted). Returns {cancelledCount, cancelled}: count plus a lightweight summary per cancelled command; ' +
            'returns 0 and [] when nothing is pending. Supports clientRequestId idempotency.',
        inputSchema: WRITE_NO_ARGS,
        annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false}
    },
    {
        name: 'playback_wait_for_change',
        description:
            'Long-poll for playback state changes. Waits until the monotonic state revision is greater than ' +
            'sinceRevision or timeoutMs elapses (default 10000, max 25000; 0 checks the current revision immediately). ' +
            'Returns {changed:true, revision, state} as soon as the track, play/pause state, queue or mode changes ' +
            '(position ticks are ignored), or {changed:false, revision, state} on timeout. state has the same ' +
            'lightweight shape as playback_get_state (without queue). Read-only; not cached by clientRequestId.',
        inputSchema: objectSchema({
            sinceRevision: {
                type: 'integer',
                minimum: 0,
                description: 'Return changed:true immediately when the current revision is greater than this value.'
            },
            timeoutMs: {
                type: 'integer',
                minimum: 0,
                maximum: 25000,
                description: 'Wait timeout in milliseconds (0..25000, default 10000). 0 returns the current revision immediately.'
            }
        }, ['sinceRevision']),
        annotations: {readOnlyHint: true, destructiveHint: false, openWorldHint: false}
    }
] as const;

const ADMIN_ONLY_TOOLS: ReadonlySet<string> = new Set([
    'library_add_tracks',
    'library_add_folder',
    'analysis_run'
]);

export const TOOL_DEFINITIONS: readonly ToolDefinition[] = BASE_TOOL_DEFINITIONS.map(definition => ({
    ...definition,
    requiredScope: ADMIN_ONLY_TOOLS.has(definition.name) ? 'admin' : 'control'
}));

const DEFINITION_MAP = new Map<string, ToolDefinition>(TOOL_DEFINITIONS.map(d => [d.name, d]));

export function getToolDefinition(name: string): ToolDefinition | undefined {
    return DEFINITION_MAP.get(name);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function typeMatches(type: JsonSchemaType, value: unknown): boolean {
    switch (type) {
        case 'object':
            return isPlainObject(value);
        case 'array':
            return Array.isArray(value);
        case 'string':
            return typeof value === 'string';
        case 'number':
            return typeof value === 'number' && Number.isFinite(value);
        case 'integer':
            return typeof value === 'number' && Number.isInteger(value);
        case 'boolean':
            return typeof value === 'boolean';
        case 'null':
            return value === null;
        default:
            return false;
    }
}

function describePath(base: string): string {
    return base || 'arguments';
}

function validateValue(schema: JsonSchema, value: unknown, path: string, errors: string[]): void {
    if (schema.anyOf) {
        const matches = schema.anyOf.some(branch => {
            const branchErrors: string[] = [];
            validateValue(branch, value, path, branchErrors);
            return branchErrors.length === 0;
        });
        if (!matches) {
            errors.push(`${describePath(path)}: does not match any allowed form`);
            return;
        }
    }

    if (schema.enum && !schema.enum.some(v => v === value)) {
        errors.push(`${describePath(path)}: must be one of ${schema.enum.map(v => JSON.stringify(v)).join(', ')}`);
        return;
    }

    if (schema.type) {
        const types = Array.isArray(schema.type) ? schema.type : [schema.type];
        if (!types.some(t => typeMatches(t, value))) {
            errors.push(`${describePath(path)}: expected ${types.join(' | ')}`);
            return;
        }
    }

    if (typeof value === 'string') {
        if (schema.minLength !== undefined && value.length < schema.minLength) {
            errors.push(`${describePath(path)}: must be at least ${schema.minLength} characters`);
        }
        if (schema.maxLength !== undefined && value.length > schema.maxLength) {
            errors.push(`${describePath(path)}: must be at most ${schema.maxLength} characters`);
        }
    }

    if (typeof value === 'number') {
        if (schema.minimum !== undefined && value < schema.minimum) {
            errors.push(`${describePath(path)}: must be >= ${schema.minimum}`);
        }
        if (schema.maximum !== undefined && value > schema.maximum) {
            errors.push(`${describePath(path)}: must be <= ${schema.maximum}`);
        }
    }

    if (Array.isArray(value)) {
        if (schema.minItems !== undefined && value.length < schema.minItems) {
            errors.push(`${describePath(path)}: must contain at least ${schema.minItems} items`);
        }
        if (schema.maxItems !== undefined && value.length > schema.maxItems) {
            errors.push(`${describePath(path)}: must contain at most ${schema.maxItems} items`);
        }
        if (schema.items) {
            value.forEach((entry, index) => {
                validateValue(schema.items as JsonSchema, entry, `${path}[${index}]`, errors);
            });
        }
    }

    if (isPlainObject(value)) {
        const properties = schema.properties || {};
        for (const required of schema.required || []) {
            if (!(required in value)) {
                errors.push(`${describePath(path ? `${path}.${required}` : required)}: is required`);
            }
        }
        for (const [key, child] of Object.entries(value)) {
            const childSchema = properties[key];
            if (childSchema) {
                validateValue(childSchema, child, path ? `${path}.${key}` : key, errors);
            } else if (schema.additionalProperties === false) {
                errors.push(`${describePath(path ? `${path}.${key}` : key)}: is not allowed`);
            }
        }
    }
}

export interface ArgumentsValidation {
    ok: boolean;
    value?: Record<string, unknown>;
    message?: string;
    details?: string[];
}

export function validateToolArguments(definition: ToolDefinition, rawArgs: unknown): ArgumentsValidation {
    if (rawArgs === undefined || rawArgs === null) {
        rawArgs = {};
    }
    const errors: string[] = [];
    if (!isPlainObject(rawArgs)) {
        return {ok: false, message: 'Arguments must be a JSON object', details: ['arguments: expected object']};
    }
    validateValue(definition.inputSchema, rawArgs, '', errors);
    if (errors.length > 0) {
        return {ok: false, message: `Invalid arguments: ${errors[0]}`, details: errors.slice(0, 20)};
    }
    return {ok: true, value: rawArgs};
}

interface IdempotencyEntry {
    tool: string;
    argsHash: string;
    expiresAt: number;
    result?: ToolCallResult;
    promise?: Promise<ToolCallResult>;
}

function stableStringify(value: unknown): string {
    if (value === null || typeof value !== 'object') {
        return JSON.stringify(value) ?? 'null';
    }
    if (Array.isArray(value)) {
        return `[${value.map(stableStringify).join(',')}]`;
    }
    const object = value as Record<string, unknown>;
    const keys = Object.keys(object).filter(key => object[key] !== undefined).sort();
    return `{${keys.map(key => `${JSON.stringify(key)}:${stableStringify(object[key])}`).join(',')}}`;
}

function hashToolArgs(args: Record<string, unknown>): string {
    return crypto.createHash('sha256').update(stableStringify(args), 'utf8').digest('hex');
}

/**
 * 工具注册与执行。业务模块通过 `register(name, handler)` 绑定实现；
 * 未绑定的工具（理论上启动组装完成后不应存在）调用时返回 INTERNAL。
 *
 * 分层职责（P0）：
 * - 权限：`call(name, args, {scope})` 校验 requiredScope；`list(scope)` 按 scope 过滤可见工具；
 * - 幂等：写工具的 `clientRequestId` 在进入 schema 校验前被提取，同一 (scope, tool, 键, 参数哈希)
 *   重复/并发调用只执行一次并返回首次结果；同键不同参数返回 INVALID_ARGUMENT（details.reason=IDEMPOTENCY_KEY_CONFLICT）；
 * - 审计：每次已知工具调用结束都会触发 observer（含权限/参数错误与缓存重放），由上层写入审计日志。
 */
export class ToolRegistry {
    private readonly handlers = new Map<string, ToolHandler>();
    private readonly idempotency = new Map<string, IdempotencyEntry>();
    private readonly options: ToolRegistryOptions;
    private readonly now: () => number;

    constructor(options: ToolRegistryOptions = {}) {
        this.options = options;
        this.now = options.now ?? (() => Date.now());
    }

    register(name: string, handler: ToolHandler): void {
        if (!DEFINITION_MAP.has(name)) {
            throw new Error(`Unknown tool definition: ${name}`);
        }
        if (this.handlers.has(name)) {
            throw new Error(`Tool already registered: ${name}`);
        }
        this.handlers.set(name, handler);
    }

    has(name: string): boolean {
        return this.handlers.has(name);
    }

    /** scope 缺省返回全部工具定义（内部/测试）；control 只返回允许 control 令牌调用的工具。 */
    list(scope?: AgentTokenScope): ToolDefinition[] {
        const defs = scope === 'control'
            ? TOOL_DEFINITIONS.filter(def => def.requiredScope === 'control')
            : TOOL_DEFINITIONS;
        return defs.map(def => ({
            name: def.name,
            description: def.description,
            inputSchema: def.inputSchema,
            annotations: def.annotations,
            requiredScope: def.requiredScope
        }));
    }

    async call(name: string, rawArgs: unknown, context: ToolCallContext = {}): Promise<ToolCallResult> {
        const startedAt = this.now();
        const definition = DEFINITION_MAP.get(name);
        if (!definition) {
            return {ok: false, error: {code: 'NOT_FOUND', message: `Unknown tool: ${name}`}};
        }
        const scope = context.scope;
        const effectiveScope: AgentTokenScope | 'unknown' = scope ?? 'unknown';
        const readOnly = definition.annotations.readOnlyHint === true;

        if (rawArgs !== undefined && rawArgs !== null && !isPlainObject(rawArgs)) {
            const error = {code: 'INVALID_ARGUMENT', message: 'Arguments must be a JSON object', details: ['arguments: expected object']};
            this.observe({
                tool: name, args: {}, scope: effectiveScope, readOnly, ok: false, error, errorCode: error.code,
                durationMs: this.now() - startedAt
            });
            return {ok: false, error};
        }

        const originalArgs: Record<string, unknown> = isPlainObject(rawArgs) ? {...rawArgs} : {};
        let clientRequestId: string | undefined;
        if (Object.prototype.hasOwnProperty.call(originalArgs, 'clientRequestId')) {
            const rawRequestId = originalArgs.clientRequestId;
            delete originalArgs.clientRequestId;
            if (typeof rawRequestId !== 'string' || rawRequestId.length < 1 || rawRequestId.length > 128) {
                const error = {
                    code: 'INVALID_ARGUMENT',
                    message: 'Invalid arguments: clientRequestId: must be a string of 1-128 characters',
                    details: ['clientRequestId: must be a string of 1-128 characters']
                };
                this.observe({
                    tool: name, args: originalArgs, scope: effectiveScope, readOnly, ok: false, error, errorCode: error.code,
                    durationMs: this.now() - startedAt
                });
                return {ok: false, error};
            }
            clientRequestId = rawRequestId;
        }

        if (scope && definition.requiredScope === 'admin' && scope !== 'admin') {
            const error = {
                code: 'FORBIDDEN',
                message: `Tool ${name} requires admin scope`,
                details: {requiredScope: 'admin', scope}
            };
            this.observe({
                tool: name, args: originalArgs, scope: effectiveScope, readOnly, ok: false, error, errorCode: error.code,
                durationMs: this.now() - startedAt
            });
            return {ok: false, error};
        }

        const handler = this.handlers.get(name);
        if (!handler) {
            const error = {code: 'INTERNAL', message: `Tool handler is not registered: ${name}`};
            this.observe({
                tool: name, args: originalArgs, scope: effectiveScope, readOnly, ok: false, error, errorCode: error.code,
                durationMs: this.now() - startedAt
            });
            return {ok: false, error};
        }

        const validation = validateToolArguments(definition, originalArgs);
        if (!validation.ok || !validation.value) {
            const error = {
                code: 'INVALID_ARGUMENT',
                message: validation.message || 'Invalid arguments',
                details: validation.details
            };
            this.observe({
                tool: name, args: originalArgs, scope: effectiveScope, readOnly, ok: false, error, errorCode: error.code,
                durationMs: this.now() - startedAt
            });
            return {ok: false, error};
        }
        const args = validation.value;

        if (clientRequestId && !readOnly) {
            const now = this.now();
            this.pruneIdempotency(now);
            const key = `${scope ?? 'unscoped'}:${name}:${clientRequestId}`;
            const argsHash = hashToolArgs(args);
            const existing = this.idempotency.get(key);
            if (existing && existing.expiresAt > now) {
                if (existing.tool !== name || existing.argsHash !== argsHash) {
                    const error = {
                        code: 'INVALID_ARGUMENT',
                        message: 'clientRequestId was already used with different arguments',
                        details: {clientRequestId, reason: 'IDEMPOTENCY_KEY_CONFLICT'}
                    };
                    this.observe({
                        tool: name, args, scope: effectiveScope, readOnly, ok: false, error, errorCode: error.code,
                        durationMs: this.now() - startedAt
                    });
                    return {ok: false, error};
                }
                let result: ToolCallResult;
                if (existing.result) {
                    result = existing.result;
                } else if (existing.promise) {
                    result = await existing.promise;
                } else {
                    result = {ok: false, error: {code: 'INTERNAL', message: 'Idempotency entry is not available'}};
                }
                this.observe({
                    tool: name, args, scope: effectiveScope, readOnly,
                    ok: result.ok,
                    data: result.ok ? result.data : undefined,
                    error: result.ok ? undefined : result.error,
                    errorCode: result.ok ? undefined : result.error.code,
                    durationMs: this.now() - startedAt,
                    replayed: true
                });
                return result;
            }

            const invocation = this.invokeHandler(definition, name, handler, args, effectiveScope);
            const resultPromise = invocation.then(outcome => outcome.result);
            const entry: IdempotencyEntry = {
                tool: name,
                argsHash,
                expiresAt: now + IDEMPOTENCY_TTL_MS,
                promise: resultPromise
            };
            this.idempotency.set(key, entry);
            this.trimIdempotency();
            const outcome = await invocation;
            entry.result = outcome.result;
            entry.promise = undefined;
            entry.expiresAt = this.now() + IDEMPOTENCY_TTL_MS;
            this.observe({
                tool: name, args, scope: effectiveScope, readOnly,
                ok: outcome.result.ok,
                data: outcome.result.ok ? outcome.result.data : undefined,
                error: outcome.result.ok ? undefined : outcome.result.error,
                errorCode: outcome.result.ok ? undefined : outcome.result.error.code,
                durationMs: this.now() - startedAt,
                before: outcome.before
            });
            return outcome.result;
        }

        const outcome = await this.invokeHandler(definition, name, handler, args, effectiveScope);
        this.observe({
            tool: name, args, scope: effectiveScope, readOnly,
            ok: outcome.result.ok,
            data: outcome.result.ok ? outcome.result.data : undefined,
            error: outcome.result.ok ? undefined : outcome.result.error,
            errorCode: outcome.result.ok ? undefined : outcome.result.error.code,
            durationMs: this.now() - startedAt,
            before: outcome.before
        });
        return outcome.result;
    }

    private observe(event: ToolCallObserverEvent): void {
        if (!this.options.observer) return;
        try {
            this.options.observer(event);
        } catch (error) {
            console.warn('⚠️ Agent 审计观察器执行失败:', error instanceof Error ? error.message : String(error));
        }
    }

    private async invokeHandler(
        definition: ToolDefinition,
        name: string,
        handler: ToolHandler,
        args: Record<string, unknown>,
        scope: AgentTokenScope | 'unknown'
    ): Promise<{result: ToolCallResult; before?: unknown}> {
        let before: unknown;
        if (definition.annotations.readOnlyHint !== true && this.options.beforeCall) {
            try {
                before = await this.options.beforeCall({tool: name, definition, args, scope});
            } catch {
                before = undefined;
            }
        }
        try {
            const data = await handler(args);
            return {result: {ok: true, data}, before};
        } catch (error) {
            if (error instanceof ToolError) {
                return {
                    result: {ok: false, error: {code: error.code, message: error.message, details: error.details}},
                    before
                };
            }
            // 不把内部异常堆栈泄漏给客户端；只记一行摘要（不含参数/令牌）。
            console.error(`❌ Agent 工具执行失败 ${name}:`, error instanceof Error ? error.message : String(error));
            return {
                result: {ok: false, error: {code: 'INTERNAL', message: `Internal error while executing tool: ${name}`}},
                before
            };
        }
    }

    private pruneIdempotency(now: number): void {
        for (const [key, entry] of this.idempotency) {
            if (!entry.promise && entry.expiresAt <= now) {
                this.idempotency.delete(key);
            }
        }
    }

    private trimIdempotency(): void {
        while (this.idempotency.size > IDEMPOTENCY_MAX_ENTRIES) {
            let evicted = false;
            for (const [key, entry] of this.idempotency) {
                if (entry.promise) continue;
                this.idempotency.delete(key);
                evicted = true;
                break;
            }
            if (!evicted) break;
        }
    }
}
