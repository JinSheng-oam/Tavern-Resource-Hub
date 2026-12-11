/**
 * Tavern-Resource-Hub: Modern Independent Full-Page Workspace UI
 * “典藏工坊 (Curator's Atelier)” 独立全屏界面：集成角色卡、预设、世界书浏览、链接绑定与原地无损更新。
 */

import { PlatformAdapter } from './platform.js';
import { extractResourceUrl, normalizeResourceUrl, inspectResourceBytes, fetchAndInspectUrl } from './url-resolver.js';
import { UpdateEngine } from './update-engine.js';
import { normalizeCharacterPayload } from './card-codec.js';
import { ResourceDataEditor } from './data-editor.js';

const TYPE_LABELS = {
    character: '角色卡',
    preset: '预设',
    worldbook: '世界书',
};

const TYPE_ICONS = {
    character: 'fa-id-badge',
    preset: 'fa-sliders',
    worldbook: 'fa-book-atlas',
};

function createEl(tag, className = '', text = null) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== null && text !== undefined) el.textContent = String(text);
    return el;
}

function createIcon(faClass) {
    const i = document.createElement('i');
    i.className = `fa-solid ${faClass}`;
    i.setAttribute('aria-hidden', 'true');
    return i;
}

function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function formatTime(ts) {
    if (!ts) return '未更新';
    try {
        const d = new Date(ts);
        return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    } catch {
        return '未知时间';
    }
}

export class ResourceHubWorkspace {
    /**
     * @param {Object} options
     * @param {Function} options.getContext
     * @param {import('./binding-store.js').BindingStore} options.store
     * @param {Function} [options.fetchImpl]
     * @param {Function} [options.onNotify]
     * @param {Function} [options.onStateChange]
     */
    constructor({
        getContext,
        store,
        fetchImpl = null,
        onNotify = null,
        onStateChange = null,
    }) {
        this.getContext = getContext;
        this.store = store;
        this._customFetchImpl = fetchImpl;
        this.onNotify = onNotify;
        this.onStateChange = onStateChange;

        this.root = null;
        this.isOpen = false;
        this.activeTab = 'character'; // 'character' | 'preset' | 'worldbook' | 'bound'
        this.activeFilter = 'all'; // 'all' | 'bound' | 'updates' | 'helper' | 'active'
        this.searchQuery = '';

        this.catalog = {
            character: [],
            preset: [],
            worldbook: [],
        };

        this.selected = null; // { type: 'character'|'preset'|'worldbook', id: string }
        this.stagedUpdate = null; // { inspection, targetType, targetId, mode: 'inplace'|'create', preview, options }
        this.pendingDelete = null; // { type, id, deleteChats }
        this.mobileInspectorOpen = false;
        this.isBusy = false;
        this.isLoadingCatalog = false;
        this.activity = null;
        this.toast = null;
        this._toastTimer = null;
        this._activeAbortController = null;
        this.showSettingsPopover = false;
        this._keydownHandler = this._handleKeydown.bind(this);
        this.dataEditor = new ResourceDataEditor({
            getContext: this.getContext,
            store: this.store,
            fetchImpl: this._customFetchImpl,
            onNotify: (level, msg) => this.notify(level, msg),
            onSaved: () => this.refreshCatalog(),
        });
    }

    get fetchImpl() {
        return this._customFetchImpl || globalThis.fetch;
    }

    set fetchImpl(fn) {
        this._customFetchImpl = fn || null;
        if (this.dataEditor) {
            this.dataEditor.fetchImpl = this._customFetchImpl;
        }
    }

    notify(level, message) {
        const text = String(message || '');
        if (typeof this.onNotify === 'function') {
            this.onNotify(level, text);
        }
        if (this.isOpen && this.root?.isConnected) {
            this._showToast(level, text);
            return;
        }
        if (typeof this.onNotify === 'function') return;
        if (globalThis.toastr && typeof globalThis.toastr[level] === 'function') {
            globalThis.toastr[level](text);
        } else {
            console.log(`[ResourceHub] [${level}] ${text}`);
        }
    }

    _showToast(level, message) {
        clearTimeout(this._toastTimer);
        this.toast = {
            level: ['info', 'success', 'warning', 'error'].includes(level) ? level : 'info',
            message,
            id: Date.now(),
        };
        this._patchToastHost();
        const duration = (level === 'error' || level === 'warning') ? 5500 : 3400;
        this._toastTimer = setTimeout(() => {
            this.toast = null;
            this._patchToastHost();
        }, duration);
    }

    _patchToastHost() {
        const host = this.root?.querySelector('.trh-toast-host');
        if (!host) return;
        host.replaceChildren();
        if (!this.toast) return;

        const iconMap = {
            info: 'fa-circle-info',
            success: 'fa-circle-check',
            warning: 'fa-triangle-exclamation',
            error: 'fa-circle-exclamation',
        };
        const card = createEl('div', `trh-toast is-${this.toast.level}`);
        card.setAttribute('role', 'status');
        card.append(
            createIcon(iconMap[this.toast.level] || 'fa-circle-info'),
            createEl('span', 'trh-toast-msg', this.toast.message)
        );
        card.addEventListener('click', () => {
            clearTimeout(this._toastTimer);
            this.toast = null;
            this._patchToastHost();
        });
        host.append(card);
    }

    _setActivity(next) {
        this.activity = next ? { ...next } : null;
        this._patchActivityBar();
    }

    _patchActivityBar() {
        const bar = this.root?.querySelector('.trh-activity-bar');
        if (!bar) return;
        if (!this.activity) {
            bar.classList.remove('is-visible');
            bar.replaceChildren();
            return;
        }
        bar.classList.add('is-visible');
        bar.replaceChildren();

        const row = createEl('div', 'trh-activity-row');
        const left = createEl('div', 'trh-activity-left');
        const spinner = createIcon('fa-circle-notch');
        spinner.classList.add('fa-spin');
        const textWrap = createEl('div', 'trh-activity-texts');
        textWrap.append(createEl('span', 'trh-activity-title', this.activity.text || '处理中...'));
        if (this.activity.subtext) {
            textWrap.append(createEl('span', 'trh-activity-sub', this.activity.subtext));
        }
        left.append(spinner, textWrap);

        const right = createEl('div', 'trh-activity-right');
        const hasTotal = Number(this.activity.totalBytes) > 0;
        const loaded = Number(this.activity.loadedBytes) || 0;
        if (hasTotal) {
            const pct = Math.min(100, Math.round((loaded / this.activity.totalBytes) * 100));
            right.append(createEl('span', 'trh-activity-metric', `${formatBytes(loaded)} / ${formatBytes(this.activity.totalBytes)} (${pct}%)`));
        } else if (loaded > 0) {
            right.append(createEl('span', 'trh-activity-metric', formatBytes(loaded)));
        }

        if (this.activity.cancellable && this._activeAbortController) {
            const cancelBtn = createEl('button', 'trh-btn trh-btn-xs trh-btn-ghost', '取消');
            cancelBtn.type = 'button';
            cancelBtn.id = 'trh_cancel_activity_btn';
            cancelBtn.addEventListener('click', () => this.cancelActiveRequest());
            right.append(cancelBtn);
        }
        row.append(left, right);

        const track = createEl('div', 'trh-progress-track');
        const fill = createEl('div', `trh-progress-fill ${this.activity.indeterminate || !hasTotal ? 'is-indeterminate' : ''}`);
        if (hasTotal && !this.activity.indeterminate) {
            fill.style.width = `${Math.min(100, Math.max(4, Math.round((loaded / this.activity.totalBytes) * 100)))}%`;
        }
        track.append(fill);

        bar.append(row, track);
    }

    cancelActiveRequest() {
        if (this._activeAbortController) {
            this._activeAbortController.abort();
        }
    }

    _handleKeydown(e) {
        if (!this.isOpen) return;
        if (e.key === 'Escape') {
            if (this.dataEditor?.isOpen) {
                this.dataEditor.close();
                return;
            }
            if (this.showSettingsPopover) {
                this.showSettingsPopover = false;
                this.render();
                return;
            }
            if (this.mobileInspectorOpen && typeof window !== 'undefined' && window.innerWidth <= 780) {
                this.mobileInspectorOpen = false;
                this.stagedUpdate = null;
                this.render();
                return;
            }
            this.close();
        }
    }

    async open(initialTab = null) {
        if (initialTab && ['character', 'preset', 'worldbook', 'bound'].includes(initialTab)) {
            this.activeTab = initialTab;
        }
        if (!this.root) {
            this.root = createEl('div', 'trh-overlay');
            this.root.id = 'tavern_resource_hub_overlay';
            this.root.setAttribute('role', 'dialog');
            this.root.setAttribute('aria-modal', 'true');
            this.root.setAttribute('aria-label', '预设、角色卡与世界书管理器');
        }
        if (!this.root.isConnected) {
            document.body.append(this.root);
        }
        this.isOpen = true;
        document.addEventListener('keydown', this._keydownHandler);
        const isInitialEmpty = this.catalog.character.length === 0
            && this.catalog.preset.length === 0
            && this.catalog.worldbook.length === 0;
        if (isInitialEmpty) {
            this.isLoadingCatalog = true;
        }
        this.render();
        await this.refreshCatalog();
    }

    close() {
        this.cancelActiveRequest();
        clearTimeout(this._toastTimer);
        this.toast = null;
        this.activity = null;
        this.isOpen = false;
        this.showSettingsPopover = false;
        this.dataEditor?.close();
        document.removeEventListener('keydown', this._keydownHandler);
        if (this.root?.isConnected) {
            this.root.remove();
        }
        this.onStateChange?.();
    }

    destroy() {
        this.close();
        this.root = null;
    }

    async refreshCatalog() {
        const context = this.getContext?.();
        try {
            const [characters, presets, worldbooks] = await Promise.all([
                PlatformAdapter.listCharacters(context),
                PlatformAdapter.listPresets(context, { fetchImpl: this.fetchImpl }),
                PlatformAdapter.listWorldbooks(context, { fetchImpl: this.fetchImpl }),
            ]);
            this.catalog.character = characters;
            this.catalog.preset = presets;
            this.catalog.worldbook = worldbooks;

            // 若尚未选中任何项，默认选中当前分类的第一项
            if (!this.selected && !this.stagedUpdate) {
                const list = this.catalog[this.activeTab === 'bound' ? 'character' : this.activeTab] || [];
                if (list.length > 0) {
                    this.selected = { type: this.activeTab === 'bound' ? 'character' : this.activeTab, id: list[0].id };
                }
            }
        } catch (err) {
            this.notify('error', `读取资源列表失败: ${err.message}`);
        } finally {
            this.isLoadingCatalog = false;
        }
        this.render();
        this.onStateChange?.();
    }

    getSummaryCounts() {
        const boundList = this.store.listBoundResources();
        const updateCount = boundList.filter(b => b.hasUpdate).length;
        return {
            characterCount: this.catalog.character.length,
            presetCount: this.catalog.preset.length,
            worldbookCount: this.catalog.worldbook.length,
            boundCount: boundList.length,
            updateCount,
        };
    }

    /**
     * 处理顶部或详情面板输入的链接：拉取、自动识别类型、匹配目标并进入原地更新预览
     */
    async probeUrlForUpdate(rawUrl, preferredTarget = null) {
        const cleanUrl = String(rawUrl || '').trim();
        if (!cleanUrl) {
            this.notify('warning', '请先输入资源链接 (支持 .png / .json / GitHub)');
            return;
        }

        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        this._activeAbortController = controller;
        this.isBusy = true;
        this.activity = {
            text: '正在连接更新源...',
            subtext: preferredTarget?.id || '',
            loadedBytes: 0,
            totalBytes: 0,
            indeterminate: true,
            cancellable: Boolean(controller),
        };
        this.render();

        try {
            const inspection = await fetchAndInspectUrl(cleanUrl, {
                githubMirrorPrefix: this.store.state.githubMirrorPrefix,
                fetchImpl: this.fetchImpl,
                signal: controller?.signal || null,
                onProgress: (prog) => {
                    if (!prog) return;
                    if (prog.phase === 'connecting') {
                        this._setActivity({
                            text: `${prog.label || '连接中'}...`,
                            subtext: prog.attemptCount > 1 ? `尝试 ${prog.attemptIndex}/${prog.attemptCount}` : '',
                            loadedBytes: 0,
                            totalBytes: 0,
                            indeterminate: true,
                            cancellable: Boolean(controller),
                        });
                    } else if (prog.phase === 'downloading') {
                        this._setActivity({
                            text: `${prog.label || '下载中'}...`,
                            subtext: '',
                            loadedBytes: prog.loadedBytes,
                            totalBytes: prog.totalBytes,
                            indeterminate: !(prog.totalBytes > 0),
                            cancellable: Boolean(controller),
                        });
                    } else if (prog.phase === 'lfs') {
                        this._setActivity({
                            text: '检测到 Git LFS，正在拉取实际文件...',
                            subtext: '',
                            loadedBytes: 0,
                            totalBytes: 0,
                            indeterminate: true,
                            cancellable: Boolean(controller),
                        });
                    } else if (prog.phase === 'parsing') {
                        this._setActivity({
                            text: '正在解析与校验资源...',
                            subtext: '',
                            loadedBytes: prog.loadedBytes,
                            totalBytes: prog.totalBytes,
                            indeterminate: true,
                            cancellable: false,
                        });
                    }
                },
            });
            await this._stageInspection(inspection, preferredTarget);
            this.pendingDelete = null;
            this.notify('info', `已解析 ${TYPE_LABELS[inspection.type]}: ${inspection.name}`);
        } catch (err) {
            if (err?.isAbort || err?.message === '请求已取消') {
                this.notify('info', '已取消拉取');
            } else {
                this.notify('error', err.message);
            }
        } finally {
            if (this._activeAbortController === controller) {
                this._activeAbortController = null;
            }
            this.isBusy = false;
            this.activity = null;
            this.render();
        }
    }

    /**
     * 处理本地文件选择（作为无 CORS 链接或本地更新包的回退）
     */
    async probeLocalFile(file, preferredTarget = null) {
        if (!file) return;
        this.isBusy = true;
        this.activity = {
            text: `正在读取本地文件: ${file.name}`,
            subtext: '',
            loadedBytes: 0,
            totalBytes: file.size || 0,
            indeterminate: true,
            cancellable: false,
        };
        this.render();
        try {
            const ab = await file.arrayBuffer();
            const inspection = await inspectResourceBytes(new Uint8Array(ab), {
                fileName: file.name,
                sourceUrl: preferredTarget?.sourceUrl || '',
            });
            await this._stageInspection(inspection, preferredTarget);
            this.notify('info', `已读取本地${TYPE_LABELS[inspection.type]}文件: ${inspection.name}`);
        } catch (err) {
            this.notify('error', `解析文件失败: ${err.message}`);
        } finally {
            this.isBusy = false;
            this.activity = null;
            this.render();
        }
    }

    async _stageInspection(inspection, preferredTarget = null) {
        const type = inspection.type;
        const list = this.catalog[type] || [];

        // 1. 确定要原地更新的目标资源 ID
        let targetId = null;
        if (preferredTarget && preferredTarget.type === type && preferredTarget.id) {
            targetId = preferredTarget.id;
        } else if (inspection.sourceUrl) {
            const candidateUrls = [
                inspection.urlInfo?.resolvedUrl,
                inspection.sourceUrl,
            ].filter(Boolean);
            let boundMatch = this.store.findBindingByUrl(candidateUrls);
            if (!boundMatch) {
                for (const bound of this.store.listBoundResources(type)) {
                    try {
                        const resolvedBound = normalizeResourceUrl(bound.sourceUrl, {
                            githubMirrorPrefix: this.store.state.githubMirrorPrefix,
                        }).resolvedUrl;
                        if (candidateUrls.includes(resolvedBound)) {
                            boundMatch = { type: bound.type, id: bound.id, binding: bound };
                            break;
                        }
                    } catch {
                        // Ignore invalid stored URL
                    }
                }
            }
            if (boundMatch && boundMatch.type === type && list.some(item => item.id === boundMatch.id)) {
                targetId = boundMatch.id;
            }
        }

        // 2. 按名称或文件名匹配现有同名资源
        if (!targetId) {
            const byExactId = list.find(item => item.id === inspection.name || item.id === `${inspection.name}.png`);
            const byName = list.find(item => item.name.toLowerCase() === inspection.name.toLowerCase());
            targetId = (byExactId || byName)?.id || null;
        }

        const mode = targetId ? 'inplace' : 'create';
        const preserveOptions = this.store.getPreserveDefaults(type);
        let preview = null;

        if (targetId) {
            preview = await this._computePreviewForTarget(type, targetId, inspection);
            this.selected = { type, id: targetId };
        }

        if (this.activeTab !== 'bound' && this.activeTab !== type) {
            this.activeTab = type;
        }

        this.stagedUpdate = {
            inspection,
            targetType: type,
            targetId: targetId || (list[0]?.id || ''),
            mode,
            preview,
            options: preserveOptions,
        };
        this.mobileInspectorOpen = true;
    }

    async _computePreviewForTarget(type, targetId, inspection) {
        const context = this.getContext?.();
        const targetItem = (this.catalog[type] || []).find(item => item.id === targetId);
        try {
            let localData = null;
            if (type === 'character') {
                const full = await PlatformAdapter.getCharacterFullData(context, targetId, { fetchImpl: this.fetchImpl });
                localData = full.charObj;
            } else if (type === 'preset') {
                localData = await PlatformAdapter.getPresetFullData(context, targetId, { fetchImpl: this.fetchImpl });
            } else if (type === 'worldbook') {
                localData = await PlatformAdapter.getWorldbookFullData(context, targetId, { fetchImpl: this.fetchImpl });
            }
            if (localData) {
                return await UpdateEngine.buildUpdatePreview({
                    type,
                    localData,
                    remoteInspection: inspection,
                    localName: targetItem?.name || targetId,
                });
            }
        } catch {
            // Return null if target does not exist yet
        }
        return null;
    }

    /**
     * 批量检查所有已绑定 URL 的资源是否有远端更新
     */
    async checkAllBoundUpdates() {
        const boundList = this.store.listBoundResources();
        if (boundList.length === 0) {
            this.notify('info', '当前还没有绑定更新链接的资源，请先在右侧为角色卡、预设或世界书绑定链接');
            return;
        }

        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        this._activeAbortController = controller;
        this.isBusy = true;
        this.activity = {
            text: `准备检查 ${boundList.length} 个已绑资源...`,
            subtext: '',
            loadedBytes: 0,
            totalBytes: 0,
            indeterminate: true,
            cancellable: Boolean(controller),
        };
        this.render();

        let checked = 0;
        let foundUpdates = 0;
        let cancelled = false;
        const failures = [];

        for (let idx = 0; idx < boundList.length; idx++) {
            if (controller?.signal?.aborted) {
                cancelled = true;
                break;
            }
            const item = boundList[idx];
            const itemName = item.name || item.id;
            this._setActivity({
                text: `检查更新 (${idx + 1}/${boundList.length}) · ${itemName}`,
                subtext: '',
                loadedBytes: 0,
                totalBytes: 0,
                indeterminate: true,
                cancellable: Boolean(controller),
            });

            try {
                const inspection = await fetchAndInspectUrl(item.sourceUrl, {
                    githubMirrorPrefix: this.store.state.githubMirrorPrefix,
                    fetchImpl: this.fetchImpl,
                    signal: controller?.signal || null,
                    onProgress: (prog) => {
                        if (prog?.phase === 'downloading') {
                            this._setActivity({
                                text: `检查 (${idx + 1}/${boundList.length}) · ${itemName}`,
                                subtext: prog.label || '',
                                loadedBytes: prog.loadedBytes,
                                totalBytes: prog.totalBytes,
                                indeterminate: !(prog.totalBytes > 0),
                                cancellable: Boolean(controller),
                            });
                        }
                    },
                });
                checked++;

                let hasUpdate = false;
                if (item.lastHash && item.lastHash === inspection.hash) {
                    // 远端文件指纹与上次更新完全一致，直接判定无更新
                    hasUpdate = false;
                } else {
                    const preview = await this._computePreviewForTarget(item.type, item.id, inspection);
                    hasUpdate = preview ? !preview.isIdentical : (item.lastHash !== inspection.hash);
                }

                if (hasUpdate) foundUpdates++;

                this.store.setBinding(item.type, item.id, {
                    ...(!hasUpdate && !item.lastHash ? { lastHash: inspection.hash } : {}),
                    remoteHash: inspection.hash,
                    remoteVersion: inspection.version || '',
                    lastCheckedAt: Date.now(),
                    hasUpdate,
                });
            } catch (err) {
                if (err?.isAbort || err?.message === '请求已取消' || controller?.signal?.aborted) {
                    cancelled = true;
                    break;
                }
                console.warn('[ResourceHub] Check update failed:', item.sourceUrl, err);
                failures.push({
                    item,
                    message: err?.message || '未知错误',
                });
            }
        }

        if (this._activeAbortController === controller) {
            this._activeAbortController = null;
        }
        this.isBusy = false;
        this.activity = null;
        this.render();
        this.onStateChange?.();

        const firstFailure = failures[0]
            ? `${failures[0].item?.name || failures[0].item?.id || '资源'}: ${failures[0].message}`
            : '';

        if (cancelled) {
            this.notify('info', `已取消检查（已完成 ${checked}/${boundList.length}）`);
        } else if (foundUpdates > 0 && failures.length > 0) {
            this.notify('warning', `发现 ${foundUpdates} 个可更新；另有 ${failures.length} 个失败（${firstFailure}）`);
        } else if (foundUpdates > 0) {
            this.notify('success', `检查完成：发现 ${foundUpdates} 个资源有新版本可更新`);
        } else if (failures.length > 0) {
            this.notify('warning', `检查完成：${checked} 个已是最新，${failures.length} 个失败（${firstFailure}）`);
        } else {
            this.notify('info', `已检查 ${checked} 个绑定资源，全部为最新版本`);
        }
    }

    /**
     * 执行已暂存的原地更新或新资源导入
     */
    async executeStagedUpdate() {
        if (!this.stagedUpdate) return;
        const { inspection, targetType, targetId, mode, options } = this.stagedUpdate;
        const context = this.getContext?.();

        this.isBusy = true;
        this.activity = {
            text: `正在写入${TYPE_LABELS[targetType] || '资源'}...`,
            subtext: inspection.name || '',
            loadedBytes: 0,
            totalBytes: 0,
            indeterminate: true,
            cancellable: false,
        };
        this.render();

        try {
            if (targetType === 'character') {
                if (mode === 'inplace' && targetId) {
                    const res = await UpdateEngine.updateCharacterInPlace({
                        context,
                        store: this.store,
                        avatarId: targetId,
                        remoteInspection: inspection,
                        options,
                        fetchImpl: this.fetchImpl,
                    });
                    this.selected = { type: 'character', id: res.id };
                    const wbMsg = res.syncedWorldbookName
                        ? (res.renamedWorldbookFrom
                            ? `（已同步并更名世界书: ${res.syncedWorldbookName}）`
                            : `（已同步世界书: ${res.syncedWorldbookName}）`)
                        : '';
                    this.notify('success', `角色卡 [${res.name}] 已更新${wbMsg}`);
                } else {
                    const imported = await PlatformAdapter.importNewCharacterToHost(context, inspection, {
                        fetchImpl: this.fetchImpl,
                    });
                    if (inspection.sourceUrl) {
                        this.store.setBinding('character', imported.avatarId, {
                            sourceUrl: inspection.sourceUrl,
                            lastHash: inspection.hash,
                            remoteHash: inspection.hash,
                            lastVersion: inspection.version || '',
                            remoteVersion: inspection.version || '',
                            lastUpdatedAt: Date.now(),
                            hasUpdate: false,
                        });
                    }
                    this.selected = { type: 'character', id: imported.avatarId };
                    this.notify('success', `已导入角色卡: ${imported.name}`);
                }
            } else if (targetType === 'preset') {
                const finalName = mode === 'inplace' && targetId ? targetId : (inspection.name || '导入预设');
                const res = await UpdateEngine.updatePresetInPlace({
                    context,
                    store: this.store,
                    presetName: finalName,
                    remoteInspection: inspection,
                    options,
                    fetchImpl: this.fetchImpl,
                });
                this.selected = { type: 'preset', id: res.id };
                const renameNote = res.previousName ? `（已更名为 ${res.name}）` : '';
                this.notify(
                    'success',
                    mode === 'inplace'
                        ? `预设 [${res.name}] 已更新${renameNote}`
                        : `已导入预设: ${res.name}`
                );
            } else if (targetType === 'worldbook') {
                const finalName = mode === 'inplace' && targetId ? targetId : (inspection.name || '导入世界书');
                const res = await UpdateEngine.updateWorldbookInPlace({
                    context,
                    store: this.store,
                    worldName: finalName,
                    remoteInspection: inspection,
                    options,
                    fetchImpl: this.fetchImpl,
                });
                this.selected = { type: 'worldbook', id: res.id };
                const renameNote = res.previousName ? `（已更名为 ${res.name}）` : '';
                this.notify('success', `世界书 [${res.name}] 已更新（${res.entryCount} 条）${renameNote}`);
            }

            this.stagedUpdate = null;
            await this.refreshCatalog();
        } catch (err) {
            this.notify('error', `更新失败: ${err.message}`);
        } finally {
            this.isBusy = false;
            this.activity = null;
            this.render();
        }
    }

    // =========================================================================
    // DOM 渲染层
    // =========================================================================

    render({ preserveScroll = true } = {}) {
        if (!this.root) return;

        const prevStageTop = preserveScroll ? (this.root.querySelector('.trh-stage-content')?.scrollTop || 0) : 0;
        const prevInspectorTop = preserveScroll ? (this.root.querySelector('.trh-inspector')?.scrollTop || 0) : 0;
        const prevNavLeft = preserveScroll ? (this.root.querySelector('.trh-nav-rail')?.scrollLeft || 0) : 0;

        this.root.dataset.theme = this.store.getTheme();
        this.root.replaceChildren();

        const shell = createEl('div', 'trh-shell');
        const activityBar = createEl('div', 'trh-activity-bar');
        const toastHost = createEl('div', 'trh-toast-host');
        shell.append(
            this._renderTopBar(),
            activityBar,
            this._renderMainBody(),
            toastHost
        );
        this.root.append(shell);
        this._patchActivityBar();
        this._patchToastHost();

        if (preserveScroll) {
            const stageEl = this.root.querySelector('.trh-stage-content');
            const inspectorEl = this.root.querySelector('.trh-inspector');
            const navEl = this.root.querySelector('.trh-nav-rail');
            if (stageEl && prevStageTop > 0) stageEl.scrollTop = prevStageTop;
            if (inspectorEl && prevInspectorTop > 0) inspectorEl.scrollTop = prevInspectorTop;
            if (navEl && prevNavLeft > 0) navEl.scrollLeft = prevNavLeft;
        }
    }

    _renderTopBar() {
        const context = this.getContext?.();
        const env = PlatformAdapter.detectEnvironment(context);
        const topbar = createEl('header', 'trh-topbar');

        // 1. 左侧品牌与环境状态
        const brandGroup = createEl('div', 'trh-brand-group');
        const logo = createEl('div', 'trh-brand-mark');
        logo.append(createIcon('fa-cubes'));
        const titleWrap = createEl('div', 'trh-brand-titles');
        const title = createEl('h1', 'trh-brand-title', '资源管理器');
        const metaRow = createEl('div', 'trh-env-pills');

        const hostPill = createEl('span', 'trh-env-pill', env.host);
        metaRow.append(hostPill);

        const helperPill = createEl(
            'span',
            `trh-env-pill ${env.hasTavernHelper ? 'is-connected' : 'is-muted'}`
        );
        helperPill.append(
            createEl(
                'span',
                'trh-hide-xs',
                env.hasTavernHelper
                    ? `酒馆助手已联动${env.tavernHelperVersion && env.tavernHelperVersion !== 'detected' ? ` v${env.tavernHelperVersion}` : ''}`
                    : '标准原生模式'
            ),
            createEl(
                'span',
                'trh-show-xs-inline',
                env.hasTavernHelper ? '助手已联动' : '原生模式'
            )
        );
        metaRow.append(helperPill);

        titleWrap.append(title, metaRow);
        brandGroup.append(logo, titleWrap);

        // 2. 中央全局链接输入与解析栏
        const urlBar = createEl('form', 'trh-url-bar');
        const urlIcon = createIcon('fa-link');
        urlIcon.classList.add('trh-url-bar-icon');
        const urlInput = createEl('input', 'trh-url-input');
        urlInput.type = 'text';
        urlInput.inputMode = 'url';
        urlInput.id = 'trh_global_url_input';
        urlInput.placeholder = '粘贴链接（支持 GitHub / 含说明文本）...';
        if (this.stagedUpdate?.inspection?.sourceUrl) {
            urlInput.value = this.stagedUpdate.inspection.sourceUrl;
        }

        const probeBtn = createEl('button', 'trh-btn trh-btn-accent');
        probeBtn.type = 'submit';
        probeBtn.id = 'trh_global_probe_btn';
        probeBtn.disabled = this.isBusy;
        if (this.isBusy) {
            const spin = createIcon('fa-circle-notch');
            spin.classList.add('fa-spin');
            probeBtn.append(spin, createEl('span', '', '处理中'));
        } else {
            probeBtn.textContent = '解析';
        }

        const fileInput = createEl('input');
        fileInput.type = 'file';
        fileInput.accept = '.png,.json,image/png,application/json';
        fileInput.style.display = 'none';
        fileInput.addEventListener('change', (e) => {
            const file = e.target.files?.[0];
            if (file) this.probeLocalFile(file, this.selected);
        });

        const fileBtn = createEl('button', 'trh-btn trh-btn-ghost');
        fileBtn.type = 'button';
        fileBtn.title = '选择本地 PNG 或 JSON 文件进行原地无损更新';
        fileBtn.append(createIcon('fa-folder-open'), createEl('span', 'trh-hide-xs', '本地文件'));
        fileBtn.addEventListener('click', () => fileInput.click());

        urlBar.append(urlIcon, urlInput, probeBtn, fileBtn, fileInput);
        urlBar.addEventListener('submit', (e) => {
            e.preventDefault();
            this.probeUrlForUpdate(urlInput.value);
        });

        // 3. 右侧全局操作按钮组
        const actions = createEl('div', 'trh-topbar-actions');
        const counts = this.getSummaryCounts();

        const checkAllBtn = createEl('button', 'trh-btn trh-btn-subtle');
        checkAllBtn.type = 'button';
        checkAllBtn.id = 'trh_check_all_btn';
        checkAllBtn.disabled = this.isBusy;
        const checkIcon = createIcon('fa-arrows-rotate');
        if (this.isBusy) checkIcon.classList.add('fa-spin');
        checkAllBtn.append(
            checkIcon,
            createEl('span', 'trh-hide-xs', counts.updateCount > 0 ? `检查更新 (${counts.updateCount})` : '检查更新'),
            createEl('span', 'trh-show-xs-inline', counts.updateCount > 0 ? `更新(${counts.updateCount})` : '检查')
        );
        checkAllBtn.addEventListener('click', () => this.checkAllBoundUpdates());

        const isDark = this.store.getTheme() === 'dark';
        const themeBtn = createEl('button', 'trh-btn trh-btn-icon');
        themeBtn.type = 'button';
        themeBtn.id = 'trh_theme_toggle_btn';
        themeBtn.title = isDark ? '切换为浅色模式' : '切换为深色模式';
        themeBtn.setAttribute('aria-label', isDark ? '切换为浅色模式' : '切换为深色模式');
        themeBtn.append(createIcon(isDark ? 'fa-sun' : 'fa-moon'));
        themeBtn.addEventListener('click', () => {
            this.store.setTheme(isDark ? 'light' : 'dark');
            this.render();
        });

        const settingsBtn = createEl('button', `trh-btn trh-btn-icon ${this.showSettingsPopover ? 'is-active' : ''}`);
        settingsBtn.type = 'button';
        settingsBtn.title = 'GitHub 加速前缀与默认保护项设置';
        settingsBtn.setAttribute('aria-label', '镜像与偏好设置');
        settingsBtn.append(createIcon('fa-gear'));
        settingsBtn.addEventListener('click', () => {
            this.showSettingsPopover = !this.showSettingsPopover;
            this.render();
        });

        const closeBtn = createEl('button', 'trh-btn trh-btn-ghost trh-close-btn');
        closeBtn.type = 'button';
        closeBtn.id = 'trh_close_workspace_btn';
        closeBtn.append(
            createIcon('fa-xmark'),
            createEl('span', 'trh-hide-xs', '返回酒馆'),
            createEl('span', 'trh-show-xs-inline', '返回')
        );
        closeBtn.addEventListener('click', () => this.close());

        actions.append(checkAllBtn, themeBtn, settingsBtn, closeBtn);
        topbar.append(brandGroup, urlBar, actions);

        if (this.showSettingsPopover) {
            topbar.append(this._renderSettingsPopover());
        }

        return topbar;
    }

    _renderSettingsPopover() {
        const pop = createEl('div', 'trh-settings-popover');
        const title = createEl('div', 'trh-popover-title', '链接拉取与默认保护设置');

        const mirrorField = createEl('div', 'trh-field-group');
        const mirrorLabel = createEl('label', 'trh-field-label', 'GitHub Raw 加速镜像前缀（可选，留空为官方直连）');
        const mirrorInput = createEl('input', 'trh-input');
        mirrorInput.type = 'url';
        mirrorInput.id = 'trh_mirror_prefix_input';
        mirrorInput.placeholder = '例如 https://ghfast.top';
        mirrorInput.value = this.store.state.githubMirrorPrefix || '';

        const saveMirrorBtn = createEl('button', 'trh-btn trh-btn-accent trh-btn-sm', '保存设置');
        saveMirrorBtn.type = 'button';
        saveMirrorBtn.addEventListener('click', () => {
            this.store.setGithubMirrorPrefix(mirrorInput.value);
            this.showSettingsPopover = false;
            this.notify('success', '链接加速前缀已保存');
            this.render();
        });

        const mirrorRow = createEl('div', 'trh-input-row');
        mirrorRow.append(mirrorInput, saveMirrorBtn);
        mirrorField.append(mirrorLabel, mirrorRow);

        pop.append(title, mirrorField);
        return pop;
    }

    _renderMainBody() {
        const isSheetOpen = Boolean(this.mobileInspectorOpen || this.stagedUpdate);
        const main = createEl('div', `trh-workspace-body ${isSheetOpen ? 'has-mobile-sheet' : ''}`);
        main.append(
            this._renderNavRail(),
            this._renderCenterStage()
        );

        if (isSheetOpen) {
            const backdrop = createEl('div', 'trh-mobile-backdrop');
            backdrop.addEventListener('click', () => {
                this.mobileInspectorOpen = false;
                this.stagedUpdate = null;
                this.render();
            });
            main.append(backdrop);
        }

        main.append(this._renderInspectorDrawer(isSheetOpen));
        return main;
    }

    _renderNavRail() {
        const nav = createEl('aside', 'trh-nav-rail');
        const counts = this.getSummaryCounts();

        const navItems = [
            { id: 'character', label: '角色卡', icon: 'fa-id-badge', count: counts.characterCount },
            { id: 'preset', label: '预设', icon: 'fa-sliders', count: counts.presetCount },
            { id: 'worldbook', label: '世界书', icon: 'fa-book-atlas', count: counts.worldbookCount },
            { id: 'bound', label: '更新源', icon: 'fa-cloud-arrow-down', count: counts.boundCount, badge: counts.updateCount },
        ];

        const sectionLabel = createEl('div', 'trh-nav-section-title', '资源分类');
        nav.append(sectionLabel);

        for (const item of navItems) {
            const btn = createEl('button', `trh-nav-item ${this.activeTab === item.id ? 'is-active' : ''}`);
            btn.type = 'button';
            btn.dataset.tab = item.id;

            const left = createEl('span', 'trh-nav-item-left');
            left.append(createIcon(item.icon), createEl('span', '', item.label));

            const right = createEl('span', 'trh-nav-item-right');
            if (item.badge && item.badge > 0) {
                right.append(createEl('span', 'trh-badge trh-badge-amber', `${item.badge} 新版`));
            }
            right.append(createEl('span', 'trh-nav-count', String(item.count)));

            btn.append(left, right);
            btn.addEventListener('click', () => {
                this.activeTab = item.id;
                this.mobileInspectorOpen = false;
                if (item.id !== 'bound') {
                    const first = this.catalog[item.id]?.[0];
                    if (first && (!this.selected || this.selected.type !== item.id)) {
                        this.selected = { type: item.id, id: first.id };
                    }
                }
                this.render();
            });
            nav.append(btn);
        }

        // 底部当前使用概览卡
        const activeSummary = createEl('div', 'trh-nav-active-card');
        const activeChar = this.catalog.character.find(c => c.isCurrent);
        const activePreset = this.catalog.preset.find(p => p.isCurrent);
        const globalWbs = this.catalog.worldbook.filter(w => w.isGlobalActive);

        activeSummary.append(
            createEl('div', 'trh-nav-section-title', '当前酒馆生效中'),
            this._createActiveMiniRow('角色', activeChar?.name || '未选择'),
            this._createActiveMiniRow('预设', activePreset?.name || '默认'),
            this._createActiveMiniRow('全局书', globalWbs.length ? `${globalWbs.length} 本启用` : '无')
        );
        nav.append(activeSummary);

        return nav;
    }

    _createActiveMiniRow(label, value) {
        const row = createEl('div', 'trh-active-mini-row');
        row.append(
            createEl('span', 'trh-active-mini-label', label),
            createEl('span', 'trh-active-mini-val', value)
        );
        return row;
    }

    _getFilteredItems() {
        const q = this.searchQuery.trim().toLowerCase();

        let rawItems = [];
        if (this.activeTab === 'bound') {
            for (const type of ['character', 'preset', 'worldbook']) {
                for (const item of this.catalog[type]) {
                    const binding = this.store.getBinding(type, item.id);
                    if (binding?.sourceUrl) {
                        rawItems.push({ ...item, resourceType: type, binding });
                    }
                }
            }
        } else {
            const type = this.activeTab;
            rawItems = (this.catalog[type] || []).map(item => ({
                ...item,
                resourceType: type,
                binding: this.store.getBinding(type, item.id),
            }));
        }

        return rawItems.filter(item => {
            if (q) {
                const hay = `${item.name} ${item.id} ${item.creator || ''} ${item.version || ''} ${(item.tags || []).join(' ')}`.toLowerCase();
                if (!hay.includes(q)) return false;
            }
            if (this.activeFilter === 'bound' && !item.binding?.sourceUrl) return false;
            if (this.activeFilter === 'updates' && !item.binding?.hasUpdate) return false;
            if (this.activeFilter === 'helper' && !(item.helperScriptCount > 0 || item.regexCount > 0)) return false;
            if (this.activeFilter === 'active' && !(item.isCurrent || item.isGlobalActive)) return false;
            return true;
        });
    }

    _renderCenterStage() {
        const stage = createEl('main', 'trh-center-stage');

        // 顶部筛选与搜索工具条
        const toolbar = createEl('div', 'trh-stage-toolbar');

        const searchWrap = createEl('div', 'trh-search-box');
        searchWrap.append(createIcon('fa-magnifying-glass'));
        const searchInput = createEl('input', 'trh-search-input');
        searchInput.type = 'search';
        searchInput.placeholder = '按名称、作者、标签或文件名筛选...';
        searchInput.value = this.searchQuery;
        const clearSearchBtn = createEl('button', `trh-search-clear ${this.searchQuery ? '' : 'is-hidden'}`);
        clearSearchBtn.type = 'button';
        clearSearchBtn.id = 'trh_search_clear_btn';
        clearSearchBtn.setAttribute('aria-label', '清空筛选');
        clearSearchBtn.append(createIcon('fa-xmark'));
        clearSearchBtn.addEventListener('click', () => {
            this.searchQuery = '';
            searchInput.value = '';
            clearSearchBtn.classList.add('is-hidden');
            this._rerenderGridOnly(gridContainer);
            searchInput.focus();
        });
        searchInput.addEventListener('input', (e) => {
            this.searchQuery = e.target.value;
            clearSearchBtn.classList.toggle('is-hidden', !this.searchQuery);
            this._rerenderGridOnly(gridContainer);
        });
        searchWrap.append(searchInput, clearSearchBtn);

        const filterPills = createEl('div', 'trh-filter-pills');
        const filters = [
            { id: 'all', label: '全部' },
            { id: 'bound', label: '已绑源' },
            { id: 'updates', label: '有更新' },
            { id: 'helper', label: '含脚本' },
            { id: 'active', label: '使用中' },
        ];
        for (const f of filters) {
            const pill = createEl('button', `trh-filter-pill ${this.activeFilter === f.id ? 'is-active' : ''}`, f.label);
            pill.type = 'button';
            pill.addEventListener('click', () => {
                this.activeFilter = f.id;
                this.render();
            });
            filterPills.append(pill);
        }

        toolbar.append(searchWrap, filterPills);

        const gridContainer = createEl('div', 'trh-stage-content');
        this._rerenderGridOnly(gridContainer);

        stage.append(toolbar, gridContainer);
        return stage;
    }

    _rerenderGridOnly(container) {
        container.replaceChildren();
        const items = this._getFilteredItems();

        if (this.isLoadingCatalog && items.length === 0) {
            const isCardGrid = this.activeTab === 'character';
            const skeletonList = createEl('div', isCardGrid ? 'trh-character-grid' : 'trh-resource-list');
            const count = isCardGrid ? 6 : 5;
            for (let i = 0; i < count; i++) {
                skeletonList.append(createEl('div', isCardGrid ? 'trh-skeleton-card' : 'trh-skeleton-row'));
            }
            container.append(skeletonList);
            return;
        }

        if (items.length === 0) {
            const empty = createEl('div', 'trh-empty-state');
            empty.append(
                createIcon('fa-box-open'),
                createEl('h3', '', '没有匹配的酒馆资源'),
                createEl('p', '', this.activeTab === 'bound'
                    ? '选中任意角色卡、预设或世界书，在右侧绑定更新源链接后即可在此集中管理更新。'
                    : '你可以在顶部直接输入链接导入，或调整当前筛选条件。')
            );
            container.append(empty);
            return;
        }

        const isCardGrid = this.activeTab === 'character';
        const listEl = createEl('div', isCardGrid ? 'trh-character-grid' : 'trh-resource-list');

        for (const item of items) {
            if (item.resourceType === 'character' && isCardGrid) {
                listEl.append(this._renderCharacterCard(item));
            } else {
                listEl.append(this._renderResourceRow(item));
            }
        }
        container.append(listEl);
    }

    _renderCharacterCard(item) {
        const isSelected = this.selected?.type === 'character' && this.selected?.id === item.id;
        const card = createEl('article', `trh-char-card ${isSelected ? 'is-selected' : ''}`);
        card.dataset.id = item.id;

        // 立绘封面区
        const portrait = createEl('div', 'trh-char-portrait is-loading');
        const img = createEl('img', 'trh-char-img');
        img.src = item.avatarUrl;
        img.alt = item.name;
        img.loading = 'lazy';
        img.addEventListener('load', () => {
            portrait.classList.remove('is-loading');
        });
        img.addEventListener('error', () => {
            img.style.display = 'none';
            portrait.classList.remove('is-loading');
            portrait.classList.add('is-fallback');
        });
        portrait.append(img);

        // 顶部状态角标
        const topBadges = createEl('div', 'trh-char-top-badges');
        if (item.isCurrent) {
            topBadges.append(createEl('span', 'trh-badge trh-badge-mint', '当前对话'));
        }
        if (item.binding?.hasUpdate) {
            topBadges.append(createEl('span', 'trh-badge trh-badge-amber', '有新版'));
        } else if (item.binding?.sourceUrl) {
            topBadges.append(createEl('span', 'trh-badge trh-badge-slate', '已绑源'));
        }
        portrait.append(topBadges);

        // 信息主体
        const body = createEl('div', 'trh-char-body');
        const titleRow = createEl('div', 'trh-char-title-row');
        const nameEl = createEl('h3', 'trh-char-name', item.name);
        titleRow.append(nameEl);
        if (item.version) {
            titleRow.append(createEl('span', 'trh-mono-tag', `v${item.version.replace(/^v/i, '')}`));
        }

        const metaRow = createEl('div', 'trh-char-meta');
        if (item.worldbookPrimary) {
            const wbTag = createEl('span', 'trh-meta-chip');
            wbTag.append(createIcon('fa-book-atlas'), createEl('span', '', item.worldbookPrimary));
            metaRow.append(wbTag);
        }
        if (item.helperScriptCount > 0) {
            const thTag = createEl('span', 'trh-meta-chip is-accent');
            thTag.append(createIcon('fa-code'), createEl('span', '', `助手脚本 ${item.helperScriptCount}`));
            metaRow.append(thTag);
        }
        if (item.regexCount > 0) {
            const rxTag = createEl('span', 'trh-meta-chip');
            rxTag.append(createEl('span', '', `正则 ${item.regexCount}`));
            metaRow.append(rxTag);
        }

        const footer = createEl('div', 'trh-char-footer');
        const greetingInfo = createEl('span', 'trh-text-muted', `开场白 ${item.greetingCount}`);
        footer.append(greetingInfo);

        if (item.binding?.sourceUrl) {
            const quickUpdateBtn = createEl('button', 'trh-btn trh-btn-xs trh-btn-accent', '拉取更新');
            quickUpdateBtn.type = 'button';
            quickUpdateBtn.disabled = this.isBusy;
            quickUpdateBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.selected = { type: 'character', id: item.id };
                this.probeUrlForUpdate(item.binding.sourceUrl, { type: 'character', id: item.id });
            });
            footer.append(quickUpdateBtn);
        }

        body.append(titleRow, metaRow, footer);
        card.append(portrait, body);

        card.addEventListener('click', () => {
            this.selected = { type: 'character', id: item.id };
            this.mobileInspectorOpen = true;
            this.render();
        });

        return card;
    }

    _renderResourceRow(item) {
        const type = item.resourceType;
        const isSelected = this.selected?.type === type && this.selected?.id === item.id;
        const row = createEl('article', `trh-resource-row ${isSelected ? 'is-selected' : ''}`);
        row.dataset.type = type;
        row.dataset.id = item.id;

        const iconBox = createEl('div', `trh-row-icon is-${type}`);
        iconBox.append(createIcon(TYPE_ICONS[type] || 'fa-cube'));

        const info = createEl('div', 'trh-row-main');
        const head = createEl('div', 'trh-row-head');
        head.append(createEl('h3', 'trh-row-title', item.name));

        if (this.activeTab === 'bound') {
            head.append(createEl('span', 'trh-badge trh-badge-slate', TYPE_LABELS[type]));
        }
        if (item.version) {
            head.append(createEl('span', 'trh-mono-tag', `v${item.version.replace(/^v/i, '')}`));
        }
        if (item.isCurrent) {
            head.append(createEl('span', 'trh-badge trh-badge-mint', '当前使用'));
        }
        if (item.isGlobalActive) {
            head.append(createEl('span', 'trh-badge trh-badge-mint', '全局启用'));
        }
        if (item.binding?.hasUpdate) {
            head.append(createEl('span', 'trh-badge trh-badge-amber', '可更新'));
        }

        const sub = createEl('div', 'trh-row-sub');
        if (type === 'preset') {
            sub.append(createEl('span', '', `提示词 ${item.enabledPromptCount}/${item.promptCount}`));
            if (item.temperature !== null) sub.append(createEl('span', 'trh-mono-inline', `Temp ${item.temperature}`));
            if (item.maxContext !== null) sub.append(createEl('span', 'trh-mono-inline', `Ctx ${item.maxContext}`));
            if (item.helperScriptCount > 0) sub.append(createEl('span', 'trh-meta-chip is-accent', `助手脚本 ${item.helperScriptCount}`));
            if (item.regexCount > 0) sub.append(createEl('span', 'trh-meta-chip', `正则 ${item.regexCount}`));
        } else if (type === 'worldbook') {
            sub.append(createEl('span', '', `词条 ${item.enabledEntryCount}/${item.entryCount}`));
            if (item.boundCharacters?.length > 0) {
                sub.append(createEl('span', 'trh-meta-chip', `绑定角色: ${item.boundCharacters.map(c => c.name).join(', ')}`));
            }
        } else if (type === 'character') {
            sub.append(createEl('span', '', `文件: ${item.avatar}`));
            if (item.worldbookPrimary) sub.append(createEl('span', 'trh-meta-chip', `世界书: ${item.worldbookPrimary}`));
        }

        if (item.binding?.sourceUrl) {
            let host = '已绑源';
            try { host = new URL(item.binding.sourceUrl).hostname; } catch {}
            const sourceBadge = createEl('span', 'trh-mono-inline', `${host} · ${formatTime(item.binding.lastUpdatedAt)}`);
            sourceBadge.title = item.binding.sourceUrl;
            sub.append(sourceBadge);
        }

        info.append(head, sub);

        const actions = createEl('div', 'trh-row-actions');
        if (type === 'preset' && !item.isCurrent) {
            const useBtn = createEl('button', 'trh-btn trh-btn-xs trh-btn-ghost', '设为当前');
            useBtn.type = 'button';
            useBtn.disabled = this.isBusy;
            useBtn.addEventListener('click', async (e) => {
                e.stopPropagation();
                await PlatformAdapter.activatePreset(this.getContext?.(), item.name);
                this.notify('success', `已切换至预设: ${item.name}`);
                await this.refreshCatalog();
            });
            actions.append(useBtn);
        }

        if (type === 'worldbook') {
            const toggleBtn = createEl(
                'button',
                `trh-btn trh-btn-xs ${item.isGlobalActive ? 'trh-btn-subtle' : 'trh-btn-ghost'}`,
                item.isGlobalActive ? '取消全局' : '全局启用'
            );
            toggleBtn.type = 'button';
            toggleBtn.disabled = this.isBusy;
            toggleBtn.addEventListener('click', async (e) => {
                e.stopPropagation();
                await PlatformAdapter.toggleGlobalWorldbook(this.getContext?.(), item.name, !item.isGlobalActive);
                await this.refreshCatalog();
            });
            actions.append(toggleBtn);
        }

        if (item.binding?.sourceUrl) {
            const pullBtn = createEl('button', 'trh-btn trh-btn-xs trh-btn-accent', '拉取更新');
            pullBtn.type = 'button';
            pullBtn.disabled = this.isBusy;
            pullBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.selected = { type, id: item.id };
                this.probeUrlForUpdate(item.binding.sourceUrl, { type, id: item.id });
            });
            actions.append(pullBtn);
        }

        row.append(iconBox, info, actions);
        row.addEventListener('click', () => {
            this.selected = { type, id: item.id };
            this.mobileInspectorOpen = true;
            this.render();
        });

        return row;
    }

    // =========================================================================
    // 右侧详情与原地更新抽屉
    // =========================================================================

    _renderInspectorDrawer(isSheetOpen = false) {
        const drawer = createEl('aside', `trh-inspector ${isSheetOpen ? 'is-mobile-open' : ''}`);

        // 如果存在已解析待确认的远端更新包，优先展示原地更新预览与确认工作流
        if (this.stagedUpdate) {
            drawer.append(this._renderStagedUpdatePanel());
            return drawer;
        }

        if (!this.selected) {
            const empty = createEl('div', 'trh-inspector-empty');
            empty.append(
                createIcon('fa-hand-pointer'),
                createEl('p', '', '在左侧选择任意角色卡、预设或世界书，即可绑定更新源链接、管理关联世界书或执行原地更新。')
            );
            drawer.append(empty);
            return drawer;
        }

        const { type, id } = this.selected;
        const item = (this.catalog[type] || []).find(entry => entry.id === id);
        if (!item) {
            const empty = createEl('div', 'trh-inspector-empty', '未找到所选资源');
            drawer.append(empty);
            return drawer;
        }

        const binding = this.store.getBinding(type, id);
        const snapshot = this.store.getSnapshot(type, id);

        // 1. 头部概要（含移动端收起按钮）
        const header = createEl('div', 'trh-inspector-header');
        const headTopRow = createEl('div', 'trh-inspector-head-top');
        const typeBadge = createEl('span', 'trh-badge trh-badge-slate', TYPE_LABELS[type]);
        const mobileCloseBtn = createEl('button', 'trh-btn trh-btn-xs trh-btn-ghost trh-mobile-sheet-close');
        mobileCloseBtn.type = 'button';
        mobileCloseBtn.append(createIcon('fa-chevron-down'), createEl('span', '', '收起详情'));
        mobileCloseBtn.addEventListener('click', () => {
            this.mobileInspectorOpen = false;
            this.render();
        });
        headTopRow.append(typeBadge, mobileCloseBtn);

        const title = createEl('h2', 'trh-inspector-title', item.name);
        const idLine = createEl('div', 'trh-mono-sub', `标识: ${item.id}${item.version ? ` · 版本: v${item.version.replace(/^v/i, '')}` : ''}`);
        const editBtn = createEl('button', 'trh-btn trh-btn-sm trh-btn-subtle trh-btn-block');
        editBtn.type = 'button';
        editBtn.id = 'trh_open_editor_btn';
        editBtn.append(createIcon('fa-pen-to-square'), createEl('span', '', '编辑内部数据'));
        editBtn.addEventListener('click', () => {
            this.dataEditor.open({
                type,
                id,
                name: item.name,
                parentEl: this.root,
            }).catch(err => this.notify('error', `无法读取内部数据: ${err.message}`));
        });
        header.append(headTopRow, title, idLine, editBtn);

        // 若有更新前快照，提供一键回滚卡片
        if (snapshot) {
            const rollbackBar = createEl('div', 'trh-rollback-banner');
            const rbText = createEl('span', '', `备份于 ${formatTime(snapshot.savedAt)}`);
            const rbBtn = createEl('button', 'trh-btn trh-btn-xs trh-btn-ghost', '一键回滚');
            rbBtn.type = 'button';
            rbBtn.addEventListener('click', async () => {
                try {
                    const rbRes = await UpdateEngine.rollbackResource({
                        context: this.getContext?.(),
                        store: this.store,
                        type,
                        id,
                        fetchImpl: this.fetchImpl,
                    });
                    this.selected = { type, id: rbRes.id };
                    this.notify('success', `[${rbRes.id}] 已回滚至更新前版本`);
                    await this.refreshCatalog();
                } catch (err) {
                    this.notify('error', `回滚失败: ${err.message}`);
                }
            });
            rollbackBar.append(rbText, rbBtn);
            header.append(rollbackBar);
        }

        drawer.append(header);

        // 2. 更新源链接绑定卡片
        const urlSection = createEl('section', 'trh-inspector-section');
        const urlHead = createEl('div', 'trh-section-head');
        urlHead.append(createIcon('fa-link'), createEl('h3', '', '更新源链接'));

        const urlInput = createEl('input', 'trh-input');
        urlInput.type = 'text';
        urlInput.inputMode = 'url';
        urlInput.id = 'trh_inspector_url_input';
        urlInput.placeholder = '粘贴链接（支持 GitHub / 含说明文本）...';
        urlInput.value = binding?.sourceUrl || '';

        const btnRow = createEl('div', 'trh-btn-row');
        const saveBindBtn = createEl('button', 'trh-btn trh-btn-subtle trh-btn-sm', '保存链接');
        saveBindBtn.type = 'button';
        saveBindBtn.addEventListener('click', () => {
            const val = urlInput.value.trim();
            if (!val) {
                this.store.removeBinding(type, id);
                this.notify('info', `已清除 [${item.name}] 的绑定链接`);
                this.render();
                return;
            }
            try {
                const extractedUrl = extractResourceUrl(val);
                normalizeResourceUrl(extractedUrl, { githubMirrorPrefix: this.store.state.githubMirrorPrefix });
                urlInput.value = extractedUrl;
                this.store.setBinding(type, id, { sourceUrl: extractedUrl });
                this.notify('success', `已为 [${item.name}] 绑定更新源链接`);
                this.render();
            } catch (err) {
                this.notify('error', err.message);
            }
        });

        const pullNowBtn = createEl('button', 'trh-btn trh-btn-accent trh-btn-sm', '拉取更新');
        pullNowBtn.type = 'button';
        pullNowBtn.id = 'trh_inspector_pull_btn';
        pullNowBtn.disabled = this.isBusy;
        pullNowBtn.addEventListener('click', () => {
            const val = urlInput.value.trim();
            if (!val) {
                this.notify('warning', '请先在上方输入框填入更新链接');
                return;
            }
            try {
                const extractedUrl = extractResourceUrl(val);
                urlInput.value = extractedUrl;
                this.store.setBinding(type, id, { sourceUrl: extractedUrl });
                this.probeUrlForUpdate(extractedUrl, { type, id });
            } catch (err) {
                this.notify('error', err.message);
            }
        });

        btnRow.append(saveBindBtn, pullNowBtn);
        urlSection.append(urlHead, urlInput, btnRow);

        if (binding?.lastUpdatedAt) {
            const syncMeta = createEl(
                'div',
                'trh-mono-sub',
                `上次更新: ${formatTime(binding.lastUpdatedAt)}${binding.lastHash ? ` · SHA256: ${binding.lastHash.slice(0, 10)}...` : ''}`
            );
            urlSection.append(syncMeta);
        }
        drawer.append(urlSection);

        // 3. 类型专属联动管理区
        if (type === 'character') {
            drawer.append(this._renderCharacterRelationsSection(item, binding));
        } else if (type === 'preset') {
            drawer.append(this._renderPresetDetailsSection(item));
        } else if (type === 'worldbook') {
            drawer.append(this._renderWorldbookDetailsSection(item));
        }

        // 4. 危险操作区（删除该资源）
        drawer.append(this._renderDangerDeleteSection(type, item));

        return drawer;
    }

    _renderDangerDeleteSection(type, item) {
        const sec = createEl('section', 'trh-inspector-section trh-danger-zone');
        const isConfirming = this.pendingDelete?.type === type && this.pendingDelete?.id === item.id;

        if (!isConfirming) {
            const row = createEl('div', 'trh-danger-row');
            row.append(createEl('span', 'trh-text-muted', `移除${TYPE_LABELS[type]}`));
            const delBtn = createEl('button', 'trh-btn trh-btn-xs trh-btn-danger', '删除');
            delBtn.type = 'button';
            delBtn.id = 'trh_delete_resource_btn';
            delBtn.disabled = this.isBusy;
            delBtn.addEventListener('click', () => {
                this.pendingDelete = { type, id: item.id, deleteChats: false };
                this.render();
            });
            row.append(delBtn);
            sec.append(row);
            return sec;
        }

        const confirmBox = createEl('div', 'trh-delete-confirm');
        confirmBox.append(
            createEl('div', 'trh-delete-confirm-title', `确认删除「${item.name}」？`),
            createEl('div', 'trh-delete-confirm-hint', '将从酒馆移除该资源并清除绑定，无法恢复。')
        );

        if (type === 'character') {
            const cbLabel = createEl('label', 'trh-checkbox-row');
            const cb = createEl('input');
            cb.type = 'checkbox';
            cb.id = 'trh_delete_chats_checkbox';
            cb.checked = Boolean(this.pendingDelete.deleteChats);
            cb.addEventListener('change', () => {
                if (this.pendingDelete) this.pendingDelete.deleteChats = cb.checked;
            });
            cbLabel.append(cb, createEl('span', '', '同时删除历史聊天'));
            confirmBox.append(cbLabel);
        }

        const btnRow = createEl('div', 'trh-btn-row trh-btn-row-end');
        const cancelBtn = createEl('button', 'trh-btn trh-btn-sm trh-btn-ghost', '取消');
        cancelBtn.type = 'button';
        cancelBtn.addEventListener('click', () => {
            this.pendingDelete = null;
            this.render();
        });

        const confirmBtn = createEl('button', 'trh-btn trh-btn-sm trh-btn-danger', this.isBusy ? '删除中...' : '确认删除');
        confirmBtn.type = 'button';
        confirmBtn.id = 'trh_confirm_delete_btn';
        confirmBtn.disabled = this.isBusy;
        confirmBtn.addEventListener('click', () => this._executeDeleteResource());

        btnRow.append(cancelBtn, confirmBtn);
        confirmBox.append(btnRow);
        sec.append(confirmBox);
        return sec;
    }

    async _executeDeleteResource() {
        if (!this.pendingDelete) return;
        const { type, id, deleteChats } = this.pendingDelete;
        const targetItem = (this.catalog[type] || []).find(entry => entry.id === id);
        const displayName = targetItem?.name || id;

        this.isBusy = true;
        this.render();
        try {
            await PlatformAdapter.deleteResource(this.getContext?.(), type, id, {
                deleteChats,
                fetchImpl: this.fetchImpl,
            });
            this.store.removeBinding(type, id);
            this.store.clearSnapshot(type, id);
            this.pendingDelete = null;
            if (this.selected?.type === type && this.selected?.id === id) {
                this.selected = null;
            }
            this.mobileInspectorOpen = false;
            this.notify('success', `已删除${TYPE_LABELS[type]}: ${displayName}`);
            await this.refreshCatalog();
        } catch (err) {
            this.notify('error', `删除失败: ${err.message}`);
        } finally {
            this.isBusy = false;
            this.render();
        }
    }

    _renderCharacterRelationsSection(charItem, binding) {
        const wrap = createEl('div', 'trh-inspector-sections-wrap');

        // A. 角色卡 ↔ 世界书 & 预设 联动绑定
        const relSec = createEl('section', 'trh-inspector-section');
        const relHead = createEl('div', 'trh-section-head');
        relHead.append(createIcon('fa-diagram-project'), createEl('h3', '', '世界书与预设联动'));
        relSec.append(relHead);

        // 主世界书选择
        const wbField = createEl('div', 'trh-field-group');
        wbField.append(createEl('label', 'trh-field-label', '主世界书'));
        const wbSelect = createEl('select', 'trh-select');
        const emptyOpt = createEl('option', '', '— 未绑定 —');
        emptyOpt.value = '';
        wbSelect.append(emptyOpt);

        for (const wb of this.catalog.worldbook) {
            const opt = createEl('option', '', `${wb.name} (${wb.entryCount})`);
            opt.value = wb.name;
            if (wb.name === charItem.worldbookPrimary) opt.selected = true;
            wbSelect.append(opt);
        }
        wbSelect.addEventListener('change', async () => {
            try {
                await PlatformAdapter.rebindCharacterWorldbooks(
                    this.getContext?.(),
                    charItem.id,
                    { primary: wbSelect.value || null, additional: charItem.worldbookAdditional },
                    { fetchImpl: this.fetchImpl }
                );
                this.notify('success', `已更新 [${charItem.name}] 的主世界书绑定`);
                await this.refreshCatalog();
            } catch (err) {
                this.notify('error', `绑定世界书失败: ${err.message}`);
            }
        });
        wbField.append(wbSelect);
        relSec.append(wbField);

        // 如果卡内含内置世界书 (character_book)，支持一键提取/同步为独立世界书
        if (charItem.hasEmbeddedBook) {
            const extractRow = createEl('div', 'trh-embedded-book-bar');
            extractRow.append(
                createEl('span', '', `内置世界书: ${charItem.embeddedBookName || `${charItem.name}_World`}`)
            );
            const extractBtn = createEl('button', 'trh-btn trh-btn-xs trh-btn-subtle', '提取同步');
            extractBtn.type = 'button';
            extractBtn.addEventListener('click', async () => {
                try {
                    const context = this.getContext?.();
                    const { charObj } = await PlatformAdapter.getCharacterFullData(context, charItem.id);
                    const norm = normalizeCharacterPayload(charObj);
                    if (!norm.character_book) throw new Error('未读取到内置世界书数据');
                    const targetWbName = charItem.worldbookPrimary || norm.character_book.name || `${charItem.name}_World`;
                    await PlatformAdapter.saveWorldbookInPlace(context, targetWbName, norm.character_book, {
                        fetchImpl: this.fetchImpl,
                    });
                    await PlatformAdapter.rebindCharacterWorldbooks(
                        context,
                        charItem.id,
                        { primary: targetWbName, additional: charItem.worldbookAdditional },
                        { fetchImpl: this.fetchImpl }
                    );
                    this.notify('success', `已提取并绑定内置世界书: ${targetWbName}`);
                    await this.refreshCatalog();
                } catch (err) {
                    this.notify('error', err.message);
                }
            });
            extractRow.append(extractBtn);
            relSec.append(extractRow);
        }

        // 关联推荐预设
        const presetField = createEl('div', 'trh-field-group');
        presetField.append(createEl('label', 'trh-field-label', '关联预设'));
        const presetRow = createEl('div', 'trh-input-row');
        const presetSelect = createEl('select', 'trh-select');
        const noPresetOpt = createEl('option', '', '— 未关联 —');
        noPresetOpt.value = '';
        presetSelect.append(noPresetOpt);

        const linkedPreset = binding?.linkedPreset || '';
        for (const p of this.catalog.preset) {
            const opt = createEl('option', '', p.name);
            opt.value = p.name;
            if (p.name === linkedPreset) opt.selected = true;
            presetSelect.append(opt);
        }
        presetSelect.addEventListener('change', () => {
            this.store.setBinding('character', charItem.id, { linkedPreset: presetSelect.value });
            this.render();
        });

        const applyPresetBtn = createEl('button', 'trh-btn trh-btn-subtle trh-btn-sm', '启用');
        applyPresetBtn.type = 'button';
        applyPresetBtn.disabled = !linkedPreset;
        applyPresetBtn.addEventListener('click', async () => {
            if (!linkedPreset) return;
            await PlatformAdapter.activatePreset(this.getContext?.(), linkedPreset);
            this.notify('success', `已为 [${charItem.name}] 启用预设: ${linkedPreset}`);
            await this.refreshCatalog();
        });

        presetRow.append(presetSelect, applyPresetBtn);
        presetField.append(presetRow);
        relSec.append(presetField);
        wrap.append(relSec);

        // B. 酒馆助手脚本与正则概览
        const scriptSec = createEl('section', 'trh-inspector-section');
        const scriptHead = createEl('div', 'trh-section-head');
        scriptHead.append(createIcon('fa-code'), createEl('h3', '', '内容概览'));
        scriptSec.append(scriptHead);

        const statsGrid = createEl('div', 'trh-stats-grid');
        statsGrid.append(
            this._createStatBox('开场白', String(charItem.greetingCount)),
            this._createStatBox('局部正则', String(charItem.regexCount)),
            this._createStatBox('助手脚本', String(charItem.helperScriptCount)),
            this._createStatBox('当前会话', charItem.chat || '默认')
        );
        scriptSec.append(statsGrid);
        wrap.append(scriptSec);

        return wrap;
    }

    _renderPresetDetailsSection(presetItem) {
        const sec = createEl('section', 'trh-inspector-section');
        const head = createEl('div', 'trh-section-head');
        head.append(createIcon('fa-sliders'), createEl('h3', '', '预设概览'));
        sec.append(head);

        const statsGrid = createEl('div', 'trh-stats-grid');
        statsGrid.append(
            this._createStatBox('提示词', `${presetItem.enabledPromptCount} / ${presetItem.promptCount}`),
            this._createStatBox('采样温度', String(presetItem.temperature ?? '-')),
            this._createStatBox('上下文', String(presetItem.maxContext ?? '-')),
            this._createStatBox('脚本 / 正则', `${presetItem.helperScriptCount} / ${presetItem.regexCount}`)
        );
        sec.append(statsGrid);

        if (!presetItem.isCurrent) {
            const activateBtn = createEl('button', 'trh-btn trh-btn-subtle trh-btn-block', '设为当前预设');
            activateBtn.type = 'button';
            activateBtn.addEventListener('click', async () => {
                await PlatformAdapter.activatePreset(this.getContext?.(), presetItem.name);
                this.notify('success', `已切换至预设: ${presetItem.name}`);
                await this.refreshCatalog();
            });
            sec.append(activateBtn);
        }

        return sec;
    }

    _renderWorldbookDetailsSection(wbItem) {
        const sec = createEl('section', 'trh-inspector-section');
        const head = createEl('div', 'trh-section-head');
        head.append(createIcon('fa-book-atlas'), createEl('h3', '', '世界书概览'));
        sec.append(head);

        const statsGrid = createEl('div', 'trh-stats-grid');
        statsGrid.append(
            this._createStatBox('启用 / 总词条', `${wbItem.enabledEntryCount} / ${wbItem.entryCount}`),
            this._createStatBox('全局状态', wbItem.isGlobalActive ? '已全局启用' : '未启用')
        );
        sec.append(statsGrid);

        if (wbItem.boundCharacters?.length > 0) {
            const boundBox = createEl('div', 'trh-field-group');
            boundBox.append(createEl('div', 'trh-field-label', '关联角色卡'));
            const chipRow = createEl('div', 'trh-chip-wrap');
            for (const c of wbItem.boundCharacters) {
                const chip = createEl('span', 'trh-meta-chip', `${c.name} (${c.isPrimary ? '主书' : '附加'})`);
                chipRow.append(chip);
            }
            boundBox.append(chipRow);
            sec.append(boundBox);
        }

        return sec;
    }

    _createStatBox(label, value) {
        const box = createEl('div', 'trh-stat-box');
        box.append(
            createEl('div', 'trh-stat-label', label),
            createEl('div', 'trh-stat-value', value)
        );
        return box;
    }

    // =========================================================================
    // 原地更新差异预览与保护项确认面板
    // =========================================================================

    _renderStagedUpdatePanel() {
        const { inspection, targetType, targetId, mode, preview, options } = this.stagedUpdate;
        const panel = createEl('div', 'trh-staged-panel');

        const header = createEl('div', 'trh-staged-header');
        const headTopRow = createEl('div', 'trh-inspector-head-top');
        const badge = createEl('span', 'trh-badge trh-badge-amber', `${TYPE_LABELS[targetType]}更新预览`);
        const mobileCloseBtn = createEl('button', 'trh-btn trh-btn-xs trh-btn-ghost trh-mobile-sheet-close');
        mobileCloseBtn.type = 'button';
        mobileCloseBtn.append(createIcon('fa-chevron-down'), createEl('span', '', '收起'));
        mobileCloseBtn.addEventListener('click', () => {
            this.stagedUpdate = null;
            this.mobileInspectorOpen = false;
            this.render();
        });
        headTopRow.append(badge, mobileCloseBtn);

        const title = createEl('h2', 'trh-inspector-title', inspection.name);
        const sub = createEl(
            'div',
            'trh-mono-sub',
            `格式: ${inspection.format.toUpperCase()} · 大小: ${(inspection.byteLength / 1024).toFixed(1)} KB · SHA256: ${inspection.hash.slice(0, 10)}`
        );
        header.append(headTopRow, title, sub);
        panel.append(header);

        // 1. 选择更新方式：原地更新现有资源 vs 导入为新资源
        const modeSec = createEl('section', 'trh-inspector-section');
        modeSec.append(createEl('div', 'trh-field-label', '更新方式'));

        const modeToggle = createEl('div', 'trh-mode-switch');
        const inplaceBtn = createEl('button', `trh-mode-btn ${mode === 'inplace' ? 'is-active' : ''}`, '原地更新');
        inplaceBtn.type = 'button';
        const createBtn = createEl('button', `trh-mode-btn ${mode === 'create' ? 'is-active' : ''}`, '导入为新资源');
        createBtn.type = 'button';

        inplaceBtn.addEventListener('click', async () => {
            this.stagedUpdate.mode = 'inplace';
            const list = this.catalog[targetType] || [];
            if (!this.stagedUpdate.targetId && list.length > 0) {
                this.stagedUpdate.targetId = list[0].id;
            }
            if (this.stagedUpdate.targetId) {
                this.stagedUpdate.preview = await this._computePreviewForTarget(targetType, this.stagedUpdate.targetId, inspection);
            }
            this.render();
        });
        createBtn.addEventListener('click', () => {
            this.stagedUpdate.mode = 'create';
            this.render();
        });
        modeToggle.append(inplaceBtn, createBtn);
        modeSec.append(modeToggle);

        if (mode === 'inplace') {
            const targetSelect = createEl('select', 'trh-select');
            targetSelect.id = 'trh_staged_target_select';
            const list = this.catalog[targetType] || [];
            for (const item of list) {
                const opt = createEl('option', '', `${item.name} (${item.id})`);
                opt.value = item.id;
                if (item.id === targetId) opt.selected = true;
                targetSelect.append(opt);
            }
            targetSelect.addEventListener('change', async () => {
                this.stagedUpdate.targetId = targetSelect.value;
                this.stagedUpdate.preview = await this._computePreviewForTarget(targetType, targetSelect.value, inspection);
                this.render();
            });
            modeSec.append(targetSelect);
        }
        panel.append(modeSec);

        // 2. 差异预览摘要
        if (mode === 'inplace' && preview) {
            const diffSec = createEl('section', 'trh-inspector-section');
            const diffHead = createEl('div', 'trh-section-head');
            diffHead.append(createIcon('fa-code-compare'), createEl('h3', '', '差异对比'));
            diffSec.append(diffHead);

            const verLine = createEl(
                'div',
                'trh-diff-version-line',
                `版本: ${preview.localVersion} → ${preview.remoteVersion}`
            );
            diffSec.append(verLine);

            if (preview.isIdentical) {
                diffSec.append(createEl('div', 'trh-diff-identical', '内容一致（仍可强制覆盖）'));
            } else if (preview.changedFields.length > 0) {
                const list = createEl('ul', 'trh-diff-list');
                for (const field of preview.changedFields) {
                    list.append(createEl('li', '', field));
                }
                diffSec.append(list);
            }
            panel.append(diffSec);
        }

        // 3. 原地无损保护项勾选
        if (mode === 'inplace') {
            const protSec = createEl('section', 'trh-inspector-section');
            const protHead = createEl('div', 'trh-section-head');
            protHead.append(createIcon('fa-shield-halved'), createEl('h3', '', '更新选项'));
            protSec.append(protHead);

            const checkboxes = this._getProtectionCheckboxes(targetType, inspection, targetId);
            for (const cb of checkboxes) {
                const label = createEl('label', 'trh-checkbox-row');
                const input = createEl('input');
                input.type = 'checkbox';
                input.id = `trh_opt_${cb.key}`;
                input.checked = Boolean(options[cb.key]);
                if (cb.requiresSync && !options.syncEmbeddedWorldbook) {
                    input.disabled = true;
                    input.checked = false;
                }
                input.addEventListener('change', () => {
                    this.stagedUpdate.options[cb.key] = input.checked;
                    if (cb.key === 'syncEmbeddedWorldbook') {
                        if (!input.checked) {
                            this.stagedUpdate.options.updateWorldbookName = false;
                        }
                        this.render();
                    }
                });
                label.append(input, createEl('span', '', cb.label));
                protSec.append(label);
            }
            panel.append(protSec);
        }

        // 4. 确认与取消按钮
        const footer = createEl('div', 'trh-staged-footer');
        const cancelBtn = createEl('button', 'trh-btn trh-btn-ghost', '取消');
        cancelBtn.type = 'button';
        cancelBtn.addEventListener('click', () => {
            this.stagedUpdate = null;
            this.mobileInspectorOpen = false;
            this.render();
        });

        const confirmBtn = createEl(
            'button',
            'trh-btn trh-btn-accent',
            this.isBusy ? '写入中...' : (mode === 'inplace' ? '确认原地更新' : '确认导入')
        );
        confirmBtn.type = 'button';
        confirmBtn.id = 'trh_confirm_staged_update_btn';
        confirmBtn.disabled = this.isBusy || (mode === 'inplace' && !this.stagedUpdate.targetId);
        confirmBtn.addEventListener('click', () => this.executeStagedUpdate());

        footer.append(cancelBtn, confirmBtn);
        panel.append(footer);

        return panel;
    }

    _getProtectionCheckboxes(type, inspection, targetId = '') {
        const targetItem = (this.catalog[type] || []).find(item => item.id === targetId);
        const currentName = String(targetItem?.name || targetId || '').trim();
        const remoteName = String(inspection?.name || '').trim();
        const nameDiffers = Boolean(remoteName && currentName && remoteName !== currentName);
        const nameOption = nameDiffers
            ? [{ key: 'updateName', label: `更新名称为「${remoteName}」` }]
            : [];

        if (type === 'character') {
            const list = [
                ...nameOption,
                { key: 'preserveWorldbookBinding', label: '保留本地世界书绑定' },
                { key: 'preserveHelperVariables', label: '保留酒馆助手变量' },
                { key: 'preserveFavorite', label: '保留收藏状态' },
                { key: 'preserveFirstMessage', label: '保留本地开场白' },
                { key: 'preserveRegexScripts', label: '保留本地局部正则' },
            ];
            if (inspection?.summary?.hasCharacterBook) {
                const remoteBookName = String(inspection.summary.characterBookName || '').trim();
                const currentWbName = String(targetItem?.worldbookPrimary || '').trim();
                let insertIdx = nameOption.length + 1;
                list.splice(insertIdx, 0, {
                    key: 'syncEmbeddedWorldbook',
                    label: `同步内置世界书 (${remoteBookName || '内置'})`,
                });
                insertIdx += 1;
                if (remoteBookName && currentWbName && remoteBookName !== currentWbName) {
                    list.splice(insertIdx, 0, {
                        key: 'updateWorldbookName',
                        label: `更新世界书名「${remoteBookName}」`,
                        requiresSync: true,
                    });
                }
            }
            return list;
        }
        if (type === 'preset') {
            return [
                ...nameOption,
                { key: 'protectConnectionFields', label: '保护本地 API 与模型配置' },
                { key: 'preserveHelperVariables', label: '保留酒馆助手变量' },
                { key: 'preservePromptToggles', label: '保留本地提示词开关' },
            ];
        }
        return [
            ...nameOption,
            { key: 'mergeKeepLocalOnlyEntries', label: '保留本地独有词条' },
        ];
    }
}
