/**
 * Tavern-Resource-Hub: In-Place Update Engine
 * 核心负责角色卡、预设、世界书的差异对比 (Diff Preview)、无损原地覆盖更新與快照一键回滚。
 */

import {
    normalizeCharacterPayload,
    normalizeWorldbookPayload,
    inspectPresetPayload,
} from './card-codec.js';
import { canonicalStringify, sha256Hex } from './binding-store.js';
import { PlatformAdapter } from './platform.js';

/**
 * 预设更新时默认受保护的本地 API 连接与路由字段（避免导入他人预设冲掉自己的 API 线路）
 */
export const PROTECTED_PRESET_CONNECTION_FIELDS = [
    'chat_completion_source',
    'custom_url',
    'custom_model',
    'custom_api_format',
    'reverse_proxy',
    'proxy_password',
    'claude_model',
    'google_model',
    'vertexai_model',
    'openrouter_model',
    'ai21_model',
    'mistralai_model',
    'cohere_model',
    'perplexity_model',
    'groq_model',
    'deepseek_model',
    'xai_model',
    'opencode_endpoint',
    'opencode_api_format',
    'opencode_model',
    'additional_parameters_by_source',
    'additional_parameters_migration_version',
    'custom_include_body',
    'custom_exclude_body',
    'custom_include_headers',
    'preset_settings_openai',
];

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 构建用于版本一致性的去噪对象（剔除本地运行时/保护字段，避免同版本误报有更新）
 */
function stripLocalCharacterNoise(v2Object) {
    const clean = structuredClone(v2Object);
    delete clean.avatar;
    delete clean.chat;
    delete clean.create_date;
    delete clean.fav;
    delete clean.world;
    if (isPlainObject(clean.data?.extensions)) {
        delete clean.data.extensions.fav;
        delete clean.data.extensions.world;
        if (isPlainObject(clean.data.extensions.tavern_helper)) {
            delete clean.data.extensions.tavern_helper.variables;
        }
    }
    return clean;
}

function stripProtectedPresetNoise(rawPreset) {
    const clean = structuredClone(rawPreset);
    for (const field of PROTECTED_PRESET_CONNECTION_FIELDS) {
        delete clean[field];
    }
    if (isPlainObject(clean.extensions?.tavern_helper)) {
        delete clean.extensions.tavern_helper.variables;
    }
    return clean;
}

export class UpdateEngine {
    /**
     * 生成更新前的本地 vs 远端差异预览报告
     */
    static async buildUpdatePreview({ type, localData, remoteInspection, localName = '' }) {
        if (!remoteInspection || remoteInspection.type !== type) {
            throw new Error(`资源类型不匹配: 期望 ${type}，实际为 ${remoteInspection?.type || 'unknown'}`);
        }

        if (type === 'character') {
            const localNorm = normalizeCharacterPayload(localData);
            const remoteNorm = remoteInspection.normalized;
            const localHash = await sha256Hex(canonicalStringify(stripLocalCharacterNoise(localNorm.v2Object)));
            const remoteHash = await sha256Hex(canonicalStringify(stripLocalCharacterNoise(remoteNorm.v2Object)));

            const changedFields = [];
            if (localNorm.name !== remoteNorm.name) changedFields.push(`名称 (${localNorm.name} → ${remoteNorm.name})`);
            if (localNorm.version !== remoteNorm.version) changedFields.push(`版本号 (${localNorm.version || '无'} → ${remoteNorm.version || '无'})`);
            if (localNorm.description !== remoteNorm.description) changedFields.push('角色描述 (description)');
            if (localNorm.personality !== remoteNorm.personality) changedFields.push('性格特征 (personality)');
            if (localNorm.scenario !== remoteNorm.scenario) changedFields.push('场景设定 (scenario)');
            if (localNorm.first_mes !== remoteNorm.first_mes) changedFields.push('主开场白 (first_mes)');
            if (JSON.stringify(localNorm.alternate_greetings) !== JSON.stringify(remoteNorm.alternate_greetings)) {
                changedFields.push(`候选开场白 (${localNorm.alternate_greetings.length} → ${remoteNorm.alternate_greetings.length})`);
            }
            if (localNorm.system_prompt !== remoteNorm.system_prompt) changedFields.push('角色系统提示词 (system_prompt)');
            if (localNorm.post_history_instructions !== remoteNorm.post_history_instructions) {
                changedFields.push('历史后指令 (post_history_instructions)');
            }
            if (localNorm.mes_example !== remoteNorm.mes_example) changedFields.push('对话示例 (mes_example)');
            if (localNorm.creator_notes !== remoteNorm.creator_notes) changedFields.push('作者注释 (creator_notes)');
            if (canonicalStringify(localNorm.tags) !== canonicalStringify(remoteNorm.tags)) {
                changedFields.push('标签 (tags)');
            }
            if (JSON.stringify(localNorm.extensions.regex_scripts) !== JSON.stringify(remoteNorm.extensions.regex_scripts)) {
                changedFields.push(`局部正则脚本 (${localNorm.regexCount} → ${remoteNorm.regexCount})`);
            }
            if (JSON.stringify(localNorm.extensions.tavern_helper?.scripts) !== JSON.stringify(remoteNorm.extensions.tavern_helper?.scripts)) {
                changedFields.push(`酒馆助手脚本 (${localNorm.helperScriptCount} → ${remoteNorm.helperScriptCount})`);
            }
            if (JSON.stringify(localNorm.character_book) !== JSON.stringify(remoteNorm.character_book)) {
                const localWbName = String(localNorm.extensions.world || localNorm.character_book?.name || '').trim();
                const remoteWbName = String(remoteNorm.character_book?.name || '').trim();
                if (localWbName && remoteWbName && localWbName !== remoteWbName) {
                    changedFields.push(`内置世界书 (${localWbName} → ${remoteWbName})`);
                } else {
                    changedFields.push('内置世界书 (character_book)');
                }
            }
            if (localHash !== remoteHash && changedFields.length === 0) {
                changedFields.push('其他配置字段变更');
            }

            return {
                type: 'character',
                isIdentical: localHash === remoteHash && changedFields.length === 0,
                localName: localNorm.name,
                remoteName: remoteNorm.name,
                localVersion: localNorm.version || '未标注',
                remoteVersion: remoteNorm.version || '未标注',
                localHash,
                remoteHash,
                changedFields,
                metrics: {
                    greetings: { from: localNorm.greetingCount, to: remoteNorm.greetingCount },
                    regexes: { from: localNorm.regexCount, to: remoteNorm.regexCount },
                    helperScripts: { from: localNorm.helperScriptCount, to: remoteNorm.helperScriptCount },
                    hasEmbeddedBook: remoteNorm.hasCharacterBook,
                    embeddedBookName: remoteNorm.character_book?.name || '',
                },
            };
        }

        if (type === 'preset') {
            const localInsp = inspectPresetPayload(localData);
            const remoteInsp = remoteInspection.normalized;
            const localHash = await sha256Hex(canonicalStringify(stripProtectedPresetNoise(localInsp.rawPreset)));
            const remoteHash = await sha256Hex(canonicalStringify(stripProtectedPresetNoise(remoteInsp.rawPreset)));

            const localPrompts = Array.isArray(localData.prompts) ? localData.prompts : [];
            const remotePrompts = Array.isArray(remoteInspection.rawJson.prompts) ? remoteInspection.rawJson.prompts : [];
            const localById = new Map(localPrompts.map(p => [p.identifier || p.id || p.name, p]));
            const remoteById = new Map(remotePrompts.map(p => [p.identifier || p.id || p.name, p]));

            let addedPrompts = 0;
            let modifiedPrompts = 0;
            let removedPrompts = 0;

            for (const [id, rp] of remoteById.entries()) {
                if (!localById.has(id)) {
                    addedPrompts++;
                } else if (canonicalStringify(localById.get(id)) !== canonicalStringify(rp)) {
                    modifiedPrompts++;
                }
            }
            for (const id of localById.keys()) {
                if (!remoteById.has(id)) removedPrompts++;
            }

            const currentName = String(localName || localInsp.name || '').trim();
            const nextName = String(remoteInsp.name || '').trim();
            const changedFields = [];
            if (currentName && nextName && currentName !== nextName) {
                changedFields.push(`名称 (${currentName} → ${nextName})`);
            }
            if (localInsp.version !== remoteInsp.version) {
                changedFields.push(`版本号 (${localInsp.version || '无'} → ${remoteInsp.version || '无'})`);
            }
            if (addedPrompts > 0) changedFields.push(`新增提示词条目 (${addedPrompts})`);
            if (modifiedPrompts > 0) changedFields.push(`修改提示词条目 (${modifiedPrompts})`);
            if (removedPrompts > 0) changedFields.push(`移除提示词条目 (${removedPrompts})`);
            if (localInsp.temperature !== remoteInsp.temperature) {
                changedFields.push(`温度 (${localInsp.temperature ?? '-'} → ${remoteInsp.temperature ?? '-'})`);
            }
            if (localInsp.maxContext !== remoteInsp.maxContext) {
                changedFields.push(`最大上下文 (${localInsp.maxContext ?? '-'} → ${remoteInsp.maxContext ?? '-'})`);
            }
            if (localInsp.regexCount !== remoteInsp.regexCount) {
                changedFields.push(`预设正则 (${localInsp.regexCount} → ${remoteInsp.regexCount})`);
            }
            if (localInsp.helperScriptCount !== remoteInsp.helperScriptCount) {
                changedFields.push(`酒馆助手脚本 (${localInsp.helperScriptCount} → ${remoteInsp.helperScriptCount})`);
            }
            if (localHash !== remoteHash && changedFields.length === 0) {
                changedFields.push('其他配置字段变更');
            }

            return {
                type: 'preset',
                isIdentical: localHash === remoteHash && changedFields.length === 0,
                localName: currentName,
                remoteName: nextName,
                localVersion: localInsp.version || '未标注',
                remoteVersion: remoteInsp.version || '未标注',
                localHash,
                remoteHash,
                changedFields,
                metrics: {
                    prompts: { from: localInsp.promptCount, to: remoteInsp.promptCount },
                    addedPrompts,
                    modifiedPrompts,
                    removedPrompts,
                    regexes: { from: localInsp.regexCount, to: remoteInsp.regexCount },
                    helperScripts: { from: localInsp.helperScriptCount, to: remoteInsp.helperScriptCount },
                },
            };
        }

        // type === 'worldbook'
        const localNorm = normalizeWorldbookPayload(localData);
        const remoteNorm = remoteInspection.normalized;
        const localHash = await sha256Hex(canonicalStringify(localNorm.bookData));
        const remoteHash = remoteInspection.hash;

        const localEntries = Object.values(localNorm.entries);
        const remoteEntries = Object.values(remoteNorm.entries);
        const localByKey = new Map(localEntries.map(e => [`${e.uid}:${e.comment}`, e]));
        const remoteByKey = new Map(remoteEntries.map(e => [`${e.uid}:${e.comment}`, e]));

        let addedEntries = 0;
        let modifiedEntries = 0;
        let removedEntries = 0;

        for (const [k, re] of remoteByKey.entries()) {
            if (!localByKey.has(k)) addedEntries++;
            else if (canonicalStringify(localByKey.get(k)) !== canonicalStringify(re)) {
                modifiedEntries++;
            }
        }
        for (const k of localByKey.keys()) {
            if (!remoteByKey.has(k)) removedEntries++;
        }

        const currentName = String(localName || localNorm.name || '').trim();
        const nextName = String(remoteInspection.name || remoteNorm.name || '').trim();
        const changedFields = [];
        if (currentName && nextName && currentName !== nextName) {
            changedFields.push(`名称 (${currentName} → ${nextName})`);
        }
        if (addedEntries > 0) changedFields.push(`新增世界书词条 (${addedEntries})`);
        if (modifiedEntries > 0) changedFields.push(`修改世界书词条 (${modifiedEntries})`);
        if (removedEntries > 0) changedFields.push(`移除世界书词条 (${removedEntries})`);
        if (localHash !== remoteHash && changedFields.length === 0) {
            changedFields.push('词条或配置变更');
        }

        return {
            type: 'worldbook',
            isIdentical: localHash === remoteHash && changedFields.length === 0,
            localName: currentName,
            remoteName: nextName,
            localVersion: '本地',
            remoteVersion: remoteInspection.version || '最新',
            localHash,
            remoteHash,
            changedFields,
            metrics: {
                entries: { from: localNorm.entryCount, to: remoteNorm.entryCount },
                addedEntries,
                modifiedEntries,
                removedEntries,
            },
        };
    }

    /**
     * 原地无损更新角色卡（保留 avatar、聊天记录、本地世界书绑定及指定保护项）
     */
    static async updateCharacterInPlace({
        context,
        store,
        avatarId,
        remoteInspection,
        options = {},
        fetchImpl = globalThis.fetch,
    }) {
        if (!remoteInspection || remoteInspection.type !== 'character') {
            throw new Error('提供的远端资源不是有效的角色卡');
        }

        const preserve = {
            ...store.getPreserveDefaults('character'),
            ...options,
        };

        const { charObj: currentChar, worldbooks: currentWb } = await PlatformAdapter.getCharacterFullData(context, avatarId, { fetchImpl });
        const localNorm = normalizeCharacterPayload(currentChar);
        const remoteNorm = remoteInspection.normalized;

        // 1. 保存更新前快照，支持一键回滚
        store.saveSnapshot('character', avatarId, localNorm.v2Object, {
            name: localNorm.name,
            version: localNorm.version,
            worldbooks: currentWb,
        });

        // 2. 构建合并后的 V2 角色卡对象
        const merged = structuredClone(remoteNorm.v2Object);
        merged.avatar = avatarId;
        merged.chat = currentChar.chat || '';
        if (currentChar.create_date) {
            merged.create_date = currentChar.create_date;
        }
        if (!preserve.updateName && localNorm.name && remoteNorm.name !== localNorm.name) {
            merged.name = localNorm.name;
            merged.data.name = localNorm.name;
        }

        // 保留收藏状态
        if (preserve.preserveFavorite) {
            merged.fav = Boolean(currentChar.fav || localNorm.extensions.fav);
            merged.data.extensions.fav = merged.fav;
        }

        // 保留本地开场白（当用户勾选时）
        if (preserve.preserveFirstMessage) {
            merged.first_mes = localNorm.first_mes;
            merged.data.first_mes = localNorm.first_mes;
            merged.data.alternate_greetings = structuredClone(localNorm.alternate_greetings);
        }

        // 保留本地局部正则（当用户勾选时）
        if (preserve.preserveRegexScripts) {
            merged.data.extensions.regex_scripts = structuredClone(localNorm.extensions.regex_scripts);
        }

        // 保留酒馆助手运行时变量 (extensions.tavern_helper.variables)，同时更新脚本树 (scripts)
        if (preserve.preserveHelperVariables && isPlainObject(localNorm.extensions.tavern_helper)) {
            const localHelper = localNorm.extensions.tavern_helper;
            const remoteHelper = isPlainObject(merged.data.extensions.tavern_helper)
                ? merged.data.extensions.tavern_helper
                : {};
            merged.data.extensions.tavern_helper = {
                ...remoteHelper,
                scripts: Array.isArray(remoteHelper.scripts)
                    ? remoteHelper.scripts
                    : (Array.isArray(localHelper.scripts) ? structuredClone(localHelper.scripts) : []),
                variables: isPlainObject(localHelper.variables)
                    ? structuredClone(localHelper.variables)
                    : (isPlainObject(remoteHelper.variables) ? remoteHelper.variables : {}),
            };
        }

        // 处理世界书绑定与内置世界书同步
        let syncedWorldbookName = null;
        let renamedWorldbookFrom = '';
        const localPrimaryWb = String(currentWb.primary || localNorm.extensions.world || '').trim();
        const remoteBookName = String(remoteNorm.character_book?.name || '').trim();

        if (preserve.syncEmbeddedWorldbook && remoteNorm.hasCharacterBook && remoteNorm.character_book) {
            const shouldRenameBook = Boolean(preserve.updateWorldbookName && localPrimaryWb && remoteBookName && remoteBookName !== localPrimaryWb);
            const targetWbName = shouldRenameBook
                ? remoteBookName
                : (localPrimaryWb || remoteBookName || `${merged.name}_World`);

            const bookToSave = {
                ...structuredClone(remoteNorm.character_book),
                name: targetWbName,
            };
            const saveWbRes = await PlatformAdapter.saveWorldbookInPlace(context, targetWbName, bookToSave, { fetchImpl });
            syncedWorldbookName = targetWbName;
            merged.data.extensions.world = targetWbName;
            merged.world = targetWbName;
            merged.data.character_book = {
                ...structuredClone(remoteNorm.character_book),
                name: targetWbName,
            };

            if (shouldRenameBook) {
                renamedWorldbookFrom = localPrimaryWb;
                const wasGlobalActive = PlatformAdapter.getGlobalWorldbooks(context).includes(localPrimaryWb);
                if (wasGlobalActive) {
                    await PlatformAdapter.toggleGlobalWorldbook(context, targetWbName, true);
                    await PlatformAdapter.toggleGlobalWorldbook(context, localPrimaryWb, false);
                }
                const allChars = await PlatformAdapter.listCharacters(context);
                for (const ch of allChars) {
                    if (ch.id === avatarId) continue;
                    const additional = Array.isArray(ch.worldbookAdditional) ? ch.worldbookAdditional : [];
                    if (ch.worldbookPrimary === localPrimaryWb || additional.includes(localPrimaryWb)) {
                        await PlatformAdapter.rebindCharacterWorldbooks(
                            context,
                            ch.id,
                            {
                                primary: ch.worldbookPrimary === localPrimaryWb ? targetWbName : ch.worldbookPrimary,
                                additional: additional.map(w => (w === localPrimaryWb ? targetWbName : w)),
                            },
                            { fetchImpl }
                        );
                    }
                }
                const prevWbBinding = store.getBinding('worldbook', localPrimaryWb);
                if (prevWbBinding) {
                    store.setBinding('worldbook', targetWbName, {
                        ...prevWbBinding,
                        lastUpdatedAt: Date.now(),
                        lastCheckedAt: Date.now(),
                        hasUpdate: false,
                    });
                    store.removeBinding('worldbook', localPrimaryWb);
                }
                try {
                    await PlatformAdapter.deleteWorldbook(context, localPrimaryWb, { fetchImpl });
                } catch {
                    // Keep renamed worldbook even if deleting old file fails
                }
            } else if (store.getBinding('worldbook', targetWbName)) {
                const syncedHash = await sha256Hex(canonicalStringify(saveWbRes.bookData));
                store.setBinding('worldbook', targetWbName, {
                    lastHash: syncedHash,
                    remoteHash: syncedHash,
                    lastUpdatedAt: Date.now(),
                    lastCheckedAt: Date.now(),
                    hasUpdate: false,
                });
            }
        } else if (preserve.preserveWorldbookBinding && localPrimaryWb) {
            merged.data.extensions.world = localPrimaryWb;
            merged.world = localPrimaryWb;
        }

        // 3. 原地写盘并更新宿主内存
        const saveRes = await PlatformAdapter.saveCharacterInPlace(context, avatarId, merged, {
            pngBytes: remoteInspection.pngBytes || null,
            fetchImpl,
        });

        if (syncedWorldbookName) {
            const helper = globalThis.TavernHelper;
            if (helper && typeof helper.rebindCharWorldbooks === 'function') {
                try {
                    await helper.rebindCharWorldbooks(avatarId, {
                        primary: syncedWorldbookName,
                        additional: (Array.isArray(currentWb.additional) ? currentWb.additional : [])
                            .map(w => (renamedWorldbookFrom && w === renamedWorldbookFrom ? syncedWorldbookName : w)),
                    });
                } catch {
                    // Host character extensions.world was already updated via saveCharacterInPlace
                }
            }
        }

        // 4. 更新绑定记录
        const finalCanonical = canonicalStringify(normalizeCharacterPayload(merged).v2Object);
        const finalHash = await sha256Hex(finalCanonical);
        const binding = store.setBinding('character', avatarId, {
            sourceUrl: remoteInspection.sourceUrl || store.getBinding('character', avatarId)?.sourceUrl || '',
            lastHash: remoteInspection.hash || finalHash,
            remoteHash: remoteInspection.hash || finalHash,
            lastVersion: merged.data.character_version || '',
            remoteVersion: merged.data.character_version || '',
            lastUpdatedAt: Date.now(),
            lastCheckedAt: Date.now(),
            hasUpdate: false,
        });

        return {
            ok: true,
            type: 'character',
            id: avatarId,
            name: merged.name,
            version: merged.data.character_version || '',
            syncedWorldbookName,
            renamedWorldbookFrom,
            preservedChat: merged.chat,
            preservedWorldbook: merged.data.extensions.world || null,
            binding,
            saveResult: saveRes,
        };
    }

    /**
     * 原地无损更新预设（默认保护本地 API 连接地址/模型/来源，支持保留提示词开关与酒馆助手变量）
     */
    static async updatePresetInPlace({
        context,
        store,
        presetName,
        remoteInspection,
        options = {},
        fetchImpl = globalThis.fetch,
    }) {
        if (!remoteInspection || remoteInspection.type !== 'preset') {
            throw new Error('提供的远端资源不是有效的预设');
        }

        const preserve = {
            ...store.getPreserveDefaults('preset'),
            ...options,
        };

        let currentPreset = {};
        try {
            currentPreset = await PlatformAdapter.getPresetFullData(context, presetName, { fetchImpl });
        } catch {
            currentPreset = {};
        }

        const remoteName = String(remoteInspection.name || '').trim();
        const targetName = (preserve.updateName && remoteName) ? remoteName : presetName;
        const renamed = targetName !== presetName;

        const pm = context?.getPresetManager?.('openai');
        const activePresetName = String(
            pm?.getSelectedPresetName?.() ||
            globalThis.TavernHelper?.getLoadedPresetName?.() ||
            context?.chatCompletionSettings?.preset_settings_openai ||
            globalThis.oai_settings?.preset_settings_openai ||
            ''
        ).trim();
        const wasActive = activePresetName === presetName;

        const merged = structuredClone(remoteInspection.rawJson);
        if (renamed || Object.hasOwn(merged, 'name')) {
            merged.name = targetName;
        }

        // 1. 保护本地 API 连接与路由字段（优先从原预设取，其次从当前活跃 oai_settings 取）
        if (preserve.protectConnectionFields) {
            const activeOai = context?.chatCompletionSettings || globalThis.oai_settings || {};
            for (const field of PROTECTED_PRESET_CONNECTION_FIELDS) {
                if (Object.hasOwn(currentPreset, field)) {
                    merged[field] = structuredClone(currentPreset[field]);
                } else if (Object.hasOwn(activeOai, field)) {
                    merged[field] = structuredClone(activeOai[field]);
                } else {
                    delete merged[field];
                }
            }
        }

        // 2. 保留本地同名提示词条目的启用开关状态 (enabled)
        if (preserve.preservePromptToggles) {
            if (Array.isArray(currentPreset.prompts) && Array.isArray(merged.prompts)) {
                const localEnabledMap = new Map();
                for (const p of currentPreset.prompts) {
                    const key = p?.identifier || p?.id || p?.name;
                    if (key && typeof p.enabled === 'boolean') {
                        localEnabledMap.set(key, p.enabled);
                    }
                }
                for (const p of merged.prompts) {
                    const key = p?.identifier || p?.id || p?.name;
                    if (key && localEnabledMap.has(key)) {
                        p.enabled = localEnabledMap.get(key);
                    }
                }
            }

            if (Array.isArray(currentPreset.prompt_order) && Array.isArray(merged.prompt_order)) {
                const localOrderToggle = new Map();
                for (const group of currentPreset.prompt_order) {
                    if (!Array.isArray(group?.order)) continue;
                    for (const item of group.order) {
                        if (item?.identifier && typeof item.enabled === 'boolean') {
                            localOrderToggle.set(`${group.character_id}:${item.identifier}`, item.enabled);
                        }
                    }
                }
                for (const group of merged.prompt_order) {
                    if (!Array.isArray(group?.order)) continue;
                    for (const item of group.order) {
                        const k = `${group.character_id}:${item?.identifier}`;
                        if (localOrderToggle.has(k)) {
                            item.enabled = localOrderToggle.get(k);
                        }
                    }
                }
            }
        }

        // 3. 保留预设内酒馆助手运行时变量 (extensions.tavern_helper.variables)
        if (preserve.preserveHelperVariables && isPlainObject(currentPreset.extensions?.tavern_helper)) {
            const localHelper = currentPreset.extensions.tavern_helper;
            merged.extensions = isPlainObject(merged.extensions) ? merged.extensions : {};
            const remoteHelper = isPlainObject(merged.extensions.tavern_helper) ? merged.extensions.tavern_helper : {};
            merged.extensions.tavern_helper = {
                ...remoteHelper,
                scripts: Array.isArray(remoteHelper.scripts)
                    ? remoteHelper.scripts
                    : (Array.isArray(localHelper.scripts) ? structuredClone(localHelper.scripts) : []),
                variables: isPlainObject(localHelper.variables)
                    ? structuredClone(localHelper.variables)
                    : (isPlainObject(remoteHelper.variables) ? remoteHelper.variables : {}),
            };
        }

        const saveRes = await PlatformAdapter.savePresetInPlace(context, targetName, merged, { fetchImpl });
        const finalPresetName = saveRes.name || targetName;

        if (Object.keys(currentPreset).length > 0) {
            store.saveSnapshot('preset', finalPresetName, currentPreset, {
                name: finalPresetName,
                previousId: finalPresetName !== presetName ? presetName : '',
            });
        }

        const prevBinding = store.getBinding('preset', presetName) || {};
        if (finalPresetName !== presetName) {
            if (wasActive) {
                await PlatformAdapter.activatePreset(context, finalPresetName);
            }
            try {
                await PlatformAdapter.deletePreset(context, presetName, { fetchImpl });
            } catch {
                // Keep new preset even if old preset deletion fails
            }
            store.removeBinding('preset', presetName);
            store.clearSnapshot('preset', presetName);
            for (const charBinding of store.listBoundResources('character')) {
                if (charBinding.linkedPreset === presetName) {
                    store.setBinding('character', charBinding.id, { linkedPreset: finalPresetName });
                }
            }
        }

        const binding = store.setBinding('preset', finalPresetName, {
            ...prevBinding,
            sourceUrl: remoteInspection.sourceUrl || prevBinding.sourceUrl || '',
            lastHash: remoteInspection.hash,
            remoteHash: remoteInspection.hash,
            lastVersion: remoteInspection.version || '',
            remoteVersion: remoteInspection.version || '',
            lastUpdatedAt: Date.now(),
            lastCheckedAt: Date.now(),
            hasUpdate: false,
        });

        return {
            ok: true,
            type: 'preset',
            id: finalPresetName,
            name: finalPresetName,
            previousName: finalPresetName !== presetName ? presetName : '',
            version: remoteInspection.version || '',
            binding,
            saveResult: saveRes,
        };
    }

    /**
     * 原地无损更新世界书（保持全局与角色绑定关系不变，可选保留仅本地存在的词条）
     */
    static async updateWorldbookInPlace({
        context,
        store,
        worldName,
        remoteInspection,
        options = {},
        fetchImpl = globalThis.fetch,
    }) {
        if (!remoteInspection || remoteInspection.type !== 'worldbook') {
            throw new Error('提供的远端资源不是有效的世界书');
        }

        const preserve = {
            ...store.getPreserveDefaults('worldbook'),
            ...options,
        };

        let currentBook = null;
        try {
            currentBook = await PlatformAdapter.getWorldbookFullData(context, worldName, { fetchImpl });
        } catch {
            currentBook = null;
        }

        const remoteName = String(remoteInspection.name || '').trim();
        const targetName = (preserve.updateName && remoteName) ? remoteName : worldName;
        const renamed = targetName !== worldName;

        const targetBookData = structuredClone(remoteInspection.normalized.bookData);
        if (renamed || Object.hasOwn(targetBookData, 'name')) {
            targetBookData.name = targetName;
        }

        if (preserve.mergeKeepLocalOnlyEntries && currentBook?.entries) {
            const remoteComments = new Set(
                Object.values(targetBookData.entries).map(e => `${e.comment}::${(e.key || []).join(',')}`)
            );
            let maxUid = Object.values(targetBookData.entries).reduce(
                (max, e) => Math.max(max, Number.isInteger(e.uid) ? e.uid : 0),
                -1
            );
            for (const localEntry of Object.values(currentBook.entries)) {
                const sig = `${localEntry.comment}::${(localEntry.key || []).join(',')}`;
                if (!remoteComments.has(sig)) {
                    maxUid += 1;
                    targetBookData.entries[String(maxUid)] = {
                        ...structuredClone(localEntry),
                        uid: maxUid,
                    };
                }
            }
        }

        const wasGlobalActive = renamed && PlatformAdapter.getGlobalWorldbooks(context).includes(worldName);
        const boundChars = renamed ? await PlatformAdapter.listCharacters(context) : [];

        const saveRes = await PlatformAdapter.saveWorldbookInPlace(context, targetName, targetBookData, { fetchImpl });

        if (currentBook && currentBook.entries) {
            store.saveSnapshot('worldbook', targetName, currentBook, {
                name: targetName,
                previousId: renamed ? worldName : '',
            });
        }

        const prevBinding = store.getBinding('worldbook', worldName) || {};
        if (renamed) {
            if (wasGlobalActive) {
                await PlatformAdapter.toggleGlobalWorldbook(context, targetName, true);
            }
            for (const ch of boundChars) {
                const additional = Array.isArray(ch.worldbookAdditional) ? ch.worldbookAdditional : [];
                const nextPrimary = ch.worldbookPrimary === worldName ? targetName : ch.worldbookPrimary;
                const nextAdditional = additional.map(w => (w === worldName ? targetName : w));
                if (ch.worldbookPrimary === worldName || additional.includes(worldName)) {
                    await PlatformAdapter.rebindCharacterWorldbooks(
                        context,
                        ch.id,
                        { primary: nextPrimary, additional: nextAdditional },
                        { fetchImpl }
                    );
                }
            }
            try {
                await PlatformAdapter.deleteWorldbook(context, worldName, { fetchImpl });
            } catch {
                // Keep updated worldbook even if deleting old name fails
            }
            store.removeBinding('worldbook', worldName);
            store.clearSnapshot('worldbook', worldName);
        }

        const binding = store.setBinding('worldbook', targetName, {
            ...prevBinding,
            sourceUrl: remoteInspection.sourceUrl || prevBinding.sourceUrl || '',
            lastHash: remoteInspection.hash,
            remoteHash: remoteInspection.hash,
            lastUpdatedAt: Date.now(),
            lastCheckedAt: Date.now(),
            hasUpdate: false,
        });

        return {
            ok: true,
            type: 'worldbook',
            id: targetName,
            name: targetName,
            previousName: renamed ? worldName : '',
            entryCount: saveRes.entryCount,
            binding,
            saveResult: saveRes,
        };
    }

    /**
     * 一键回滚资源到最近一次原地更新前的快照
     */
    static async rollbackResource({
        context,
        store,
        type,
        id,
        fetchImpl = globalThis.fetch,
    }) {
        const snap = store.getSnapshot(type, id);
        if (!snap || !snap.payload) {
            throw new Error(`未找到 [${id}] 的本地回滚快照`);
        }

        const restoreId = snap.metadata?.previousId || id;
        const renamed = restoreId !== id;

        if (type === 'character') {
            await PlatformAdapter.saveCharacterInPlace(context, id, snap.payload, { fetchImpl });
        } else if (type === 'preset') {
            const pm = context?.getPresetManager?.('openai');
            const activeName = String(
                pm?.getSelectedPresetName?.() ||
                context?.chatCompletionSettings?.preset_settings_openai ||
                globalThis.oai_settings?.preset_settings_openai ||
                ''
            ).trim();
            const wasActive = renamed && activeName === id;
            await PlatformAdapter.savePresetInPlace(context, restoreId, snap.payload, { fetchImpl });
            if (renamed) {
                if (wasActive) {
                    await PlatformAdapter.activatePreset(context, restoreId);
                }
                const prevBinding = store.getBinding('preset', id);
                if (prevBinding) {
                    store.setBinding('preset', restoreId, prevBinding);
                    store.removeBinding('preset', id);
                }
                try {
                    await PlatformAdapter.deletePreset(context, id, { fetchImpl });
                } catch {
                    // Ignore delete error during rollback
                }
            }
        } else if (type === 'worldbook') {
            const wasGlobalActive = renamed && PlatformAdapter.getGlobalWorldbooks(context).includes(id);
            const boundChars = renamed ? await PlatformAdapter.listCharacters(context) : [];
            await PlatformAdapter.saveWorldbookInPlace(context, restoreId, snap.payload, { fetchImpl });
            if (renamed) {
                if (wasGlobalActive) {
                    await PlatformAdapter.toggleGlobalWorldbook(context, restoreId, true);
                }
                for (const ch of boundChars) {
                    const additional = Array.isArray(ch.worldbookAdditional) ? ch.worldbookAdditional : [];
                    if (ch.worldbookPrimary === id || additional.includes(id)) {
                        await PlatformAdapter.rebindCharacterWorldbooks(
                            context,
                            ch.id,
                            {
                                primary: ch.worldbookPrimary === id ? restoreId : ch.worldbookPrimary,
                                additional: additional.map(w => (w === id ? restoreId : w)),
                            },
                            { fetchImpl }
                        );
                    }
                }
                const prevBinding = store.getBinding('worldbook', id);
                if (prevBinding) {
                    store.setBinding('worldbook', restoreId, prevBinding);
                    store.removeBinding('worldbook', id);
                }
                try {
                    await PlatformAdapter.deleteWorldbook(context, id, { fetchImpl });
                } catch {
                    // Ignore delete error during rollback
                }
            }
        } else {
            throw new Error(`不支持回滚的资源类型: ${type}`);
        }

        store.clearSnapshot(type, id);
        return {
            ok: true,
            type,
            id: restoreId,
            restoredFrom: snap.savedAt,
        };
    }
}
