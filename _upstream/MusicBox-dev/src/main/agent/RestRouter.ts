/**
 * REST 路由（纯 Node）：/api/v1/* → ToolRegistry 工具调用。
 *
 * 路由表与 docs/33 §3.3 的工具表一一对应；GET 查询串按工具 JSON Schema 做 number/boolean 类型转换，
 * POST 请求体即工具参数；响应统一 `{ok:true,data}` / `{ok:false,error}` + 合适的 HTTP 状态码。
 */

import {getToolDefinition, type JsonSchema, type ToolRegistry} from './ToolRegistry';
import type {AgentTokenScope} from './contracts';

type HttpMethod = 'GET' | 'POST';

interface ToolRoute {
    method: HttpMethod;
    path: string;
    tool: string;
}

export const AGENT_REST_ROUTES: readonly ToolRoute[] = [
    {method: 'GET', path: '/api/v1/system', tool: 'system_info'},
    {method: 'GET', path: '/api/v1/library/folders', tool: 'library_get_folders'},
    {method: 'GET', path: '/api/v1/library/tracks', tool: 'library_search_tracks'},
    {method: 'GET', path: '/api/v1/library/similar', tool: 'library_similar_tracks'},
    {method: 'GET', path: '/api/v1/library/tracks/detail', tool: 'library_get_track'},
    {method: 'GET', path: '/api/v1/library/playlists', tool: 'library_list_playlists'},
    {method: 'GET', path: '/api/v1/library/playlists/lookup', tool: 'library_get_playlist'},
    {method: 'POST', path: '/api/v1/library/playlists/create', tool: 'library_create_playlist'},
    {method: 'POST', path: '/api/v1/library/playlists/add-tracks', tool: 'library_add_to_playlist'},
    {method: 'POST', path: '/api/v1/library/playlists/remove-tracks', tool: 'library_remove_from_playlist'},
    {method: 'POST', path: '/api/v1/library/playlists/rename', tool: 'library_rename_playlist'},
    {method: 'GET', path: '/api/v1/library/favorites', tool: 'library_get_favorites'},
    {method: 'POST', path: '/api/v1/library/favorites/set', tool: 'library_set_favorite'},
    {method: 'GET', path: '/api/v1/library/recent', tool: 'library_get_recent'},
    {method: 'POST', path: '/api/v1/library/tracks', tool: 'library_add_tracks'},
    {method: 'POST', path: '/api/v1/library/folders', tool: 'library_add_folder'},
    {method: 'GET', path: '/api/v1/analysis/status', tool: 'analysis_status'},
    {method: 'POST', path: '/api/v1/analysis/run', tool: 'analysis_run'},
    {method: 'GET', path: '/api/v1/jobs/status', tool: 'job_status'},
    {method: 'POST', path: '/api/v1/jobs/cancel', tool: 'job_cancel'},
    {method: 'POST', path: '/api/v1/player/playlist', tool: 'playlist_play'},
    {method: 'GET', path: '/api/v1/player/state', tool: 'playback_get_state'},
    {method: 'POST', path: '/api/v1/player/play', tool: 'playback_play'},
    {method: 'POST', path: '/api/v1/player/pause', tool: 'playback_pause'},
    {method: 'POST', path: '/api/v1/player/toggle', tool: 'playback_toggle'},
    {method: 'POST', path: '/api/v1/player/next', tool: 'playback_next'},
    {method: 'POST', path: '/api/v1/player/previous', tool: 'playback_previous'},
    {method: 'POST', path: '/api/v1/player/seek', tool: 'playback_seek'},
    {method: 'POST', path: '/api/v1/player/volume', tool: 'playback_set_volume'},
    {method: 'POST', path: '/api/v1/player/mode', tool: 'playback_set_mode'},
    {method: 'POST', path: '/api/v1/player/play-track', tool: 'playback_play_track'},
    {method: 'POST', path: '/api/v1/player/queue/insert-next', tool: 'playback_insert_next'},
    {method: 'POST', path: '/api/v1/player/queue/jump', tool: 'playback_jump_to'},
    {method: 'POST', path: '/api/v1/player/queue/remove', tool: 'playback_remove_from_queue'},
    {method: 'GET', path: '/api/v1/player/operation', tool: 'playback_get_operation'},
    {method: 'POST', path: '/api/v1/player/cancel-pending', tool: 'playback_cancel_pending'},
    {method: 'GET', path: '/api/v1/player/wait', tool: 'playback_wait_for_change'}
];

export interface RestHttpResult {
    status: number;
    headers?: Record<string, string>;
    body?: unknown;
}

const ROUTE_MAP = new Map<string, ToolRoute>(AGENT_REST_ROUTES.map(route => [`${route.method} ${route.path}`, route]));

function normalizePathname(pathname: string): string {
    if (pathname.length > 1 && pathname.endsWith('/')) {
        return pathname.slice(0, -1);
    }
    return pathname;
}

function schemaTypes(schema: JsonSchema): string[] {
    if (!schema.type) return [];
    return Array.isArray(schema.type) ? schema.type : [schema.type];
}

function coerceQueryScalar(schema: JsonSchema | undefined, raw: string): unknown {
    if (!schema) return raw;
    const types = schemaTypes(schema);
    const wantsNumber = types.includes('number') || types.includes('integer');
    const wantsBoolean = types.includes('boolean');
    const wantsString = types.includes('string');
    if (wantsBoolean && !wantsString) {
        const lower = raw.trim().toLowerCase();
        if (lower === 'true' || lower === '1') return true;
        if (lower === 'false' || lower === '0') return false;
        return raw;
    }
    if (wantsNumber && !wantsString) {
        if (raw.trim() === '') return raw;
        const value = Number(raw);
        return Number.isFinite(value) ? value : raw;
    }
    return raw;
}

/** 按工具 inputSchema 把 URLSearchParams 转成参数对象；未知参数原样透传交给 ToolRegistry 报 INVALID_ARGUMENT */
export function queryToToolArgs(toolName: string, searchParams: URLSearchParams): Record<string, unknown> {
    const definition = getToolDefinition(toolName);
    const properties = definition?.inputSchema.properties ?? {};
    const args: Record<string, unknown> = {};
    const seen = new Set<string>();
    for (const [key, raw] of searchParams) {
        const schema = properties[key];
        if (!schema) {
            if (!seen.has(key)) {
                args[key] = raw;
                seen.add(key);
            }
            continue;
        }
        const types = schemaTypes(schema);
        if (types.includes('array') && !types.includes('string')) {
            if (!seen.has(key)) {
                args[key] = [];
                seen.add(key);
            }
            const list = args[key] as unknown[];
            list.push(coerceQueryScalar(schema.items, raw));
            continue;
        }
        if (!seen.has(key)) {
            args[key] = coerceQueryScalar(schema, raw);
            seen.add(key);
        }
    }
    return args;
}

export function httpStatusForToolError(code: string): number {
    switch (code) {
        case 'INVALID_ARGUMENT':
            return 400;
        case 'TRACK_NOT_FOUND':
        case 'PLAYLIST_NOT_FOUND':
        case 'NOT_FOUND':
            return 404;
        case 'PLAYLIST_AMBIGUOUS':
        case 'PLAYLIST_NAME_CONFLICT':
        case 'QUEUE_EMPTY':
        case 'BUSY':
        case 'CANCELLED':
            return 409;
        case 'UNAUTHORIZED':
            return 401;
        case 'FORBIDDEN':
            return 403;
        case 'RENDERER_NOT_READY':
        case 'RENDERER_UNAVAILABLE':
        case 'UNAVAILABLE':
            return 503;
        case 'TIMEOUT':
            return 504;
        default:
            return 500;
    }
}

function errorEnvelope(code: string, message: string, details?: unknown): Record<string, unknown> {
    const error: Record<string, unknown> = {code, message};
    if (details !== undefined) error.details = details;
    return {ok: false, error};
}

export class RestRouter {
    constructor(private readonly registry: ToolRegistry) {}

    async handle(method: string, url: URL, body: unknown, scope?: AgentTokenScope): Promise<RestHttpResult> {
        const upperMethod = method.toUpperCase();
        const pathname = normalizePathname(url.pathname);

        const route = ROUTE_MAP.get(`${upperMethod} ${pathname}`);
        if (!route) {
            const allowed = AGENT_REST_ROUTES.filter(item => item.path === pathname).map(item => item.method);
            if (allowed.length > 0) {
                return {
                    status: 405,
                    headers: {Allow: [...new Set(allowed)].join(', ')},
                    body: errorEnvelope('METHOD_NOT_ALLOWED', `Method ${upperMethod} is not allowed for ${pathname}`)
                };
            }
            return {status: 404, body: errorEnvelope('NOT_FOUND', 'Not Found')};
        }

        let args: Record<string, unknown>;
        if (route.method === 'GET') {
            args = queryToToolArgs(route.tool, url.searchParams);
        } else if (body === undefined || body === null) {
            args = {};
        } else if (typeof body === 'object' && !Array.isArray(body)) {
            args = body as Record<string, unknown>;
        } else {
            return {status: 400, body: errorEnvelope('INVALID_ARGUMENT', 'Request body must be a JSON object')};
        }

        const outcome = await this.registry.call(route.tool, args, {scope});
        if (outcome.ok) {
            return {status: 200, body: {ok: true, data: outcome.data === undefined ? null : outcome.data}};
        }
        const status = httpStatusForToolError(outcome.error.code);
        const headers = status === 503 ? {'Retry-After': '1'} : undefined;
        return {
            status,
            ...(headers ? {headers} : {}),
            body: errorEnvelope(outcome.error.code, outcome.error.message, outcome.error.details)
        };
    }
}
