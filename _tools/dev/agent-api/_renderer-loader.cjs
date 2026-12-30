'use strict';

/**
 * 渲染端 TS 模块测试加载器（纯 Node，无 Electron）：
 * - 用 app 自带的 TypeScript 把 .ts 即时转译为 CommonJS（require.extensions['.ts']）；
 * - 支持 `@/`、`@api/` 别名与无扩展名 relative import；
 * - 通过 setStub(name, value) 注入/替换运行期依赖（如 @api/api、playbackController、playbackStoreProvider）。
 * 仅用于 `_tools/dev/agent-api` 的单元/集成测试，不进入应用构建。
 */

const fs = require('fs');
const path = require('path');
const Module = require('module');
const {APP_ROOT} = require('./_paths.cjs');

const RENDERER_SRC = path.join(APP_ROOT, 'src', 'renderer', 'src');
const ts = require(path.join(APP_ROOT, 'node_modules', 'typescript'));
const stubs = new Map();
let installed = false;

function resolveCandidate(candidate) {
    const tries = [
        candidate,
        `${candidate}.ts`,
        `${candidate}.tsx`,
        `${candidate}.js`,
        path.join(candidate, 'index.ts'),
        path.join(candidate, 'index.tsx'),
        path.join(candidate, 'index.js')
    ];
    for (const file of tries) {
        try {
            if (fs.existsSync(file) && fs.statSync(file).isFile()) return file;
        } catch {
            // 忽略不可读候选
        }
    }
    return null;
}

function install() {
    if (installed) return;
    installed = true;

    require.extensions['.ts'] = function transpileTypeScript(module, filename) {
        const source = fs.readFileSync(filename, 'utf8');
        const output = ts.transpileModule(source, {
            compilerOptions: {
                target: ts.ScriptTarget.ES2022,
                module: ts.ModuleKind.CommonJS,
                esModuleInterop: true,
                isolatedModules: true,
                experimentalDecorators: true
            },
            fileName: filename
        }).outputText;
        module._compile(output, filename);
    };

    const originalResolve = Module._resolveFilename;
    Module._resolveFilename = function resolveRendererModule(request, parent, isMain, options) {
        if (stubs.has(request)) return request;
        let candidate = request;
        if (request.startsWith('@api/')) {
            candidate = path.join(RENDERER_SRC, 'api', request.slice('@api/'.length));
        } else if (request.startsWith('@utils/')) {
            candidate = path.join(RENDERER_SRC, 'utils', request.slice('@utils/'.length));
        } else if (request.startsWith('@ui/')) {
            candidate = path.join(RENDERER_SRC, 'ui', request.slice('@ui/'.length));
        } else if (request.startsWith('@extensions/')) {
            candidate = path.join(RENDERER_SRC, 'extensions', request.slice('@extensions/'.length));
        } else if (request.startsWith('@/')) {
            candidate = path.join(RENDERER_SRC, request.slice('@/'.length));
        } else if (!request.startsWith('.') && !path.isAbsolute(request)) {
            return originalResolve.apply(this, arguments);
        }
        const resolved = resolveCandidate(candidate);
        if (resolved) return resolved;
        return originalResolve.apply(this, arguments);
    };

    const originalLoad = Module._load;
    Module._load = function loadWithStubs(request, parent, isMain) {
        if (stubs.has(request)) return stubs.get(request);
        return originalLoad.apply(this, arguments);
    };
}

function setStub(name, value) {
    stubs.set(name, value);
}

function rendererPath(...parts) {
    return path.join(RENDERER_SRC, ...parts);
}

module.exports = {install, setStub, rendererPath, RENDERER_SRC};
