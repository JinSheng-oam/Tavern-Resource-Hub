/**
 * Tavern-Resource-Hub: Dual-Host (SillyTavern & TauriTavern) + Tavern Helper Adapter
 * 封装角色卡、预设、世界书的枚举、读取、原地保存与绑定操作。
 */

import {
    isPngBytes,
    parsePngCharacterCard,
    encodePngCharacterCard,
    normalizeCharacterPayload,
    normalizeWorldbookPayload,
    inspectPresetPayload,
    MINIMAL_1X1_PNG,
} from './card-codec.js';

export class PlatformAdapter {
    /**
     * 探测当前运行宿主环境与酒馆助手 (Tavern Helper / JS-Slash-Runner) 状态
     */
    static detectEnvironment(context = globalThis.SillyTavern?.getContext?.()) {
        const isTauri = typeof window !== 'undefined' && Boolean(
            window.__TAURITAVERN__ ||
            window.__TAURITAVERN_HOST__ ||
            window.__TAURI_RUNNING__ ||
            window.__TAURI__
        );
        const host = isTauri
            ? 'TauriTavern'
            : (context || typeof globalThis.SillyTavern !== 'undefined' ? 'SillyTavern' : 'MockHost');

        const helper = (typeof globalThis !== 'undefined' && globalThis.TavernHelper) ? globalThis.TavernHelper : null;
        let helperVersion = null;
        if (helper && typeof helper.getTavernHelperVersion === 'function') {
            try {
                helperVersion = String(helper.getTavernHelperVersion() || '');
            } catch {
                helperVersion = 'detected';
            }
        } else if (helper) {
            helperVersion = 'detected';
        }

        return {
            host,
            isTauri,
            hasTavernHelper: Boolean(helper),
            tavernHelperVersion: helperVersion,
            helper,
        };
    }

    static getHeaders(context) {
        return context?.getRequestHeaders?.() || { 'Content-Type': 'application/json' };
    }

    static async _readErrorDetail(res) {
        if (!res) return '';
        try {
            const text = await res.text();
            if (!text) return `HTTP ${res.status}`;
            try {
                const json = JSON.parse(text);
                return json?.error || json?.message || `HTTP ${res.status}`;
            } catch {
                return `HTTP ${res.status}: ${text.slice(0, 120)}`;
            }
        } catch {
            return `HTTP ${res.status}`;
        }
    }

    static _parseJsonDataObject(char) {
        if (typeof char?.json_data !== 'string' || !char.json_data.trim().startsWith('{')) {
            return null;
        }
        try {
            const parsed = JSON.parse(char.json_data);
            return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : null;
        } catch {
            return null;
        }
    }

    static _syncPresetManagerOption(pm, cleanName, cloned) {
        if (!pm) return;
        const list = typeof pm.getPresetList === 'function' ? pm.getPresetList() : null;
        const presetsObj = list?.presets || pm.presets;
        const namesObj = list?.preset_names || pm.preset_names;
        let targetVal = null;
        if (Array.isArray(presetsObj) && namesObj && typeof namesObj === 'object') {
            if (Object.hasOwn(namesObj, cleanName)) {
                targetVal = namesObj[cleanName];
                presetsObj[targetVal] = structuredClone(cloned);
            } else {
                targetVal = presetsObj.push(structuredClone(cloned)) - 1;
                namesObj[cleanName] = targetVal;
            }
        } else if (presetsObj && typeof presetsObj === 'object' && !Array.isArray(presetsObj)) {
            presetsObj[cleanName] = structuredClone(cloned);
            targetVal = cleanName;
        }
        try {
            const selectEl = pm.select?.[0] || pm.select;
            if (targetVal !== null && selectEl && typeof selectEl.querySelectorAll === 'function' && typeof document !== 'undefined') {
                const exists = Array.from(selectEl.options || []).some(opt => opt.textContent === cleanName);
                if (!exists) {
                    const opt = document.createElement('option');
                    opt.value = String(targetVal);
                    opt.textContent = cleanName;
                    selectEl.append(opt);
                }
            }
        } catch {
            // Ignore DOM select sync error in non-DOM/mock environments
        }
    }

    static _removePresetManagerOption(pm, cleanName) {
        if (!pm) return;
        const list = typeof pm.getPresetList === 'function' ? pm.getPresetList() : null;
        const presetsObj = list?.presets || pm.presets;
        const namesObj = list?.preset_names || pm.preset_names;
        let removedVal = cleanName;
        if (namesObj && typeof namesObj === 'object' && !Array.isArray(namesObj) && Object.hasOwn(namesObj, cleanName)) {
            removedVal = namesObj[cleanName];
            delete namesObj[cleanName];
            if (Array.isArray(presetsObj)) {
                presetsObj[removedVal] = undefined;
            }
        } else if (presetsObj && typeof presetsObj === 'object' && !Array.isArray(presetsObj)) {
            delete presetsObj[cleanName];
        }
        try {
            const selectEl = pm.select?.[0] || pm.select;
            if (selectEl && selectEl.options) {
                for (const opt of Array.from(selectEl.options)) {
                    if (opt.textContent === cleanName || opt.value === String(removedVal)) {
                        opt.remove();
                    }
                }
            }
        } catch {
            // Ignore DOM select sync error
        }
    }

    // =========================================================================
    // 1. 角色卡 (Character Cards)
    // =========================================================================

    /**
     * 获取角色卡绑定的主世界书与附加世界书
     */
    static getCharacterWorldbookBindings(context, charObj) {
        const avatarId = charObj?.avatar || '';
        const primaryFromCard = String(charObj?.data?.extensions?.world || charObj?.world || '').trim() || null;

        const helper = globalThis.TavernHelper;
        if (helper && typeof helper.getCharWorldbookNames === 'function' && avatarId) {
            try {
                const res = helper.getCharWorldbookNames(avatarId);
                if (res && typeof res === 'object') {
                    return {
                        primary: res.primary || primaryFromCard || null,
                        additional: Array.isArray(res.additional) ? [...res.additional] : [],
                    };
                }
            } catch {
                // Fallback to native context
            }
        }

        const charLoreList =
            context?.worldInfoSettings?.char_lore ||
            context?.powerUserSettings?.world_info?.char_lore ||
            context?.extensionSettings?.world_info?.char_lore ||
            [];
        const cleanAvatarName = avatarId.replace(/\.png$/i, '');
        const matchedEntry = Array.isArray(charLoreList)
            ? charLoreList.find(item => item && (item.name === avatarId || item.name === cleanAvatarName))
            : null;
        const additional = Array.isArray(matchedEntry?.extraBooks) ? [...matchedEntry.extraBooks] : [];

        return {
            primary: primaryFromCard,
            additional,
        };
    }

    /**
     * 列出宿主中的所有角色卡摘要信息
     */
    static async listCharacters(context, { unshallowAll = false } = {}) {
        if (!context || !Array.isArray(context.characters)) return [];
        const activeChar = context.characters?.[context.characterId];
        const activeAvatar = activeChar?.avatar || null;

        const results = [];
        for (let i = 0; i < context.characters.length; i++) {
            let char = context.characters[i];
            if (!char || (!char.name && !char.avatar)) continue;

            if (unshallowAll && char.shallow && typeof context.unshallowCharacter === 'function') {
                try {
                    await context.unshallowCharacter(String(i));
                    char = context.characters[i] || char;
                } catch {
                    // Keep shallow data if unshallow fails
                }
            }

            const avatarId = String(char.avatar || `${char.name}.png`);
            const embedded = PlatformAdapter._parseJsonDataObject(char);
            const ed = (embedded?.data && typeof embedded.data === 'object') ? embedded.data : {};
            const d = (char.data && typeof char.data === 'object') ? char.data : {};
            const ext = {
                ...(embedded?.extensions && typeof embedded.extensions === 'object' ? embedded.extensions : {}),
                ...(ed.extensions && typeof ed.extensions === 'object' ? ed.extensions : {}),
                ...(char.extensions && typeof char.extensions === 'object' ? char.extensions : {}),
                ...(d.extensions && typeof d.extensions === 'object' ? d.extensions : {}),
            };
            const wbBindings = PlatformAdapter.getCharacterWorldbookBindings(context, {
                ...char,
                data: { ...ed, ...d, extensions: ext },
            });
            const regexScripts = Array.isArray(ext.regex_scripts) ? ext.regex_scripts : [];
            const helperScripts = Array.isArray(ext.tavern_helper?.scripts) ? ext.tavern_helper.scripts : [];
            const altGreetings = Array.isArray(d.alternate_greetings) && d.alternate_greetings.length > 0
                ? d.alternate_greetings
                : (Array.isArray(char.alternate_greetings) && char.alternate_greetings.length > 0
                    ? char.alternate_greetings
                    : (Array.isArray(ed.alternate_greetings) ? ed.alternate_greetings : []));

            const avatarUrl = typeof context.getThumbnailUrl === 'function'
                ? context.getThumbnailUrl('avatar', avatarId)
                : `/characters/${encodeURIComponent(avatarId)}`;

            const charBook = d.character_book || char.character_book || ed.character_book || embedded?.character_book || null;
            const charBookEntries = charBook?.entries;
            const hasEmbeddedBook = Boolean(charBook && (
                Array.isArray(charBookEntries)
                    ? charBookEntries.length > 0
                    : Object.keys(charBookEntries || {}).length > 0
            ));

            results.push({
                chid: i,
                id: avatarId,
                avatar: avatarId,
                avatarUrl,
                name: String(char.name || d.name || ed.name || avatarId.replace(/\.png$/i, '')),
                version: String(d.character_version || char.character_version || ed.character_version || embedded?.character_version || ''),
                creator: String(d.creator || char.creator || ed.creator || embedded?.creator || ''),
                description: String(char.description || d.description || ed.description || embedded?.description || ''),
                firstMessage: String(char.first_mes || d.first_mes || ed.first_mes || embedded?.first_mes || ''),
                greetingCount: 1 + altGreetings.length,
                fav: Boolean(char.fav || ext.fav),
                isCurrent: activeAvatar === avatarId || String(context.characterId) === String(i),
                chat: String(char.chat || ''),
                tags: (Array.isArray(char.tags) && char.tags.length > 0)
                    ? char.tags
                    : ((Array.isArray(d.tags) && d.tags.length > 0) ? d.tags : (Array.isArray(ed.tags) ? ed.tags : [])),
                worldbookPrimary: wbBindings.primary,
                worldbookAdditional: wbBindings.additional,
                hasEmbeddedBook,
                embeddedBookName: String(charBook?.name || ''),
                regexCount: regexScripts.length,
                helperScriptCount: helperScripts.length,
                shallow: Boolean(char.shallow),
            });
        }

        return results;
    }

    /**
     * 根据 avatarId（或角色名）查找并读取完整角色卡对象（自动执行 unshallow / API / PNG 回退补全）
     */
    static async getCharacterFullData(context, avatarOrName, { fetchImpl = globalThis.fetch } = {}) {
        if (!context || !Array.isArray(context.characters)) {
            throw new Error('宿主角色列表未就绪');
        }

        let chid = context.characters.findIndex(c => c && c.avatar === avatarOrName);
        if (chid === -1) {
            chid = context.characters.findIndex(c => c && c.name === avatarOrName);
        }
        if (chid === -1) {
            throw new Error(`未找到目标角色卡: ${avatarOrName}`);
        }

        if (context.characters[chid]?.shallow && typeof context.unshallowCharacter === 'function') {
            try {
                await context.unshallowCharacter(String(chid));
            } catch {
                // Continue to API/PNG fallback
            }
        }

        let charObj = structuredClone(context.characters[chid]);
        const hasCoreText = Boolean(
            charObj.description ||
            charObj.first_mes ||
            charObj.data?.description ||
            charObj.data?.first_mes ||
            (typeof charObj.json_data === 'string' && charObj.json_data.trim().startsWith('{'))
        );

        // 若内存对象仍为浅层摘要，尝试通过宿主 /api/characters/get 补全
        if ((!hasCoreText || charObj.shallow) && typeof fetchImpl === 'function' && charObj.avatar) {
            try {
                const res = await fetchImpl('/api/characters/get', {
                    method: 'POST',
                    headers: PlatformAdapter.getHeaders(context),
                    body: JSON.stringify({ avatar_url: charObj.avatar }),
                });
                if (res.ok) {
                    const remoteChar = await res.json();
                    if (remoteChar && typeof remoteChar === 'object') {
                        charObj = { ...charObj, ...remoteChar, shallow: false };
                    }
                }
            } catch {
                // Try PNG chunk fallback next
            }
        }

        // 若依然缺失正文，尝试直接读取角色卡 PNG 文件内嵌的 chara/ccv3 元数据
        const stillMissing = !charObj.description && !charObj.first_mes && !charObj.data?.description && !charObj.data?.first_mes;
        if (stillMissing && typeof fetchImpl === 'function' && charObj.avatar && String(charObj.avatar).toLowerCase().endsWith('.png')) {
            try {
                const imgRes = await fetchImpl(`/characters/${encodeURIComponent(charObj.avatar)}`, { method: 'GET' });
                if (imgRes.ok) {
                    const ab = await imgRes.arrayBuffer();
                    const u8 = new Uint8Array(ab);
                    if (isPngBytes(u8)) {
                        const parsed = await parsePngCharacterCard(u8);
                        charObj = {
                            ...parsed.normalized.v2Object,
                            ...charObj,
                            data: parsed.normalized.v2Object.data,
                            shallow: false,
                        };
                    }
                }
            } catch {
                // Keep available fields
            }
        }

        const worldbooks = PlatformAdapter.getCharacterWorldbookBindings(context, charObj);
        return {
            chid,
            avatarId: charObj.avatar,
            charObj,
            worldbooks,
        };
    }

    /**
     * 原地保存角色卡数据（保持 avatar 文件名与聊天记录不变）
     * @param {Object} context
     * @param {string} avatarId
     * @param {Object} mergedV2Card 合并后的完整 V2/V3 角色卡对象
     * @param {Object} [options]
     * @param {Uint8Array|null} [options.pngBytes=null] 如果远端提供的是新 PNG 图片，则携带其字节流
     * @param {Function} [options.fetchImpl]
     */
    static async saveCharacterInPlace(context, avatarId, mergedV2Card, {
        pngBytes = null,
        fetchImpl = globalThis.fetch,
    } = {}) {
        const env = PlatformAdapter.detectEnvironment(context);
        const { chid, charObj } = await PlatformAdapter.getCharacterFullData(context, avatarId, { fetchImpl });
        const normalized = normalizeCharacterPayload(mergedV2Card);
        const v2 = normalized.v2Object;

        // 锁定身份字段：avatar 与 chat 与 create_date 绝不改变
        v2.avatar = avatarId;
        v2.chat = charObj.chat || v2.chat || '';
        if (charObj.create_date) {
            v2.create_date = charObj.create_date;
        }

        let persistedViaApi = false;
        let lastApiError = '';
        let hadHttpFailure = false;
        const headers = PlatformAdapter.getHeaders(context);

        if (typeof fetchImpl === 'function') {
            if (typeof FormData === 'function' && typeof Blob === 'function') {
                try {
                    const formData = new FormData();
                    formData.append('avatar_url', avatarId);
                    formData.append('ch_name', v2.name);
                    formData.append('description', v2.description);
                    formData.append('personality', v2.personality);
                    formData.append('first_mes', v2.first_mes);
                    formData.append('scenario', v2.scenario);
                    formData.append('mes_example', v2.mes_example);
                    formData.append('creator_notes', v2.data.creator_notes);
                    formData.append('system_prompt', v2.data.system_prompt);
                    formData.append('post_history_instructions', v2.data.post_history_instructions);
                    formData.append('creator', v2.data.creator);
                    formData.append('character_version', v2.data.character_version);
                    formData.append('talkativeness', String(v2.talkativeness));
                    formData.append('fav', String(v2.fav));
                    formData.append('tags', Array.isArray(v2.tags) ? v2.tags.join(', ') : '');
                    for (const greeting of (Array.isArray(v2.data.alternate_greetings) ? v2.data.alternate_greetings : [])) {
                        formData.append('alternate_greetings', String(greeting));
                    }
                    if (v2.data.extensions?.depth_prompt && typeof v2.data.extensions.depth_prompt === 'object') {
                        const dp = v2.data.extensions.depth_prompt;
                        if (dp.prompt !== undefined) formData.append('depth_prompt_prompt', String(dp.prompt));
                        if (dp.depth !== undefined) formData.append('depth_prompt_depth', String(dp.depth));
                        if (dp.role !== undefined) formData.append('depth_prompt_role', String(dp.role));
                    }
                    formData.append('extensions', JSON.stringify(v2.data.extensions));
                    formData.append('chat', v2.chat);
                    if (v2.create_date) formData.append('create_date', v2.create_date);
                    formData.append('json_data', JSON.stringify(v2));

                    if (pngBytes && isPngBytes(pngBytes)) {
                        const encodedPng = encodePngCharacterCard(pngBytes, v2);
                        formData.append('avatar', new Blob([encodedPng], { type: 'image/png' }), avatarId);
                    }

                    const editHeaders = { ...headers };
                    delete editHeaders['Content-Type'];
                    delete editHeaders['content-type'];

                    const editRes = await fetchImpl('/api/characters/edit', {
                        method: 'POST',
                        headers: editHeaders,
                        body: formData,
                    });
                    if (editRes.ok) {
                        persistedViaApi = true;
                    } else {
                        hadHttpFailure = true;
                        lastApiError = await PlatformAdapter._readErrorDetail(editRes);
                    }
                } catch (err) {
                    lastApiError = err?.message || String(err);
                }
            }

            if (!persistedViaApi) {
                try {
                    const mergePayload = structuredClone(v2);
                    if (mergePayload.data?.character_book && typeof mergePayload.data.character_book === 'object') {
                        const cb = mergePayload.data.character_book;
                        if (!cb.extensions || typeof cb.extensions !== 'object' || Array.isArray(cb.extensions)) {
                            cb.extensions = {};
                        }
                        if (!Array.isArray(cb.entries) && cb.entries && typeof cb.entries === 'object') {
                            cb.entries = Object.values(cb.entries);
                        }
                    }
                    const mergeRes = await fetchImpl('/api/characters/merge-attributes', {
                        method: 'POST',
                        headers,
                        body: JSON.stringify({
                            avatar: avatarId,
                            ...mergePayload,
                        }),
                    });
                    if (mergeRes.ok) {
                        persistedViaApi = true;
                    } else {
                        hadHttpFailure = true;
                        lastApiError = await PlatformAdapter._readErrorDetail(mergeRes);
                    }
                } catch (err) {
                    lastApiError = lastApiError || err?.message || String(err);
                }
            }
        }

        if (!persistedViaApi && (hadHttpFailure || env.host !== 'MockHost')) {
            throw new Error(`保存角色卡 [${avatarId}] 失败: ${lastApiError || '宿主写入接口未成功'}`);
        }

        // 同步更新宿主内存中的 context.characters[chid]
        const updatedInMemory = {
            ...charObj,
            ...v2,
            avatar: avatarId,
            chat: v2.chat,
            shallow: false,
            json_data: JSON.stringify(v2),
            data: structuredClone(v2.data),
        };
        context.characters[chid] = updatedInMemory;

        if (persistedViaApi) {
            if (typeof context.getOneCharacter === 'function') {
                try {
                    await context.getOneCharacter(avatarId);
                } catch {
                    // Fall back to getCharacters or keep memory update
                }
            } else if (typeof context.getCharacters === 'function') {
                try {
                    await context.getCharacters();
                } catch {
                    // Keep memory update
                }
            }
            const currentIdx = context.characters.findIndex(c => c && c.avatar === avatarId);
            if (currentIdx !== -1) {
                const reloaded = context.characters[currentIdx];
                if (!reloaded?.data?.character_version && v2.data.character_version) {
                    context.characters[currentIdx] = {
                        ...reloaded,
                        data: { ...(reloaded.data || {}), ...structuredClone(v2.data) },
                    };
                }
            }
        }

        return {
            ok: true,
            chid,
            avatarId,
            persistedViaApi,
            character: context.characters[chid] || updatedInMemory,
        };
    }

    /**
     * 导入全新角色卡到宿主
     */
    static async importNewCharacterToHost(context, remoteInspection, { fetchImpl = globalThis.fetch } = {}) {
        const helper = globalThis.TavernHelper;
        const v2 = remoteInspection.normalized.v2Object;
        const pngBytes = remoteInspection.pngBytes
            ? encodePngCharacterCard(remoteInspection.pngBytes, v2)
            : encodePngCharacterCard(MINIMAL_1X1_PNG, v2);

        if (helper && typeof helper.importRawCharacter === 'function' && typeof Blob === 'function') {
            const res = await helper.importRawCharacter(
                `${v2.name}.png`,
                new Blob([pngBytes], { type: 'image/png' })
            );
            if (res && res.ok !== false) {
                await context?.getCharacters?.();
                const created = context?.characters?.findLast?.(c => c?.name === v2.name) ||
                    context?.characters?.find?.(c => c?.name === v2.name);
                return {
                    ok: true,
                    avatarId: created?.avatar || `${v2.name}.png`,
                    name: v2.name,
                };
            }
        }

        if (typeof fetchImpl === 'function' && typeof FormData === 'function' && typeof Blob === 'function') {
            const headers = { ...PlatformAdapter.getHeaders(context) };
            delete headers['Content-Type'];
            delete headers['content-type'];

            const formData = new FormData();
            formData.append('avatar', new Blob([pngBytes], { type: 'image/png' }), `${v2.name}.png`);
            formData.append('file_type', 'png');

            const res = await fetchImpl('/api/characters/import', {
                method: 'POST',
                headers,
                body: formData,
            });
            if (!res.ok) {
                throw new Error(`导入新角色卡失败: HTTP ${res.status}`);
            }
            let data = {};
            try {
                data = await res.json();
            } catch {
                // Ignore non-JSON response
            }
            await context?.getCharacters?.();
            const avatarId = data.file_name
                ? (String(data.file_name).endsWith('.png') ? data.file_name : `${data.file_name}.png`)
                : (context?.characters?.find?.(c => c?.name === v2.name)?.avatar || `${v2.name}.png`);
            return {
                ok: true,
                avatarId,
                name: v2.name,
            };
        }

        // Mock / 离线测试环境回退：直接推入 context.characters
        if (context && Array.isArray(context.characters)) {
            const existingIds = new Set(context.characters.map(c => c?.avatar));
            let avatarId = `${v2.name}.png`;
            let suffix = 1;
            while (existingIds.has(avatarId)) {
                avatarId = `${v2.name}_${suffix++}.png`;
            }
            const newChar = {
                ...structuredClone(v2),
                avatar: avatarId,
                chat: `${v2.name} - default`,
                shallow: false,
            };
            context.characters.push(newChar);
            return {
                ok: true,
                avatarId,
                name: v2.name,
            };
        }

        throw new Error('当前环境不支持导入新角色卡');
    }

    // =========================================================================
    // 2. 预设 (Chat Completion Presets)
    // =========================================================================

    /**
     * 获取宿主中的预设字典与当前活跃预设名称
     */
    static async listPresets(context, { fetchImpl = globalThis.fetch } = {}) {
        const presetMap = new Map();
        const pm = context?.getPresetManager?.('openai');
        const helper = globalThis.TavernHelper;
        let activePresetName = '';

        if (pm && typeof pm.getSelectedPresetName === 'function') {
            try {
                activePresetName = String(pm.getSelectedPresetName() || '').trim();
            } catch {
                // Ignore
            }
        }
        if (!activePresetName && helper && typeof helper.getLoadedPresetName === 'function') {
            try {
                activePresetName = String(helper.getLoadedPresetName() || '').trim();
            } catch {
                // Ignore
            }
        }
        if (!activePresetName) {
            activePresetName = String(
                context?.chatCompletionSettings?.preset_settings_openai ||
                globalThis.oai_settings?.preset_settings_openai ||
                ''
            ).trim();
        }

        // 来源 A: context.getPresetManager('openai')
        if (pm) {
            try {
                const list = typeof pm.getPresetList === 'function' ? pm.getPresetList() : null;
                const presetsObj = list?.presets || pm.presets;
                const namesObj = list?.preset_names || pm.preset_names;
                if (Array.isArray(presetsObj) && namesObj && typeof namesObj === 'object') {
                    for (const [name, idx] of Object.entries(namesObj)) {
                        if (presetsObj[idx] && typeof presetsObj[idx] === 'object') {
                            presetMap.set(name, structuredClone(presetsObj[idx]));
                        }
                    }
                } else if (presetsObj && typeof presetsObj === 'object' && !Array.isArray(presetsObj)) {
                    for (const [name, data] of Object.entries(presetsObj)) {
                        if (data && typeof data === 'object') {
                            presetMap.set(name, structuredClone(data));
                        }
                    }
                }
            } catch {
                // Fall through
            }
        }

        // 来源 B: globalThis.openai_settings & openai_setting_names (模拟宿主或全局暴露)
        if (presetMap.size === 0 && globalThis.openai_setting_names && globalThis.openai_settings) {
            const namesObj = globalThis.openai_setting_names;
            const arr = globalThis.openai_settings;
            for (const [name, idx] of Object.entries(namesObj)) {
                if (arr[idx] && typeof arr[idx] === 'object') {
                    presetMap.set(name, structuredClone(arr[idx]));
                }
            }
        }

        // 来源 C: context.presets (测试夹具简写)
        if (presetMap.size === 0 && context?.presets && typeof context.presets === 'object') {
            for (const [name, data] of Object.entries(context.presets)) {
                if (data && typeof data === 'object') {
                    presetMap.set(name, structuredClone(data));
                }
            }
        }

        // 来源 D: /api/presets/list + /api/presets/get
        if (presetMap.size === 0 && typeof fetchImpl === 'function') {
            try {
                const headers = PlatformAdapter.getHeaders(context);
                const listRes = await fetchImpl('/api/presets/list', {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({ source: 'openai' }),
                });
                if (listRes.ok) {
                    const listData = await listRes.json();
                    const names = Array.isArray(listData) ? listData : Object.keys(listData || {});
                    for (const name of names) {
                        const getRes = await fetchImpl('/api/presets/get', {
                            method: 'POST',
                            headers,
                            body: JSON.stringify({ preset: name, source: 'openai' }),
                        });
                        if (getRes.ok) {
                            const pData = await getRes.json();
                            if (pData && typeof pData === 'object') {
                                presetMap.set(name, pData);
                            }
                        }
                    }
                }
            } catch {
                // Fall through
            }
        }

        // 来源 E: TavernHelper.getPresetNames()
        if (presetMap.size === 0 && helper && typeof helper.getPresetNames === 'function') {
            try {
                const names = helper.getPresetNames();
                if (Array.isArray(names)) {
                    for (const name of names) {
                        try {
                            const p = helper.getPreset(name);
                            if (p && typeof p === 'object') {
                                presetMap.set(name, structuredClone(p));
                            }
                        } catch {
                            presetMap.set(name, {});
                        }
                    }
                }
            } catch {
                // Ignore
            }
        }

        const results = [];
        for (const [name, data] of presetMap.entries()) {
            const inspected = inspectPresetPayload(data, name);
            results.push({
                id: name,
                name,
                isCurrent: name === activePresetName,
                version: inspected.version,
                promptCount: inspected.promptCount,
                enabledPromptCount: inspected.enabledPromptCount,
                regexCount: inspected.regexCount,
                helperScriptCount: inspected.helperScriptCount,
                temperature: inspected.temperature,
                maxContext: inspected.maxContext,
                maxTokens: inspected.maxTokens,
                data,
            });
        }

        return results;
    }

    /**
     * 获取单个预设的完整 JSON 数据
     */
    static async getPresetFullData(context, presetName, { fetchImpl = globalThis.fetch } = {}) {
        const list = await PlatformAdapter.listPresets(context, { fetchImpl });
        const found = list.find(item => item.name === presetName);
        if (!found) {
            throw new Error(`未找到预设: ${presetName}`);
        }
        return structuredClone(found.data);
    }

    /**
     * 原地保存或新建预设，并同步宿主内存状态
     */
    static async savePresetInPlace(context, presetName, presetData, {
        fetchImpl = globalThis.fetch,
    } = {}) {
        const cleanName = String(presetName || '').trim();
        if (!cleanName) throw new Error('预设名称不能为空');

        const env = PlatformAdapter.detectEnvironment(context);
        const cloned = structuredClone(presetData);
        let persistedViaApi = false;
        let savedName = cleanName;
        let lastApiError = '';
        let hadHttpFailure = false;

        if (typeof fetchImpl === 'function') {
            try {
                const res = await fetchImpl('/api/presets/save', {
                    method: 'POST',
                    headers: PlatformAdapter.getHeaders(context),
                    body: JSON.stringify({
                        apiId: 'openai',
                        name: cleanName,
                        preset: cloned,
                    }),
                });
                if (res.ok) {
                    persistedViaApi = true;
                    try {
                        const resData = await res.json();
                        if (resData && typeof resData.name === 'string' && resData.name.trim()) {
                            savedName = resData.name.trim();
                        }
                    } catch {
                        // Non-JSON 200 OK
                    }
                } else {
                    hadHttpFailure = true;
                    lastApiError = await PlatformAdapter._readErrorDetail(res);
                }
            } catch (err) {
                lastApiError = err?.message || String(err);
            }
        }

        if (!persistedViaApi && (hadHttpFailure || env.host !== 'MockHost')) {
            throw new Error(`保存预设 [${cleanName}] 失败: ${lastApiError || '宿主写入接口未成功'}`);
        }

        // 同步更新宿主内存中的预设表
        if (globalThis.openai_setting_names && Array.isArray(globalThis.openai_settings)) {
            if (Object.hasOwn(globalThis.openai_setting_names, savedName)) {
                const idx = globalThis.openai_setting_names[savedName];
                globalThis.openai_settings[idx] = structuredClone(cloned);
            } else {
                const idx = globalThis.openai_settings.push(structuredClone(cloned)) - 1;
                globalThis.openai_setting_names[savedName] = idx;
            }
        }

        if (context?.presets && typeof context.presets === 'object') {
            context.presets[savedName] = structuredClone(cloned);
        }

        const pm = context?.getPresetManager?.('openai');
        PlatformAdapter._syncPresetManagerOption(pm, savedName, cloned);

        // 若更新的是当前正在使用的预设，同步采样与提示词到活跃 oai_settings
        const activeSettings = context?.chatCompletionSettings || globalThis.oai_settings;
        const selectedName = pm?.getSelectedPresetName?.() || activeSettings?.preset_settings_openai;
        if (activeSettings && selectedName === savedName) {
            Object.assign(activeSettings, structuredClone(cloned), {
                preset_settings_openai: savedName,
            });
        }

        return {
            ok: true,
            name: savedName,
            persistedViaApi,
            preset: cloned,
        };
    }

    /**
     * 切换当前生效的预设
     */
    static async activatePreset(context, presetName) {
        const helper = globalThis.TavernHelper;
        if (helper && typeof helper.loadPreset === 'function') {
            try {
                const ok = helper.loadPreset(presetName);
                if (ok) return true;
            } catch {
                // Fall back to PresetManager
            }
        }

        const pm = context?.getPresetManager?.('openai');
        if (pm && typeof pm.selectPreset === 'function') {
            const optionVal = typeof pm.findPreset === 'function' ? pm.findPreset(presetName) : presetName;
            await pm.selectPreset(optionVal !== undefined && optionVal !== null ? optionVal : presetName);
            return true;
        }

        const activeSettings = context?.chatCompletionSettings || globalThis.oai_settings;
        if (activeSettings) {
            activeSettings.preset_settings_openai = presetName;
            return true;
        }
        return false;
    }

    // =========================================================================
    // 3. 世界书 (Worldbooks / Lorebooks)
    // =========================================================================

    /**
     * 获取当前全局启用的世界书名称数组
     */
    static getGlobalWorldbooks(context) {
        const helper = globalThis.TavernHelper;
        if (helper && typeof helper.getGlobalWorldbookNames === 'function') {
            try {
                const names = helper.getGlobalWorldbookNames();
                if (Array.isArray(names)) return [...names];
            } catch {
                // Fallback
            }
        }
        const selected =
            context?.worldInfoSettings?.globalSelect ||
            context?.settings?.world_info?.globalSelect ||
            globalThis.selected_world_info ||
            [];
        return Array.isArray(selected) ? [...selected] : [];
    }

    /**
     * 列出宿主中的所有世界书及其词条数量与绑定关系
     */
    static async listWorldbooks(context, { fetchImpl = globalThis.fetch } = {}) {
        const env = PlatformAdapter.detectEnvironment(context);
        const headers = PlatformAdapter.getHeaders(context);
        let worldNames = null;

        // 1. 优先从 context.worldbooks (测试夹具) 或 TavernHelper 读取名称列表
        if (context?.worldbooks && typeof context.worldbooks === 'object') {
            worldNames = Object.keys(context.worldbooks);
        } else if (env.helper && typeof env.helper.getWorldbookNames === 'function') {
            try {
                const names = env.helper.getWorldbookNames();
                if (Array.isArray(names)) worldNames = names;
            } catch {
                // Fall through
            }
        }

        // 2. TauriTavern 使用 /api/settings/get 中的 world_names
        if (!Array.isArray(worldNames) && env.isTauri && typeof fetchImpl === 'function') {
            try {
                const settingsRes = await fetchImpl('/api/settings/get', {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({}),
                });
                if (settingsRes.ok) {
                    const settingsData = await settingsRes.json();
                    if (Array.isArray(settingsData?.world_names)) {
                        worldNames = settingsData.world_names;
                    }
                }
            } catch {
                // Fall through
            }
        }

        // 3. SillyTavern 使用 /api/worldinfo/list
        if (!Array.isArray(worldNames) && typeof fetchImpl === 'function') {
            try {
                const listRes = await fetchImpl('/api/worldinfo/list', {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({}),
                });
                if (listRes.ok) {
                    const listData = await listRes.json();
                    const items = Array.isArray(listData) ? listData : listData?.world_names;
                    if (Array.isArray(items)) {
                        worldNames = items.map(item => typeof item === 'string' ? item : item?.file_id).filter(Boolean);
                    }
                }
            } catch {
                // Fall through
            }
        }

        if (!Array.isArray(worldNames)) {
            worldNames = [];
        }

        const globalActive = new Set(PlatformAdapter.getGlobalWorldbooks(context));
        const characters = await PlatformAdapter.listCharacters(context);
        const charBindingsByWorld = new Map();
        for (const c of characters) {
            const bound = new Set([c.worldbookPrimary, ...(c.worldbookAdditional || [])].filter(Boolean));
            for (const wb of bound) {
                if (!charBindingsByWorld.has(wb)) charBindingsByWorld.set(wb, []);
                charBindingsByWorld.get(wb).push({ avatar: c.avatar, name: c.name, isPrimary: c.worldbookPrimary === wb });
            }
        }

        const results = [];
        for (const name of worldNames) {
            if (typeof name !== 'string' || !name.trim()) continue;
            let bookData = { entries: {} };
            try {
                bookData = await PlatformAdapter.getWorldbookFullData(context, name, { fetchImpl });
            } catch {
                // Keep empty entries fallback if reading single book fails
            }
            const entriesObj = (bookData?.entries && typeof bookData.entries === 'object') ? bookData.entries : {};
            const entryList = Object.values(entriesObj);

            results.push({
                id: name,
                name,
                entryCount: entryList.length,
                enabledEntryCount: entryList.filter(e => e && !e.disable).length,
                isGlobalActive: globalActive.has(name),
                boundCharacters: charBindingsByWorld.get(name) || [],
                data: bookData,
            });
        }

        return results;
    }

    /**
     * 读取指定世界书的完整数据 (`{ entries: { ... } }`)
     */
    static async getWorldbookFullData(context, worldName, { fetchImpl = globalThis.fetch } = {}) {
        const env = PlatformAdapter.detectEnvironment(context);
        if (context?.worldbooks && context.worldbooks[worldName]) {
            return structuredClone(context.worldbooks[worldName]);
        }

        if (typeof fetchImpl === 'function' && env.host !== 'MockHost') {
            try {
                const res = await fetchImpl('/api/worldinfo/get', {
                    method: 'POST',
                    headers: PlatformAdapter.getHeaders(context),
                    body: JSON.stringify({ name: worldName }),
                });
                if (res.ok) {
                    const data = await res.json();
                    return normalizeWorldbookPayload(data).bookData;
                }
            } catch {
                // Fall back to loadWorldInfo
            }
        }

        if (typeof context?.loadWorldInfo === 'function') {
            const loaded = await context.loadWorldInfo(worldName);
            if (loaded && typeof loaded.entries === 'object') {
                return structuredClone(loaded);
            }
        }

        if (typeof fetchImpl === 'function') {
            const res = await fetchImpl('/api/worldinfo/get', {
                method: 'POST',
                headers: PlatformAdapter.getHeaders(context),
                body: JSON.stringify({ name: worldName }),
            });
            if (!res.ok) {
                throw new Error(`读取世界书 [${worldName}] 失败: HTTP ${res.status}`);
            }
            const data = await res.json();
            return normalizeWorldbookPayload(data).bookData;
        }

        throw new Error(`无法读取世界书: ${worldName}`);
    }

    /**
     * 原地保存或新建世界书（保持所有全局与角色绑定关系不变）
     */
    static async saveWorldbookInPlace(context, worldName, rawBookData, {
        fetchImpl = globalThis.fetch,
    } = {}) {
        const cleanName = String(worldName || '').trim();
        if (!cleanName) throw new Error('世界书名称不能为空');

        const env = PlatformAdapter.detectEnvironment(context);
        const normalized = normalizeWorldbookPayload(rawBookData);
        const bookData = normalized.bookData;
        bookData.name = cleanName;
        let persisted = false;
        let lastApiError = '';
        let hadHttpFailure = false;

        if (typeof fetchImpl === 'function') {
            try {
                const res = await fetchImpl('/api/worldinfo/edit', {
                    method: 'POST',
                    headers: PlatformAdapter.getHeaders(context),
                    body: JSON.stringify({
                        name: cleanName,
                        data: bookData,
                    }),
                });
                if (res.ok) {
                    persisted = true;
                } else {
                    hadHttpFailure = true;
                    lastApiError = await PlatformAdapter._readErrorDetail(res);
                }
            } catch (err) {
                lastApiError = err?.message || String(err);
            }
        }

        if (context?.worldbooks && typeof context.worldbooks === 'object') {
            context.worldbooks[cleanName] = structuredClone(bookData);
            persisted = true;
        }

        if (typeof context?.updateWorldInfoList === 'function') {
            try {
                await context.updateWorldInfoList();
            } catch {
                // Ignore list refresh error before saveWorldInfo
            }
        }

        if (typeof context?.saveWorldInfo === 'function') {
            try {
                await context.saveWorldInfo(cleanName, structuredClone(bookData), true);
                persisted = true;
            } catch (err) {
                if (!persisted) {
                    lastApiError = err?.message || String(err);
                }
            }
        }

        if (!persisted && (hadHttpFailure || env.host !== 'MockHost')) {
            throw new Error(`保存世界书 [${cleanName}] 失败: ${lastApiError || '宿主写入接口未成功'}`);
        }

        context?.reloadWorldInfoEditor?.(cleanName, true);
        await context?.updateWorldInfoList?.();

        return {
            ok: true,
            name: cleanName,
            persisted,
            entryCount: normalized.entryCount,
            bookData,
        };
    }

    /**
     * 切换世界书的全局启用状态
     */
    static async toggleGlobalWorldbook(context, worldName, enabled) {
        const current = new Set(PlatformAdapter.getGlobalWorldbooks(context));
        if (enabled) current.add(worldName);
        else current.delete(worldName);
        const nextList = [...current];

        const helper = globalThis.TavernHelper;
        if (helper && typeof helper.rebindGlobalWorldbooks === 'function') {
            await helper.rebindGlobalWorldbooks(nextList);
            return nextList;
        }

        if (context?.worldInfoSettings) {
            context.worldInfoSettings.globalSelect = nextList;
        }
        if (Array.isArray(globalThis.selected_world_info)) {
            globalThis.selected_world_info.splice(0, globalThis.selected_world_info.length, ...nextList);
        }
        context?.saveSettingsDebounced?.();
        return nextList;
    }

    /**
     * 为角色卡重新绑定主世界书和附加世界书
     */
    static async rebindCharacterWorldbooks(context, avatarId, { primary = null, additional = [] } = {}, {
        fetchImpl = globalThis.fetch,
    } = {}) {
        const helper = globalThis.TavernHelper;
        if (helper && typeof helper.rebindCharWorldbooks === 'function') {
            try {
                await helper.rebindCharWorldbooks(avatarId, {
                    primary: primary || null,
                    additional: Array.isArray(additional) ? additional : [],
                });
            } catch {
                // Also apply to native character object below
            }
        }

        const { charObj } = await PlatformAdapter.getCharacterFullData(context, avatarId, { fetchImpl });
        charObj.data = charObj.data || {};
        charObj.data.extensions = charObj.data.extensions || {};
        charObj.data.extensions.world = primary || '';
        charObj.world = primary || '';

        await PlatformAdapter.saveCharacterInPlace(context, avatarId, charObj, { fetchImpl });
        return {
            primary: primary || null,
            additional: Array.isArray(additional) ? additional : [],
        };
    }

    // =========================================================================
    // 4. 资源删除 (角色卡 / 预设 / 世界书)
    // =========================================================================

    static async deleteCharacter(context, avatarId, { deleteChats = false, fetchImpl = globalThis.fetch } = {}) {
        const cleanId = String(avatarId || '').trim();
        if (!cleanId) throw new Error('角色卡标识不能为空');

        const helper = globalThis.TavernHelper;
        let deletedViaHelper = false;
        if (helper && typeof helper.deleteCharacter === 'function') {
            try {
                const ok = await helper.deleteCharacter(cleanId, { delete_chats: Boolean(deleteChats) });
                if (ok !== false) deletedViaHelper = true;
            } catch {
                // Fall back to native API
            }
        }

        let deletedViaApi = false;
        if (!deletedViaHelper && typeof fetchImpl === 'function') {
            try {
                const res = await fetchImpl('/api/characters/delete', {
                    method: 'POST',
                    headers: PlatformAdapter.getHeaders(context),
                    body: JSON.stringify({
                        avatar_url: cleanId,
                        delete_chats: Boolean(deleteChats),
                    }),
                });
                if (!res.ok) {
                    throw new Error(`删除角色卡失败: HTTP ${res.status}`);
                }
                deletedViaApi = true;
            } catch (err) {
                if (!Array.isArray(context?.characters)) throw err;
                // 若在无真实后端的模拟上下文中，继续清理内存数组
                if (String(err.message || '').includes('HTTP ')) throw err;
            }
        }

        if (Array.isArray(context?.characters)) {
            const idx = context.characters.findIndex(c => c && c.avatar === cleanId);
            if (idx !== -1) {
                context.characters.splice(idx, 1);
            }
        }

        if (deletedViaApi && typeof context?.getCharacters === 'function') {
            try {
                await context.getCharacters();
            } catch {
                // Ignore refresh failure
            }
        }

        return { ok: true, type: 'character', id: cleanId };
    }

    static async deletePreset(context, presetName, { fetchImpl = globalThis.fetch } = {}) {
        const cleanName = String(presetName || '').trim();
        if (!cleanName) throw new Error('预设名称不能为空');

        const helper = globalThis.TavernHelper;
        let deletedViaHelper = false;
        if (helper && typeof helper.deletePreset === 'function') {
            try {
                const ok = await helper.deletePreset(cleanName);
                if (ok !== false) deletedViaHelper = true;
            } catch {
                // Fall back to native API
            }
        }

        if (!deletedViaHelper && typeof fetchImpl === 'function') {
            try {
                const res = await fetchImpl('/api/presets/delete', {
                    method: 'POST',
                    headers: PlatformAdapter.getHeaders(context),
                    body: JSON.stringify({
                        name: cleanName,
                        apiId: 'openai',
                    }),
                });
                if (!res.ok) {
                    throw new Error(`删除预设失败: HTTP ${res.status}`);
                }
            } catch (err) {
                if (String(err.message || '').includes('HTTP ')) throw err;
            }
        }

        if (context?.presets && typeof context.presets === 'object') {
            delete context.presets[cleanName];
        }

        if (globalThis.openai_setting_names && Object.hasOwn(globalThis.openai_setting_names, cleanName)) {
            const idx = globalThis.openai_setting_names[cleanName];
            delete globalThis.openai_setting_names[cleanName];
            if (Array.isArray(globalThis.openai_settings)) {
                globalThis.openai_settings[idx] = undefined;
            }
        }

        const pm = context?.getPresetManager?.('openai');
        PlatformAdapter._removePresetManagerOption(pm, cleanName);

        return { ok: true, type: 'preset', id: cleanName };
    }

    static async deleteWorldbook(context, worldName, { fetchImpl = globalThis.fetch } = {}) {
        const cleanName = String(worldName || '').trim();
        if (!cleanName) throw new Error('世界书名称不能为空');

        const helper = globalThis.TavernHelper;
        let deletedViaHelper = false;
        if (helper && typeof helper.deleteWorldbook === 'function') {
            try {
                const ok = await helper.deleteWorldbook(cleanName);
                if (ok !== false) deletedViaHelper = true;
            } catch {
                // Fall back to native API
            }
        }

        if (!deletedViaHelper && typeof fetchImpl === 'function') {
            try {
                const res = await fetchImpl('/api/worldinfo/delete', {
                    method: 'POST',
                    headers: PlatformAdapter.getHeaders(context),
                    body: JSON.stringify({ name: cleanName }),
                });
                if (!res.ok) {
                    throw new Error(`删除世界书失败: HTTP ${res.status}`);
                }
            } catch (err) {
                if (String(err.message || '').includes('HTTP ')) throw err;
            }
        }

        if (context?.worldbooks && typeof context.worldbooks === 'object') {
            delete context.worldbooks[cleanName];
        }

        // 若该世界书当前在全局启用列表里，一并取消
        const globalActive = PlatformAdapter.getGlobalWorldbooks(context);
        if (globalActive.includes(cleanName)) {
            await PlatformAdapter.toggleGlobalWorldbook(context, cleanName, false);
        }

        await context?.updateWorldInfoList?.();

        return { ok: true, type: 'worldbook', id: cleanName };
    }

    static async deleteResource(context, type, id, options = {}) {
        if (type === 'character') {
            return PlatformAdapter.deleteCharacter(context, id, options);
        }
        if (type === 'preset') {
            return PlatformAdapter.deletePreset(context, id, options);
        }
        if (type === 'worldbook') {
            return PlatformAdapter.deleteWorldbook(context, id, options);
        }
        throw new Error(`不支持删除的资源类型: ${type}`);
    }
}
