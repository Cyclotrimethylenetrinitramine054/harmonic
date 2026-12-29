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

import {LABEL_MOODS, LABEL_STYLES} from '../services/labels/LabelOverrideService';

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
const KEY_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;
const SEARCH_SORTS = ['title', 'artist', 'bpm', 'valence', 'arousal', 'duration', 'addedAt'] as const;

const NO_ARGS: JsonSchema = {type: 'object', properties: {}, additionalProperties: false};

const PLAYBACK_TRACK_REF_DESC =
    'Curve reference: fileId (preferred stable id) or filePath (exact or normalized: backslashes + case-insensitive).';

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

/**
 * 全部对外工具定义（19 个）。修改名称/参数 schema 必须同步：
 * - RestRouter 的路由映射（若路由依赖参数名）
 * - docs/34-Agent接口使用说明.md
 * - _tools/dev/agent-api 下的测试
 */
export const TOOL_DEFINITIONS: readonly ToolDefinition[] = [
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
        name: 'library_add_tracks',
        description:
            'Add local audio files to the library by absolute path (existing paths are reported, not duplicated). ' +
            'Optionally triggers one incremental analysis run when analyze is true (default) and the analysis environment is ready. ' +
            'Files outside registered library folders are added but cannot be analyzed until their folder is registered.',
        inputSchema: objectSchema({
            paths: {
                type: 'array',
                items: {type: 'string', minLength: 1},
                minItems: 1,
                maxItems: 500,
                description: 'Absolute local file paths.'
            },
            analyze: {type: 'boolean', description: 'Trigger incremental analysis after adding (default true).'}
        }, ['paths']),
        annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: false}
    },
    {
        name: 'library_add_folder',
        description:
            'Recursively scan a local folder and add its audio files to the library. By default also registers it as a ' +
            'music library root folder (needed for analysis) and triggers incremental analysis when files are added.',
        inputSchema: objectSchema({
            path: {type: 'string', minLength: 1, description: 'Absolute local directory path.'},
            register: {type: 'boolean', description: 'Register as a music library root folder (default true).'},
            analyze: {type: 'boolean', description: 'Trigger incremental analysis after adding (default true).'}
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
        description: 'Start an incremental library analysis run (never installs the analysis environment).',
        inputSchema: NO_ARGS,
        annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: false}
    },
    {
        name: 'playlist_play',
        description:
            'Start playing a playlist: either an existing app playlist (by name or id) or an explicit list of track references ' +
            '(fileId or filePath), in the given playback mode. Exactly one of playlist/tracks is required. ' +
            'mode defaults to sequence, which is sequential loop (next from the last track wraps to the first). ' +
            'Other modes: shuffle (random), repeat-one (single track loop), radio (similarity radio). ' +
            'start defaults to index 0. Replaces the current queue and starts playback immediately.',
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
                description: 'Start position: 0-based index (number) or a track reference string. Default 0.',
                anyOf: [
                    {type: 'integer', minimum: 0},
                    {type: 'string', minLength: 1}
                ]
            } as JsonSchema,
            explore: {
                type: 'number',
                minimum: 0,
                maximum: 1,
                description: 'Radio exploration 0..1 only for mode=radio; updates the app radio explore setting when provided.'
            }
        }),
        annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: false}
    },
    {
        name: 'playback_get_state',
        description: 'Get the current playback state: playing/paused, current track, position, duration, volume, mode, queue length. Read-only.',
        inputSchema: objectSchema({
            includeQueue: {type: 'boolean', description: 'Include the full queue (default false).'},
            queueLimit: {type: 'integer', minimum: 1, maximum: 10000, description: 'Max queue items returned when includeQueue=true.'}
        }),
        annotations: {readOnlyHint: true, destructiveHint: false, openWorldHint: false}
    },
    {
        name: 'playback_play',
        description: 'Start or resume playback of the current queue/track.',
        inputSchema: NO_ARGS,
        annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: false}
    },
    {
        name: 'playback_pause',
        description: 'Pause playback.',
        inputSchema: NO_ARGS,
        annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false}
    },
    {
        name: 'playback_toggle',
        description: 'Toggle between play and pause.',
        inputSchema: NO_ARGS,
        annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: false}
    },
    {
        name: 'playback_next',
        description: 'Skip to the next track and start playing it.',
        inputSchema: NO_ARGS,
        annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: false}
    },
    {
        name: 'playback_previous',
        description: 'Go to the previous track and start playing it.',
        inputSchema: NO_ARGS,
        annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: false}
    },
    {
        name: 'playback_seek',
        description: 'Seek the current track to an absolute position in seconds.',
        inputSchema: objectSchema({
            position: {type: 'number', minimum: 0, description: 'Target position in seconds.'}
        }, ['position']),
        annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: false}
    },
    {
        name: 'playback_set_volume',
        description: 'Set playback volume (0..1).',
        inputSchema: objectSchema({
            volume: {type: 'number', minimum: 0, maximum: 1}
        }, ['volume']),
        annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false}
    },
    {
        name: 'playback_set_mode',
        description:
            'Change the playback mode without changing the queue: sequence (sequential loop), shuffle, repeat-one or radio. ' +
            'Switching to radio regenerates the queue from the current queue (existing behavior).',
        inputSchema: objectSchema({
            mode: {type: 'string', enum: [...PLAY_MODES]}
        }, ['mode']),
        annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: false}
    }
] as const;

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

/**
 * 工具注册与执行。业务模块通过 `register(name, handler)` 绑定实现；
 * 未绑定的工具（理论上启动组装完成后不应存在）调用时返回 INTERNAL。
 */
export class ToolRegistry {
    private readonly handlers = new Map<string, ToolHandler>();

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

    list(): ToolDefinition[] {
        return TOOL_DEFINITIONS.map(def => ({
            name: def.name,
            description: def.description,
            inputSchema: def.inputSchema,
            annotations: def.annotations
        }));
    }

    async call(name: string, rawArgs: unknown): Promise<ToolCallResult> {
        const definition = DEFINITION_MAP.get(name);
        if (!definition) {
            return {ok: false, error: {code: 'NOT_FOUND', message: `Unknown tool: ${name}`}};
        }
        const handler = this.handlers.get(name);
        if (!handler) {
            return {ok: false, error: {code: 'INTERNAL', message: `Tool handler is not registered: ${name}`}};
        }
        const validation = validateToolArguments(definition, rawArgs);
        if (!validation.ok || !validation.value) {
            return {
                ok: false,
                error: {
                    code: 'INVALID_ARGUMENT',
                    message: validation.message || 'Invalid arguments',
                    details: validation.details
                }
            };
        }
        try {
            const data = await handler(validation.value);
            return {ok: true, data};
        } catch (error) {
            if (error instanceof ToolError) {
                return {ok: false, error: {code: error.code, message: error.message, details: error.details}};
            }
            // 不把内部异常堆栈泄漏给客户端；只记一行摘要（不含参数/令牌）。
            console.error(`❌ Agent 工具执行失败 ${name}:`, error instanceof Error ? error.message : String(error));
            return {ok: false, error: {code: 'INTERNAL', message: `Internal error while executing tool: ${name}`}};
        }
    }
}
