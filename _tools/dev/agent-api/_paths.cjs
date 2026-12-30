'use strict';

/**
 * 共享路径解析：所有脚本都用 __dirname 定位仓库根，不依赖调用时的 cwd。
 * 编译产物与临时 fixture 默认放在 <repo>/temp/agent-api-p0-wd/（可用环境变量覆盖）。
 */

const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const APP_ROOT = path.join(REPO_ROOT, '_upstream', 'MusicBox-dev');
const WORK_DIR = process.env.AGENT_API_WORK_DIR
    ? path.resolve(process.env.AGENT_API_WORK_DIR)
    : path.join(REPO_ROOT, 'temp', 'agent-api-p0-wd');
const BUILD_DIR = process.env.AGENT_API_BUILD_DIR
    ? path.resolve(process.env.AGENT_API_BUILD_DIR)
    : path.join(WORK_DIR, 'build');
const NODE22 = path.join(REPO_ROOT, '_tools', 'node22', 'node-v22.20.0-win-x64', 'node.exe');
const RENDERER_SDK_DIR = path.join(APP_ROOT, 'src', 'renderer', 'node_modules', '@modelcontextprotocol', 'sdk');
const TSC_JS = path.join(APP_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');

function agentModule(name) {
    return require(path.join(BUILD_DIR, 'agent', `${name}.js`));
}

module.exports = {
    REPO_ROOT,
    APP_ROOT,
    WORK_DIR,
    BUILD_DIR,
    NODE22,
    RENDERER_SDK_DIR,
    TSC_JS,
    agentModule
};
