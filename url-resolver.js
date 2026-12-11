/**
 * Tavern-Resource-Hub: URL Resolver & Payload Inspector
 * 支持 GitHub / Gist / GitLab / HuggingFace 网页链接自动转 Raw 直链、
 * 可选镜像前缀加速、以及自动嗅探远端载荷类型（角色卡 PNG/JSON、预设 JSON、世界书 JSON）。
 */

import {
    isPngBytes,
    parsePngCharacterCard,
    normalizeCharacterPayload,
    normalizeWorldbookPayload,
    inspectPresetPayload,
} from './card-codec.js';
import { canonicalStringify, sha256Hex } from './binding-store.js';

/**
 * 从可能包含中文说明、换行或 Markdown 标记的混合文本中提取第一个 HTTP/HTTPS 链接
 * @param {string} rawInput
 * @returns {string}
 */
export function extractResourceUrl(rawInput) {
    const text = String(rawInput || '').trim();
    if (!text) {
        throw new Error('请输入有效的 HTTP / HTTPS 资源链接');
    }

    // 显式拒绝非 HTTP(S) 危险协议（如 javascript: / file:）
    if (/^(javascript|data|vbscript|file):/i.test(text)) {
        const proto = text.split(':')[0] + ':';
        throw new Error(`仅支持 HTTP / HTTPS 链接，已拒绝协议: ${proto}`);
    }

    // 匹配 https:// 或 http://，在遇到空白、中文/全角字符或引号/尖括号时停止
    const match = text.match(/https?:\/\/[^\s\u4e00-\u9fff\u3000-\u303f\uff00-\uffef"'<>]+/i);
    if (!match) {
        throw new Error('未在输入内容中检测到有效的 HTTP / HTTPS 链接');
    }

    let extracted = match[0];
    // 剥离链接末尾可能紧跟的英文标点或未配对的右括号（如 Markdown `[名称](url)` 或句末标点）
    while (extracted.length > 8) {
        const lastChar = extracted.at(-1);
        if (lastChar === '.' || lastChar === ',' || lastChar === ';' || lastChar === ':' || lastChar === '!' || lastChar === '?' || lastChar === ']') {
            extracted = extracted.slice(0, -1);
            continue;
        }
        if (lastChar === ')') {
            const openCount = (extracted.match(/\(/g) || []).length;
            const closeCount = (extracted.match(/\)/g) || []).length;
            if (closeCount > openCount) {
                extracted = extracted.slice(0, -1);
                continue;
            }
        }
        break;
    }

    return extracted;
}

const GITHUB_MIRROR_HOSTS = new Set([
    'raw.githubusercontent.com',
    'gist.githubusercontent.com',
    'github.com',
    'www.github.com',
    'gist.github.com',
    'media.githubusercontent.com',
    'objects.githubusercontent.com',
]);

function applyGithubMirrorPrefix(targetUrl, githubMirrorPrefix = '') {
    const mirror = String(githubMirrorPrefix || '').trim();
    if (!mirror) return targetUrl;

    let parsed;
    try {
        parsed = new URL(targetUrl);
    } catch {
        return targetUrl;
    }
    if (!GITHUB_MIRROR_HOSTS.has(parsed.hostname)) {
        return targetUrl;
    }

    if (mirror.includes('{url}')) {
        return mirror.replace(/\{url\}/g, targetUrl);
    }
    const cleanMirror = mirror.replace(/\/+$/, '');
    if (targetUrl.startsWith(`${cleanMirror}/`) || targetUrl === cleanMirror) {
        return targetUrl;
    }
    return `${cleanMirror}/${targetUrl}`;
}

function parseGitLfsPointer(text) {
    if (!text || !text.startsWith('version https://git-lfs.github.com/spec/v1')) {
        return null;
    }
    const oidMatch = text.match(/^oid sha256:([a-f0-9]+)$/m);
    const sizeMatch = text.match(/^size (\d+)$/m);
    if (!oidMatch || !sizeMatch) return null;
    return {
        oid: oidMatch[1],
        size: Number(sizeMatch[1]),
    };
}

function resolveGitLfsMediaUrl(targetUrl) {
    let parsed;
    try {
        parsed = new URL(targetUrl);
    } catch {
        return null;
    }
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parsed.hostname === 'raw.githubusercontent.com' && parts.length >= 4) {
        const [owner, repo, branch, ...rest] = parts;
        return `https://media.githubusercontent.com/media/${owner}/${repo}/${branch}/${rest.join('/')}`;
    }
    if ((parsed.hostname === 'github.com' || parsed.hostname === 'www.github.com') && parts.length >= 5 && (parts[2] === 'blob' || parts[2] === 'raw')) {
        const [owner, repo, , branch, ...rest] = parts;
        return `https://media.githubusercontent.com/media/${owner}/${repo}/${branch}/${rest.join('/')}`;
    }
    return null;
}

/**
 * 将用户粘贴的链接（支持带中文说明的文本）规范化为可直接下载的 Raw 链接
 * @param {string} rawUrl
 * @param {Object} [options]
 * @param {string} [options.githubMirrorPrefix=''] 可选 GitHub 加速前缀（例如 https://ghfast.top/）
 * @returns {{ originalUrl: string, directUrl: string, resolvedUrl: string, displayHost: string, suggestedFilename: string, transformed: boolean, mirrorApplied: boolean }}
 */
export function normalizeResourceUrl(rawUrl, { githubMirrorPrefix = '' } = {}) {
    const trimmed = extractResourceUrl(rawUrl);

    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new Error(`链接格式无效: ${trimmed}`);
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`仅支持 HTTP / HTTPS 链接，已拒绝协议: ${parsed.protocol}`);
    }

    let directUrl = parsed.toString();
    let transformed = false;

    // 0. Legacy raw.github.com -> raw.githubusercontent.com
    if (parsed.hostname === 'raw.github.com') {
        parsed.hostname = 'raw.githubusercontent.com';
        directUrl = parsed.toString();
        transformed = true;
    }

    // 1. GitHub blob / raw -> raw.githubusercontent.com
    if (parsed.hostname === 'github.com' || parsed.hostname === 'www.github.com') {
        const parts = parsed.pathname.split('/').filter(Boolean);
        // /{owner}/{repo}/blob/{branch}/{...path} or /{owner}/{repo}/raw/{branch}/{...path}
        if (parts.length >= 5 && (parts[2] === 'blob' || parts[2] === 'raw')) {
            const [owner, repo, , branch, ...rest] = parts;
            directUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${rest.join('/')}`;
            transformed = true;
        }
    }

    // 2. GitHub Gist -> gist.githubusercontent.com/.../raw
    if (parsed.hostname === 'gist.github.com') {
        const parts = parsed.pathname.split('/').filter(Boolean);
        if (parts.length >= 2 && !parts.includes('raw')) {
            directUrl = `https://gist.githubusercontent.com/${parts[0]}/${parts[1]}/raw`;
            transformed = true;
        }
    }

    // 3. GitLab -> /-/raw/
    if (parsed.pathname.includes('/-/blob/')) {
        directUrl = parsed.toString().replace('/-/blob/', '/-/raw/');
        transformed = true;
    }

    // 4. HuggingFace -> /resolve/
    if ((parsed.hostname === 'huggingface.co' || parsed.hostname.endsWith('.huggingface.co')) && parsed.pathname.includes('/blob/')) {
        directUrl = parsed.toString().replace('/blob/', '/resolve/');
        transformed = true;
    }

    const directParsed = new URL(directUrl);
    const resolvedUrl = applyGithubMirrorPrefix(directUrl, githubMirrorPrefix);
    const mirrorApplied = resolvedUrl !== directUrl;
    if (mirrorApplied) {
        transformed = true;
    }

    // 提取建议文件名（解码 URI）
    const pathSegments = directParsed.pathname.split('/').filter(Boolean);
    let lastSegment = pathSegments.at(-1) || 'resource';
    try {
        lastSegment = decodeURIComponent(lastSegment);
    } catch {
        // Keep raw segment
    }

    return {
        originalUrl: trimmed,
        directUrl,
        resolvedUrl,
        displayHost: directParsed.hostname,
        suggestedFilename: lastSegment,
        transformed,
        mirrorApplied,
    };
}

/**
 * 判定解析后的 JSON 属于哪种酒馆资源类型：'character' | 'worldbook' | 'preset'
 */
export function classifyJsonResource(json) {
    if (!json || typeof json !== 'object' || Array.isArray(json)) {
        throw new Error('JSON 内容不是有效的对象');
    }

    // 1. 角色卡 V2 / V3 明确 spec，或包含典型角色卡字段组合
    if (
        json.spec === 'chara_card_v2' ||
        json.spec === 'chara_card_v3' ||
        (json.data && typeof json.data === 'object' && typeof json.data.first_mes === 'string' && typeof json.data.name === 'string') ||
        (typeof json.name === 'string' && typeof json.first_mes === 'string' && ('description' in json || 'personality' in json || 'mes_example' in json))
    ) {
        return 'character';
    }

    // 2. 世界书：包含 entries（数组或字典）且不是角色卡或预设
    if (json.entries && typeof json.entries === 'object' && !Array.isArray(json.prompts)) {
        return 'worldbook';
    }

    // 3. 预设：包含 prompts 数组，或 prompt_order，或典型采样参数
    if (
        Array.isArray(json.prompts) ||
        Array.isArray(json.prompt_order) ||
        'openai_max_context' in json ||
        'chat_completion_source' in json ||
        (json.settings && typeof json.settings === 'object' && ('max_context' in json.settings || 'temperature' in json.settings))
    ) {
        return 'preset';
    }

    throw new Error('无法识别该 JSON 文件的资源类型（既不是角色卡，也不是预设或世界书）');
}

function stripExtension(filename) {
    return String(filename || '')
        .replace(/\.(png|json|card|lorebook|worldbook)$/i, '')
        .trim();
}

/**
 * 解析并校验二进制或文本载荷，自动识别为角色卡、预设或世界书，并计算稳定内容哈希
 * @param {Uint8Array|ArrayBuffer|string} payload
 * @param {Object} [meta]
 * @param {string} [meta.fileName='']
 * @param {string} [meta.sourceUrl='']
 * @returns {Promise<Object>}
 */
export async function inspectResourceBytes(payload, { fileName = '', sourceUrl = '' } = {}) {
    let bytes;
    if (typeof payload === 'string') {
        bytes = new TextEncoder().encode(payload);
    } else if (payload instanceof Uint8Array) {
        bytes = payload;
    } else if (payload instanceof ArrayBuffer) {
        bytes = new Uint8Array(payload);
    } else {
        throw new Error('不支持的资源载荷类型');
    }

    if (bytes.length === 0) {
        throw new Error('获取到的资源内容为空 (0 字节)');
    }

    const baseName = stripExtension(fileName);

    // Case 1: PNG 角色卡
    if (isPngBytes(bytes)) {
        const parsedPng = await parsePngCharacterCard(bytes);
        const canonicalJson = canonicalStringify(parsedPng.normalized.v2Object);
        const hash = await sha256Hex(canonicalJson);
        return {
            type: 'character',
            format: 'png',
            sourceUrl,
            fileName: fileName || `${parsedPng.normalized.name}.png`,
            name: parsedPng.normalized.name,
            version: parsedPng.normalized.version,
            creator: parsedPng.normalized.creator,
            hash,
            byteLength: bytes.length,
            pngBytes: bytes,
            normalized: parsedPng.normalized,
            rawJson: parsedPng.rawJson,
            summary: {
                greetingCount: parsedPng.normalized.greetingCount,
                hasCharacterBook: parsedPng.normalized.hasCharacterBook,
                characterBookName: parsedPng.normalized.character_book?.name || '',
                regexCount: parsedPng.normalized.regexCount,
                helperScriptCount: parsedPng.normalized.helperScriptCount,
                tags: parsedPng.normalized.tags,
            },
        };
    }

    // Case 2: JSON (角色卡 / 预设 / 世界书)
    const text = new TextDecoder('utf-8').decode(bytes).replace(/^\uFEFF/, '').trim();
    const lfsPointer = parseGitLfsPointer(text);
    if (lfsPointer) {
        const lfsErr = new Error('该链接返回的是 Git LFS 指针文件而非实际 PNG/JSON 资源');
        lfsErr.code = 'GIT_LFS_POINTER';
        lfsErr.lfsPointer = lfsPointer;
        throw lfsErr;
    }
    let json;
    try {
        json = JSON.parse(text);
    } catch (err) {
        if (text.startsWith('<!DOCTYPE') || text.startsWith('<html')) {
            throw new Error('该链接返回的是 HTML 网页而非原始文件，请确认链接指向 Raw JSON 或 PNG 文件');
        }
        throw new Error(`解析 JSON 失败: ${err.message}`);
    }

    const type = classifyJsonResource(json);

    if (type === 'character') {
        const normalized = normalizeCharacterPayload(json);
        const canonicalJson = canonicalStringify(normalized.v2Object);
        const hash = await sha256Hex(canonicalJson);
        return {
            type: 'character',
            format: 'json',
            sourceUrl,
            fileName: fileName || `${normalized.name}.json`,
            name: normalized.name,
            version: normalized.version,
            creator: normalized.creator,
            hash,
            byteLength: bytes.length,
            pngBytes: null,
            normalized,
            rawJson: json,
            summary: {
                greetingCount: normalized.greetingCount,
                hasCharacterBook: normalized.hasCharacterBook,
                characterBookName: normalized.character_book?.name || '',
                regexCount: normalized.regexCount,
                helperScriptCount: normalized.helperScriptCount,
                tags: normalized.tags,
            },
        };
    }

    if (type === 'worldbook') {
        const normalized = normalizeWorldbookPayload(json);
        const inferredName = normalized.name || baseName || '未命名世界书';
        const canonicalJson = canonicalStringify(normalized.bookData);
        const hash = await sha256Hex(canonicalJson);
        return {
            type: 'worldbook',
            format: 'json',
            sourceUrl,
            fileName: fileName || `${inferredName}.json`,
            name: inferredName,
            version: String(json.version || ''),
            creator: String(json.creator || ''),
            hash,
            byteLength: bytes.length,
            normalized,
            rawJson: json,
            summary: {
                entryCount: normalized.entryCount,
                enabledEntryCount: Object.values(normalized.entries).filter(e => !e.disable).length,
            },
        };
    }

    // type === 'preset'
    const normalized = inspectPresetPayload(json, baseName || '未命名预设');
    const canonicalJson = canonicalStringify(normalized.rawPreset);
    const hash = await sha256Hex(canonicalJson);
    return {
        type: 'preset',
        format: 'json',
        sourceUrl,
        fileName: fileName || `${normalized.name || 'preset'}.json`,
        name: normalized.name || baseName || '未命名预设',
        version: normalized.version,
        creator: String(json.creator || ''),
        hash,
        byteLength: bytes.length,
        normalized,
        rawJson: json,
        summary: {
            promptCount: normalized.promptCount,
            enabledPromptCount: normalized.enabledPromptCount,
            regexCount: normalized.regexCount,
            helperScriptCount: normalized.helperScriptCount,
            temperature: normalized.temperature,
            maxContext: normalized.maxContext,
            maxTokens: normalized.maxTokens,
        },
    };
}

async function readResponseBytesWithProgress(response, { signal = null, onProgress = null, label = '', url = '' } = {}) {
    const contentLengthHeader = response.headers?.get?.('content-length');
    const totalBytes = contentLengthHeader ? Number(contentLengthHeader) || 0 : 0;

    if (!response.body || typeof response.body.getReader !== 'function') {
        onProgress?.({ phase: 'downloading', label, url, loadedBytes: 0, totalBytes });
        const ab = await response.arrayBuffer();
        const bytes = new Uint8Array(ab);
        onProgress?.({ phase: 'downloading', label, url, loadedBytes: bytes.length, totalBytes: totalBytes || bytes.length });
        return bytes;
    }

    const reader = response.body.getReader();
    const chunks = [];
    let loadedBytes = 0;
    let lastEmitAt = 0;
    let lastEmitBytes = 0;

    onProgress?.({ phase: 'downloading', label, url, loadedBytes: 0, totalBytes });

    try {
        while (true) {
            if (signal?.aborted) {
                await reader.cancel().catch(() => {});
                throw Object.assign(new Error('请求已取消'), { name: 'AbortError', isAbort: true });
            }
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
                chunks.push(value);
                loadedBytes += value.byteLength;
                const now = Date.now();
                if (now - lastEmitAt >= 80 || loadedBytes - lastEmitBytes >= 65536) {
                    lastEmitAt = now;
                    lastEmitBytes = loadedBytes;
                    onProgress?.({ phase: 'downloading', label, url, loadedBytes, totalBytes });
                }
            }
        }
    } finally {
        reader.releaseLock?.();
    }

    onProgress?.({ phase: 'downloading', label, url, loadedBytes, totalBytes: totalBytes || loadedBytes });

    const out = new Uint8Array(loadedBytes);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return out;
}

async function downloadCandidateBytes(activeFetch, candidate, { signal = null, onProgress = null } = {}) {
    const init = {
        method: 'GET',
        cache: 'no-store',
        ...(signal ? { signal } : {}),
    };

    let response;
    try {
        response = await activeFetch(candidate.url, init);
    } catch (err) {
        if (err?.name === 'AbortError' || signal?.aborted) {
            throw Object.assign(new Error('请求已取消'), { isAbort: true });
        }
        throw Object.assign(new Error(err?.message || '网络请求失败'), { kind: 'network' });
    }

    if (!response.ok) {
        throw Object.assign(
            new Error(`HTTP ${response.status} ${response.statusText || ''}`.trim()),
            { kind: 'http', status: response.status }
        );
    }

    try {
        return await readResponseBytesWithProgress(response, {
            signal,
            onProgress,
            label: candidate.label,
            url: candidate.url,
        });
    } catch (err) {
        if (err?.isAbort || err?.name === 'AbortError' || signal?.aborted) {
            throw Object.assign(new Error('请求已取消'), { isAbort: true });
        }
        throw Object.assign(new Error(err?.message || '读取响应数据中断'), { kind: 'body' });
    }
}

function buildFetchCandidates(directUrl, resolvedUrl, canTryHostProxy) {
    const seen = new Set();
    const candidates = [];
    const push = (url, meta) => {
        if (!url || seen.has(url)) return;
        seen.add(url);
        candidates.push({ url, ...meta });
    };

    const hasMirror = resolvedUrl && resolvedUrl !== directUrl;
    push(resolvedUrl || directUrl, { isProxy: false, isMirror: Boolean(hasMirror), label: hasMirror ? '镜像直连' : '直连' });
    if (hasMirror) {
        push(directUrl, { isProxy: false, isMirror: false, label: '原链直连' });
    }
    if (canTryHostProxy) {
        push(`/proxy/${encodeURIComponent(directUrl)}`, { isProxy: true, isMirror: false, label: '宿主代理' });
        if (hasMirror) {
            push(`/proxy/${encodeURIComponent(resolvedUrl)}`, { isProxy: true, isMirror: true, label: '宿主代理(镜像)' });
        }
    }
    return candidates;
}

function formatFetchFailureError(attempts) {
    const directAttempt = attempts.find(a => !a.isProxy);
    const proxyAttempt = attempts.find(a => a.isProxy);

    if (directAttempt?.kind === 'body') {
        const suffix = proxyAttempt ? `；${proxyAttempt.label}: ${proxyAttempt.message}` : '';
        return new Error(`下载资源失败（可能文件较大或网络中断）: ${directAttempt.message}${suffix}`);
    }

    if (directAttempt?.kind === 'http' && (!proxyAttempt || proxyAttempt.status === 404)) {
        return new Error(`远端服务器返回错误: ${directAttempt.message}`);
    }

    if (directAttempt && proxyAttempt) {
        if (proxyAttempt.kind === 'http' && proxyAttempt.status === 404) {
            return new Error(`拉取链接失败（${directAttempt.label}: ${directAttempt.message}；宿主 /proxy 代理返回 HTTP 404，请确认宿主已启用 CORS 代理或使用本地导入）`);
        }
        return new Error(`拉取链接失败（${directAttempt.label}: ${directAttempt.message}；${proxyAttempt.label}: ${proxyAttempt.message}）`);
    }

    const last = attempts.at(-1);
    if (last?.kind === 'http') {
        return new Error(`远端服务器返回错误: ${last.message}`);
    }
    return new Error(`拉取链接失败（可能受跨域 CORS 或网络阻断影响）: ${last?.message || '未知网络错误'}`);
}

async function downloadWithFallbacks(directUrl, resolvedUrl, {
    activeFetch,
    canTryHostProxy,
    signal,
    onProgress = null,
}) {
    const candidates = buildFetchCandidates(directUrl, resolvedUrl, canTryHostProxy);
    const attempts = [];

    for (let i = 0; i < candidates.length; i++) {
        const candidate = candidates[i];
        onProgress?.({
            phase: 'connecting',
            label: candidate.label,
            url: candidate.url,
            attemptIndex: i + 1,
            attemptCount: candidates.length,
        });
        try {
            return await downloadCandidateBytes(activeFetch, candidate, { signal, onProgress });
        } catch (err) {
            if (err?.isAbort) {
                throw err;
            }
            attempts.push({
                ...candidate,
                kind: err.kind || 'network',
                status: err.status || null,
                message: err.message || '未知错误',
            });
        }
    }

    throw formatFetchFailureError(attempts);
}

/**
 * 从 URL 拉取并自动识别资源内容
 * @param {string} rawUrl
 * @param {Object} [options]
 * @param {string} [options.githubMirrorPrefix='']
 * @param {Function} [options.fetchImpl]
 * @param {boolean} [options.allowHostProxy]
 * @param {AbortSignal} [options.signal]
 * @param {Function} [options.onProgress]
 */
export async function fetchAndInspectUrl(rawUrl, {
    githubMirrorPrefix = '',
    fetchImpl = null,
    allowHostProxy = null,
    signal = null,
    onProgress = null,
} = {}) {
    const activeFetch = fetchImpl || globalThis.fetch;
    if (typeof activeFetch !== 'function') {
        throw new Error('当前环境缺少 fetch 网络请求支持');
    }

    const urlInfo = normalizeResourceUrl(rawUrl, { githubMirrorPrefix });
    const canTryHostProxy = typeof allowHostProxy === 'boolean'
        ? allowHostProxy
        : (typeof window !== 'undefined' && Boolean(globalThis.SillyTavern) && (!fetchImpl || fetchImpl === globalThis.fetch));

    let bytes = await downloadWithFallbacks(urlInfo.directUrl, urlInfo.resolvedUrl, {
        activeFetch,
        canTryHostProxy,
        signal,
        onProgress,
    });

    onProgress?.({ phase: 'parsing', loadedBytes: bytes.length, totalBytes: bytes.length });

    try {
        const inspection = await inspectResourceBytes(bytes, {
            fileName: urlInfo.suggestedFilename,
            sourceUrl: urlInfo.originalUrl,
        });
        return {
            ...inspection,
            urlInfo,
        };
    } catch (err) {
        if (err?.code === 'GIT_LFS_POINTER') {
            const lfsMediaUrl = resolveGitLfsMediaUrl(urlInfo.directUrl);
            if (lfsMediaUrl && lfsMediaUrl !== urlInfo.directUrl) {
                const lfsInfo = normalizeResourceUrl(lfsMediaUrl, { githubMirrorPrefix });
                onProgress?.({ phase: 'lfs', label: 'Git LFS', url: lfsInfo.resolvedUrl });
                bytes = await downloadWithFallbacks(lfsInfo.directUrl, lfsInfo.resolvedUrl, {
                    activeFetch,
                    canTryHostProxy,
                    signal,
                    onProgress,
                });
                onProgress?.({ phase: 'parsing', loadedBytes: bytes.length, totalBytes: bytes.length });
                const inspection = await inspectResourceBytes(bytes, {
                    fileName: urlInfo.suggestedFilename,
                    sourceUrl: urlInfo.originalUrl,
                });
                return {
                    ...inspection,
                    urlInfo,
                };
            }
        }
        throw err;
    }
}
