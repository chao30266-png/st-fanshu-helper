import {
    EXTENSION_PROMPT_KEY,
    MODULE_NAME,
    SCHEDULE_STATUS,
    mergeSettings,
} from './src/constants.js';
import { cleanMessageText } from './src/utils.js';
import {
    ensureChatStore,
    getActiveSnapshot,
    getBaseSnapshotBefore,
    getCharScopeKey,
    getChatTip,
    getExactSnapshot,
    mergeCharacterRecords,
    mutateTipSnapshot,
    pruneOrphanedSnapshots,
    saveSnapshot,
} from './src/state.js';
import {
    buildLoreIndex,
    scanTextLocally,
    touchLoreCharacterInSnapshot,
} from './src/lorebook.js';
import {
    applyAnalysisResult,
    buildScheduleInjectionText,
    fetchCustomModels,
    getConnectionProfiles,
    isSecondaryApiReady,
    runSecondaryAnalysis,
    testSecondaryApiConnection,
} from './src/secondaryApi.js';
import { CompanionUI } from './src/ui.js';

/**
 * 番薯小助手 (st-fanshu-helper) — Main Entry Point
 * Zero DOM intrusion on third-party character cards.
 * Powered by local zero-cost World Info scan + Secondary API delta analysis.
 */

let loreIndex = null;
let ui = null;
let runToken = 0;
let activeAbortController = null;
let initialized = false;

function getContextSafe() {
    return window?.SillyTavern?.getContext?.() || null;
}

function getSettings() {
    const context = getContextSafe();
    if (!context) return mergeSettings({});
    if (!context.extensionSettings[MODULE_NAME]) {
        context.extensionSettings[MODULE_NAME] = mergeSettings({});
    } else {
        context.extensionSettings[MODULE_NAME] = mergeSettings(
            context.extensionSettings[MODULE_NAME],
        );
    }
    return context.extensionSettings[MODULE_NAME];
}

function persistSettings() {
    const context = getContextSafe();
    context?.saveSettingsDebounced?.();
}

function getChatIdentity(context) {
    if (!context) return '';
    return `${context.characterId ?? ''}|${context.groupId ?? ''}|${context.chatId ?? ''}`;
}

function getIgnoredIdsForCurrentChar(context, settings) {
    const scope = getCharScopeKey(context);
    const list = settings?.ignoredLoreByChar?.[scope];
    return Array.isArray(list) ? list : [];
}

function abortInFlightAnalysis() {
    runToken++;
    if (activeAbortController) {
        try {
            activeAbortController.abort();
        } catch {
            // ignore
        }
        activeAbortController = null;
    }
}

/**
 * Keep main model prompt injection strictly empty unless user explicitly opts in.
 */
function syncMainPromptInjection(context, snapshot) {
    if (!context || typeof context.setExtensionPrompt !== 'function') return;
    const settings = getSettings();

    if (!settings.enabled || !settings.injectScheduleToMain) {
        context.setExtensionPrompt(EXTENSION_PROMPT_KEY, '', 1, 0, false, 0);
        return;
    }

    const text = buildScheduleInjectionText(snapshot, context.name1 || 'User');
    const depth = Math.max(0, Math.min(10, Number(settings.injectDepth) || 2));
    // extension_prompt_types.IN_CHAT = 1, extension_prompt_roles.SYSTEM = 0
    context.setExtensionPrompt(EXTENSION_PROMPT_KEY, text, 1, depth, false, 0);
}

/**
 * Rebuild multi-source Worldbook & Character Card index for current chat.
 */
async function rebuildLoreIndex() {
    const context = getContextSafe();
    const settings = getSettings();
    if (!context) return null;
    loreIndex = await buildLoreIndex(context, settings);
    return loreIndex;
}

/**
 * Push latest snapshot & lore index into floating UI + update optional main prompt injection.
 */
function refreshUiFromState(markUnread = false) {
    const context = getContextSafe();
    const settings = getSettings();
    if (!context || !ui) return;

    const snapshot = getActiveSnapshot(context);
    const ignoredIds = getIgnoredIdsForCurrentChar(context, settings);
    ui.setData({ snapshot, loreIndex, ignoredIds, markUnread });
    syncMainPromptInjection(context, snapshot);
}

/**
 * Perform instant zero-cost local scan on targetIndex and persist provisional snapshot.
 * Never mutates chat DOM; strips HTML/status tags strictly in memory.
 */
async function performLocalScan(context, targetIndex, swipeId, { markUnread = false } = {}) {
    const settings = getSettings();
    if (!loreIndex) await rebuildLoreIndex();

    const chat = Array.isArray(context?.chat) ? context.chat : [];
    const msg = chat[targetIndex];
    if (!msg) return { snapshot: getActiveSnapshot(context), localHits: [] };

    const baseSnap = getBaseSnapshotBefore(context, targetIndex);
    const ignoredIds = getIgnoredIdsForCurrentChar(context, settings);

    // Combine current message + preceding user message (if target is AI reply) for accurate present detection
    const texts = [cleanMessageText(msg.mes || '', settings.stripTagsRegex)];
    if (!msg.is_user && targetIndex > 0 && chat[targetIndex - 1]?.is_user) {
        texts.unshift(cleanMessageText(chat[targetIndex - 1].mes || '', settings.stripTagsRegex));
    }
    const combinedCleanText = texts.filter(Boolean).join('\n');

    const localHits = scanTextLocally(
        combinedCleanText,
        loreIndex,
        baseSnap.characters || {},
        ignoredIds,
    );

    const rejectedSet = new Set(baseSnap.rejectedIds || []);
    const presentIds = [];
    for (const hit of localHits) {
        if (rejectedSet.has(hit.id)) continue;
        const entry = loreIndex?.byId?.[hit.id];
        if (entry) {
            touchLoreCharacterInSnapshot(baseSnap, entry, targetIndex);
        } else if (baseSnap.characters?.[hit.id]) {
            baseSnap.characters[hit.id].lastSeenFloor = Math.max(
                baseSnap.characters[hit.id].lastSeenFloor ?? -1,
                targetIndex,
            );
            baseSnap.characters[hit.id].seenCount =
                (baseSnap.characters[hit.id].seenCount || 0) + 1;
        }
        presentIds.push(hit.id);
    }

    baseSnap.msgIndex = targetIndex;
    baseSnap.swipeId = swipeId;
    baseSnap.localScannedAt = Date.now();
    baseSnap.presentIds = Array.from(new Set(presentIds));

    await saveSnapshot(context, baseSnap);
    refreshUiFromState(markUnread && presentIds.length > 0);

    return { snapshot: baseSnap, localHits };
}

/**
 * Full floor pipeline:
 *  1) Instant zero-cost local worldbook scan
 *  2) Asynchronous Secondary API extraction for User schedules, non-char filtering, dynamic NPCs & deltas
 */
async function analyzeFloor(targetIndex, swipeId, { forceApi = false } = {}) {
    const context = getContextSafe();
    const settings = getSettings();
    if (!context || !settings.enabled) return;

    const chat = Array.isArray(context.chat) ? context.chat : [];
    if (targetIndex < 0 || targetIndex >= chat.length) {
        ui?.setStatus('idle', '暂无对话', null);
        return;
    }

    const startChatId = getChatIdentity(context);
    abortInFlightAnalysis();
    const myToken = runToken;

    if (!loreIndex) {
        await rebuildLoreIndex();
    }

    // Step 1: Instant local scan
    let localHits = [];
    if (settings.autoLocalScan || forceApi) {
        const res = await performLocalScan(context, targetIndex, swipeId, { markUnread: true });
        localHits = res.localHits;
    }

    // Step 2: Check Secondary API readiness
    const readiness = isSecondaryApiReady(context, settings);
    if (!readiness.ready) {
        if (forceApi) {
            ui?.setStatus('error', '未配置副API', {
                kind: 'warn',
                text: `${readiness.reason}。目前已完成本地世界书扫描；如需自动记录 User 日程与剧情演化，请点击右上角齿轮配置副 API。`,
            });
        } else {
            ui?.setStatus('idle', `本地扫描 #${targetIndex + 1}楼`, null);
        }
        return;
    }

    if (!settings.autoAnalyze && !forceApi) {
        ui?.setStatus('idle', `本地扫描 #${targetIndex + 1}楼`, null);
        return;
    }

    // Step 3: Call Secondary API asynchronously against clean base snapshot BEFORE targetIndex
    const controller = new AbortController();
    activeAbortController = controller;
    ui?.setStatus('loading', `副API分析 #${targetIndex + 1}楼...`, null);

    try {
        const baseSnapshot = getBaseSnapshotBefore(context, targetIndex);
        const { parsed } = await runSecondaryAnalysis({
            context,
            settings,
            baseSnapshot,
            loreIndex,
            localHits,
            targetIndex,
            signal: controller.signal,
        });

        // Guard against race conditions (chat switch, newer swipe, manual cancel)
        const latestContext = getContextSafe();
        if (myToken !== runToken || getChatIdentity(latestContext) !== startChatId) {
            return;
        }

        const ignoredIds = getIgnoredIdsForCurrentChar(latestContext, settings);
        const { snapshot: mergedSnap, stats } = applyAnalysisResult({
            baseSnapshot,
            parsed,
            loreIndex,
            localHits,
            targetIndex,
            swipeId,
            ignoredIds,
        });

        await saveSnapshot(latestContext, mergedSnap);
        const hasNotableUpdates =
            stats.addedSchedules > 0 ||
            stats.updatedSchedules > 0 ||
            stats.newChars > 0 ||
            stats.deltas > 0;

        refreshUiFromState(hasNotableUpdates);

        const summaryParts = [];
        if (stats.addedSchedules) summaryParts.push(`+${stats.addedSchedules}日程`);
        if (stats.newChars) summaryParts.push(`+${stats.newChars}人物`);
        if (stats.deltas) summaryParts.push(`${stats.deltas}演化`);
        const suffix = summaryParts.length ? ` (${summaryParts.join('/')})` : '';
        ui?.setStatus('ok', `已同步 #${targetIndex + 1}楼${suffix}`, null);
    } catch (err) {
        if (myToken !== runToken) return;
        const msg = err?.message || String(err);
        console.warn('[st-fanshu-helper] Secondary API error:', err);
        ui?.setStatus('error', '副API失败', {
            kind: 'error',
            text: `副 API 分析失败：${msg}（已保留本地世界书扫描结果，可稍后点右上角刷新重试）`,
        });
    } finally {
        if (activeAbortController === controller) {
            activeAbortController = null;
        }
    }
}

/**
 * Find latest non-system message index in chat for manual/initial analysis.
 */
function findLatestAnalyzableFloor(context) {
    const chat = Array.isArray(context?.chat) ? context.chat : [];
    for (let i = chat.length - 1; i >= 0; i--) {
        if (chat[i] && !chat[i].is_system) {
            return {
                msgIndex: i,
                swipeId: Number.isInteger(chat[i].swipe_id) ? chat[i].swipe_id : 0,
                message: chat[i],
            };
        }
    }
    return { msgIndex: -1, swipeId: 0, message: null };
}

/* ==========================================================================
   SillyTavern Lifecycle Event Handlers
   ========================================================================== */

async function onChatChanged() {
    abortInFlightAnalysis();
    const context = getContextSafe();
    const settings = getSettings();
    if (!context) return;

    await rebuildLoreIndex();
    const tip = findLatestAnalyzableFloor(context);
    const existingSnap = tip.msgIndex >= 0 ? getExactSnapshot(context, tip.msgIndex, tip.swipeId) : null;

    if (!existingSnap && tip.msgIndex >= 0 && settings.enabled && settings.autoLocalScan) {
        await performLocalScan(context, tip.msgIndex, tip.swipeId, { markUnread: false });
        ui?.setStatus('idle', `本地扫描 #${tip.msgIndex + 1}楼`, null);
    } else {
        refreshUiFromState(false);
        if (existingSnap?.analyzedAt) {
            ui?.setStatus('ok', `已同步 #${existingSnap.msgIndex + 1}楼`, null);
        } else if (tip.msgIndex >= 0) {
            ui?.setStatus('idle', `就绪 #${tip.msgIndex + 1}楼`, null);
        } else {
            ui?.setStatus('idle', '就绪', null);
        }
    }
}

async function onMessageReceived(messageId) {
    const context = getContextSafe();
    const settings = getSettings();
    if (!context || !settings.enabled) return;

    const chat = Array.isArray(context.chat) ? context.chat : [];
    const targetIndex =
        Number.isInteger(messageId) && messageId >= 0 && messageId < chat.length
            ? messageId
            : chat.length - 1;
    const msg = chat[targetIndex];
    if (!msg || msg.is_user || msg.is_system) return;

    const swipeId = Number.isInteger(msg.swipe_id) ? msg.swipe_id : 0;
    await analyzeFloor(targetIndex, swipeId, { forceApi: false });
}

async function onMessageSwiped(messageId) {
    const context = getContextSafe();
    const settings = getSettings();
    if (!context || !settings.enabled) return;

    const chat = Array.isArray(context.chat) ? context.chat : [];
    const targetIndex =
        Number.isInteger(messageId) && messageId >= 0 && messageId < chat.length
            ? messageId
            : chat.length - 1;
    const msg = chat[targetIndex];
    if (!msg || msg.is_system) return;

    const swipeId = Number.isInteger(msg.swipe_id) ? msg.swipe_id : 0;
    const cached = getExactSnapshot(context, targetIndex, swipeId);

    if (cached && (cached.analyzedAt || !settings.autoAnalyze)) {
        // Instant zero-cost timeline restore for previously analyzed swipe!
        abortInFlightAnalysis();
        refreshUiFromState(false);
        ui?.setStatus(
            cached.analyzedAt ? 'ok' : 'idle',
            `已切换至 #${targetIndex + 1}楼 (分支${swipeId + 1})`,
            null,
        );
        return;
    }

    await analyzeFloor(targetIndex, swipeId, { forceApi: false });
}

async function onMessageDeleted() {
    abortInFlightAnalysis();
    const context = getContextSafe();
    if (!context) return;
    await pruneOrphanedSnapshots(context);
    refreshUiFromState(false);
    const snap = getActiveSnapshot(context);
    ui?.setStatus(
        'idle',
        snap.msgIndex >= 0 ? `已回溯至 #${snap.msgIndex + 1}楼` : '就绪',
        null,
    );
}

async function onMessageEdited(messageId) {
    const context = getContextSafe();
    const settings = getSettings();
    if (!context || !settings.enabled || !settings.autoLocalScan) return;

    const tip = getChatTip(context);
    const targetIndex = Number.isInteger(messageId) ? messageId : tip.msgIndex;
    if (targetIndex !== tip.msgIndex) return;

    await performLocalScan(context, tip.msgIndex, tip.swipeId, { markUnread: false });
    ui?.setStatus('idle', `正文已编辑 · 可点刷新重析`, null);
}

async function onLoreOrCharUpdated() {
    await rebuildLoreIndex();
    refreshUiFromState(false);
}

/* ==========================================================================
   Settings Panel Wiring
   ========================================================================== */

function renderModelPickerList(models, currentModel, filterText = '') {
    const toggleBtn = document.getElementById('stsc_toggle_models');
    const listEl = document.getElementById('stsc_model_list');
    const list = Array.isArray(models) ? models : [];

    if (toggleBtn) {
        if (list.length) {
            toggleBtn.style.display = '';
            toggleBtn.textContent = `选模型 (${list.length})`;
        } else {
            toggleBtn.style.display = 'none';
        }
    }

    if (!listEl) return;
    const q = String(filterText || '').trim().toLowerCase();
    const filtered = q ? list.filter((m) => m.toLowerCase().includes(q)) : list;

    if (!filtered.length) {
        listEl.innerHTML = `<div class="stsc-model-empty">${q ? '没有匹配该关键词的模型' : '暂无拉取到的模型'}</div>`;
        return;
    }

    listEl.innerHTML = '';
    for (const m of filtered) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `stsc-model-item${m === currentModel ? ' is-selected' : ''}`;
        btn.dataset.model = m;
        btn.textContent = m === currentModel ? `✓ ${m}` : m;
        listEl.appendChild(btn);
    }
}

function populateProfileSelect(context, settings) {
    const select = document.getElementById('stsc_profile_id');
    if (!select) return;
    const profiles = getConnectionProfiles(context);
    select.innerHTML = '';

    const emptyOpt = document.createElement('option');
    emptyOpt.value = '';
    emptyOpt.textContent = profiles.length
        ? '— 请选择一个 Connection Profile —'
        : '（未检测到酒馆连接配置，请先在 Connection Manager 创建）';
    select.appendChild(emptyOpt);

    for (const p of profiles) {
        const opt = document.createElement('option');
        opt.value = p.id;
        opt.textContent = p.model ? `${p.name} (${p.model})` : p.name;
        select.appendChild(opt);
    }
    select.value = settings.profileId || '';
}

function syncSettingsControlsFromState() {
    const context = getContextSafe();
    const s = getSettings();

    const setChecked = (id, val) => {
        const el = document.getElementById(id);
        if (el) el.checked = Boolean(val);
    };
    const setValue = (id, val) => {
        const el = document.getElementById(id);
        if (el) el.value = val ?? '';
    };

    setChecked('stsc_enabled', s.enabled);
    setChecked('stsc_auto_local_scan', s.autoLocalScan);
    setChecked('stsc_auto_analyze', s.autoAnalyze);
    setChecked('stsc_allow_auto_npc', s.allowAutoCreateNpc);
    setChecked('stsc_track_changes', s.trackCharacterChanges);

    setValue('stsc_api_mode', s.apiMode);
    setValue('stsc_base_url', s.customApi.baseUrl);
    setValue('stsc_api_key', s.customApi.apiKey);
    setValue('stsc_model', s.customApi.model);
    setValue('stsc_temperature', s.customApi.temperature);
    setValue('stsc_max_tokens', s.customApi.maxTokens);

    const filterVal = document.getElementById('stsc_model_filter')?.value || '';
    renderModelPickerList(s.customApi.cachedModels || [], s.customApi.model || '', filterVal);
    populateProfileSelect(context, s);

    const customBlock = document.getElementById('stsc_custom_api_block');
    const profileBlock = document.getElementById('stsc_profile_api_block');
    if (customBlock) customBlock.style.display = s.apiMode === 'profile' ? 'none' : '';
    if (profileBlock) profileBlock.style.display = s.apiMode === 'profile' ? '' : 'none';

    setValue('stsc_window_width', s.windowWidth);
    setChecked('stsc_show_badge', s.showBadgeCount);

    setValue('stsc_context_turns', s.contextTurns);
    setValue('stsc_lore_exclude', s.loreExcludeFilter);
    setValue('stsc_lore_include', s.loreIncludeFilter);
    setValue('stsc_spoiler_patterns', s.spoilerPatterns);
    setValue('stsc_strip_tags', s.stripTagsRegex);

    setChecked('stsc_inject_main', s.injectScheduleToMain);
    setValue('stsc_inject_depth', s.injectDepth);
}

async function mountSettingsPanel() {
    const container =
        document.getElementById('extensions_settings2') ||
        document.getElementById('extensions_settings');
    if (!container) return;

    const htmlUrl = new URL('./settings.html', import.meta.url).href;
    const html = await fetch(htmlUrl).then((r) => r.text());
    const wrapper = document.createElement('div');
    wrapper.innerHTML = html;
    container.appendChild(wrapper.firstElementChild);

    syncSettingsControlsFromState();

    const bindCheckbox = (id, key, onChange) => {
        document.getElementById(id)?.addEventListener('change', (e) => {
            const s = getSettings();
            s[key] = e.target.checked;
            persistSettings();
            onChange?.(s);
        });
    };

    const bindInput = (id, setter, onChange) => {
        document.getElementById(id)?.addEventListener('change', (e) => {
            const s = getSettings();
            setter(s, e.target.value);
            persistSettings();
            onChange?.(s);
        });
    };

    bindCheckbox('stsc_enabled', 'enabled', (s) => {
        ui?.applySettings(s);
        syncMainPromptInjection(getContextSafe(), getActiveSnapshot(getContextSafe()));
    });
    bindCheckbox('stsc_auto_local_scan', 'autoLocalScan');
    bindCheckbox('stsc_auto_analyze', 'autoAnalyze');
    bindCheckbox('stsc_allow_auto_npc', 'allowAutoCreateNpc');
    bindCheckbox('stsc_track_changes', 'trackCharacterChanges');
    bindCheckbox('stsc_show_badge', 'showBadgeCount', (s) => ui?.applySettings(s));
    bindCheckbox('stsc_inject_main', 'injectScheduleToMain', () => {
        syncMainPromptInjection(getContextSafe(), getActiveSnapshot(getContextSafe()));
    });

    bindInput(
        'stsc_api_mode',
        (s, v) => {
            s.apiMode = v === 'profile' ? 'profile' : 'custom';
        },
        () => syncSettingsControlsFromState(),
    );
    bindInput('stsc_base_url', (s, v) => (s.customApi.baseUrl = v.trim()));
    bindInput('stsc_api_key', (s, v) => (s.customApi.apiKey = v.trim()));
    bindInput('stsc_model', (s, v) => (s.customApi.model = v.trim()));
    bindInput('stsc_temperature', (s, v) => {
        const n = parseFloat(v);
        if (!Number.isNaN(n)) s.customApi.temperature = Math.max(0, Math.min(1, n));
    });
    bindInput('stsc_max_tokens', (s, v) => {
        const n = parseInt(v, 10);
        if (!Number.isNaN(n)) s.customApi.maxTokens = Math.max(400, Math.min(8192, n));
    });
    bindInput('stsc_profile_id', (s, v) => (s.profileId = v));

    bindInput(
        'stsc_window_width',
        (s, v) => {
            const n = parseInt(v, 10);
            if (!Number.isNaN(n)) s.windowWidth = Math.max(320, Math.min(640, n));
        },
        (s) => ui?.applySettings(s),
    );
    bindInput('stsc_context_turns', (s, v) => {
        const n = parseInt(v, 10);
        if (!Number.isNaN(n)) s.contextTurns = Math.max(1, Math.min(4, n));
    });
    bindInput(
        'stsc_lore_exclude',
        (s, v) => (s.loreExcludeFilter = v),
        async () => {
            await rebuildLoreIndex();
            refreshUiFromState(false);
        },
    );
    bindInput(
        'stsc_lore_include',
        (s, v) => (s.loreIncludeFilter = v),
        async () => {
            await rebuildLoreIndex();
            refreshUiFromState(false);
        },
    );
    bindInput(
        'stsc_spoiler_patterns',
        (s, v) => (s.spoilerPatterns = v),
        () => refreshUiFromState(false),
    );
    bindInput('stsc_strip_tags', (s, v) => (s.stripTagsRegex = v));
    bindInput(
        'stsc_inject_depth',
        (s, v) => {
            const n = parseInt(v, 10);
            if (!Number.isNaN(n)) s.injectDepth = Math.max(0, Math.min(10, n));
        },
        () => syncMainPromptInjection(getContextSafe(), getActiveSnapshot(getContextSafe())),
    );

    // Fetch models button
    const testResultEl = document.getElementById('stsc_test_result');
    const showTestMsg = (ok, text) => {
        if (!testResultEl) return;
        testResultEl.className = `stsc-test-result ${ok ? 'is-ok' : 'is-err'}`;
        testResultEl.textContent = text;
    };

    // Sync live input values from DOM before API calls (in case mobile keyboard hasn't blurred yet)
    const flushCustomApiInputs = (s) => {
        const baseEl = document.getElementById('stsc_base_url');
        const keyEl = document.getElementById('stsc_api_key');
        const modelEl = document.getElementById('stsc_model');
        if (baseEl) s.customApi.baseUrl = baseEl.value.trim();
        if (keyEl) s.customApi.apiKey = keyEl.value.trim();
        if (modelEl) s.customApi.model = modelEl.value.trim();
        persistSettings();
    };

    const pickerEl = document.getElementById('stsc_model_picker');
    const filterEl = document.getElementById('stsc_model_filter');
    const listEl = document.getElementById('stsc_model_list');

    document.getElementById('stsc_toggle_models')?.addEventListener('click', () => {
        if (!pickerEl) return;
        const willOpen = pickerEl.style.display === 'none';
        pickerEl.style.display = willOpen ? '' : 'none';
        if (willOpen) {
            const s = getSettings();
            renderModelPickerList(s.customApi.cachedModels || [], s.customApi.model || '', filterEl?.value || '');
        }
    });

    document.getElementById('stsc_close_picker')?.addEventListener('click', () => {
        if (pickerEl) pickerEl.style.display = 'none';
    });

    filterEl?.addEventListener('input', () => {
        const s = getSettings();
        renderModelPickerList(s.customApi.cachedModels || [], s.customApi.model || '', filterEl.value || '');
    });

    listEl?.addEventListener('click', (e) => {
        const btn = e.target.closest('.stsc-model-item');
        if (!btn) return;
        const picked = (btn.dataset.model || '').trim();
        if (!picked) return;
        const s = getSettings();
        s.customApi.model = picked;
        const modelInput = document.getElementById('stsc_model');
        if (modelInput) modelInput.value = picked;
        persistSettings();
        renderModelPickerList(s.customApi.cachedModels || [], picked, filterEl?.value || '');
        if (pickerEl) pickerEl.style.display = 'none';
        showTestMsg(true, `已选中副模型：${picked}`);
    });

    document.getElementById('stsc_fetch_models')?.addEventListener('click', async () => {
        const s = getSettings();
        flushCustomApiInputs(s);
        showTestMsg(true, '正在拉取模型列表...');
        try {
            const models = await fetchCustomModels(s.customApi);
            s.customApi.cachedModels = models.slice(0, 500);
            if (!s.customApi.model && models.length) {
                s.customApi.model = models[0];
            }
            persistSettings();
            if (filterEl) filterEl.value = '';
            syncSettingsControlsFromState();
            if (pickerEl && models.length) {
                pickerEl.style.display = '';
            }
            showTestMsg(
                true,
                models.length
                    ? `拉取成功，共 ${models.length} 个模型！已在下方直接展开列表，可搜索并点击选择`
                    : '接口返回成功，但模型列表为空，请手动输入模型名',
            );
        } catch (err) {
            showTestMsg(false, err?.message || '拉取模型失败');
        }
    });

    document.getElementById('stsc_refresh_profiles')?.addEventListener('click', () => {
        populateProfileSelect(getContextSafe(), getSettings());
        showTestMsg(true, '已刷新酒馆 Connection Profiles 列表');
    });

    document.getElementById('stsc_test_api')?.addEventListener('click', async () => {
        const s = getSettings();
        if (s.apiMode !== 'profile') flushCustomApiInputs(s);
        showTestMsg(true, '正在测试副 API 连接...');
        try {
            const reply = await testSecondaryApiConnection(getContextSafe(), s);
            showTestMsg(true, `连接成功！副 API 响应：${reply}`);
        } catch (err) {
            showTestMsg(false, `连接失败：${err?.message || err}`);
        }
    });

    document.getElementById('stsc_btn_reanalyze')?.addEventListener('click', async () => {
        const tip = findLatestAnalyzableFloor(getContextSafe());
        if (tip.msgIndex < 0) {
            showTestMsg(false, '当前聊天没有可分析的楼层');
            return;
        }
        ui?.setOpen(true);
        await analyzeFloor(tip.msgIndex, tip.swipeId, { forceApi: true });
    });

    document.getElementById('stsc_btn_refresh_lore')?.addEventListener('click', async () => {
        await rebuildLoreIndex();
        refreshUiFromState(false);
        showTestMsg(
            true,
            `世界书索引已刷新：共 ${loreIndex?.booksLoaded?.length || 0} 本，${loreIndex?.entries?.length || 0} 条词条`,
        );
    });

    document.getElementById('stsc_btn_open_window')?.addEventListener('click', () => {
        ui?.setOpen(true);
    });

    document.getElementById('stsc_btn_reset_fab')?.addEventListener('click', () => {
        const s = getSettings();
        s.fabXPercent = 90;
        s.fabYPercent = 78;
        persistSettings();
        ui?.applySettings(s);
        showTestMsg(true, '已将 🍠 悬浮球重置回屏幕右下方');
    });

    document.getElementById('stsc_btn_clear_chat')?.addEventListener('click', async () => {
        const context = getContextSafe();
        if (!context?.chatMetadata) return;
        const confirmed = window.confirm('确定清空当前聊天中「番薯小助手」保存的所有日程与人物快照吗？（不会影响聊天记录和世界书本身）');
        if (!confirmed) return;
        const store = ensureChatStore(context);
        store.snapshots = {};
        await context.saveMetadata?.();
        refreshUiFromState(false);
        ui?.setStatus('idle', '已清空本聊天快照', null);
        showTestMsg(true, '已清空当前聊天的插件快照');
    });
}

/* ==========================================================================
   Floating Drawer UI Callbacks
   ========================================================================== */

function createUiInstance() {
    return new CompanionUI({
        onFabMoved(xPct, yPct) {
            const s = getSettings();
            s.fabXPercent = xPct;
            s.fabYPercent = yPct;
            persistSettings();
        },
        onOpenSettings() {
            const extBtn = document.getElementById('extensions-settings-button');
            const extToggle = extBtn?.querySelector('.drawer-toggle') || extBtn;
            const extIcon = extBtn?.querySelector('.drawer-icon') || extBtn;
            const drawerToggle = document.querySelector('.stsc-settings .inline-drawer-toggle');
            const drawerContent = document.querySelector('.stsc-settings .inline-drawer-content');
            ui.setOpen(false);
            if (extToggle && extIcon && !extIcon.classList.contains('openIcon')) {
                extToggle.click();
            }
            setTimeout(() => {
                if (drawerToggle && drawerContent && getComputedStyle(drawerContent).display === 'none') {
                    drawerToggle.click();
                }
                document.querySelector('.stsc-settings')?.scrollIntoView({
                    behavior: 'smooth',
                    block: 'start',
                });
            }, 150);
        },
        async onReanalyze() {
            const context = getContextSafe();
            const tip = findLatestAnalyzableFloor(context);
            if (tip.msgIndex < 0) {
                ui.showToast('当前聊天暂无消息可分析');
                return;
            }
            await rebuildLoreIndex();
            await analyzeFloor(tip.msgIndex, tip.swipeId, { forceApi: true });
        },
        async onIgnoreCharacter(id, ignore) {
            const context = getContextSafe();
            const s = getSettings();
            const scope = getCharScopeKey(context);
            const cur = new Set(s.ignoredLoreByChar[scope] || []);
            if (ignore) cur.add(id);
            else cur.delete(id);
            s.ignoredLoreByChar[scope] = Array.from(cur);
            persistSettings();
            refreshUiFromState(false);
            ui.showToast(ignore ? '已将此词条标记为非人物/忽略' : '已恢复该词条');
        },
        async onDeleteCharacter(id) {
            const context = getContextSafe();
            await mutateTipSnapshot(context, (snap) => {
                delete snap.characters?.[id];
                if (Array.isArray(snap.presentIds)) {
                    snap.presentIds = snap.presentIds.filter((x) => x !== id);
                }
            });
            refreshUiFromState(false);
            ui.showToast('已删除该动态人物档案');
        },
        async onSaveCharacter(payload, isEdit) {
            const context = getContextSafe();
            const tip = getChatTip(context);
            await mutateTipSnapshot(context, (snap) => {
                snap.characters = snap.characters || {};
                const loreEntry = loreIndex?.byId?.[payload.id];
                let rec = snap.characters[payload.id];
                if (!rec) {
                    rec = {
                        id: payload.id,
                        name: payload.name,
                        aliases: payload.aliases,
                        source: loreEntry ? loreEntry.source : 'dynamic',
                        sourceMeta: loreEntry
                            ? {
                                  bookName: loreEntry.bookName,
                                  uid: loreEntry.uid,
                                  comment: loreEntry.comment,
                              }
                            : { bookName: '手动新建', uid: payload.id, comment: '' },
                        baseSummary: payload.baseSummary || '',
                        firstSeenFloor: Math.max(0, tip.msgIndex),
                        lastSeenFloor: Math.max(0, tip.msgIndex),
                        seenCount: 1,
                        dynamic: {},
                        history: [],
                    };
                    snap.characters[payload.id] = rec;
                }
                rec.name = payload.name;
                rec.aliases = payload.aliases;
                if (rec.source === 'dynamic' || rec.source === 'note') {
                    rec.baseSummary = payload.baseSummary;
                }
                rec.dynamic = { ...(rec.dynamic || {}), ...payload.dynamic };
                if (payload.newMilestone) {
                    rec.history = Array.isArray(rec.history) ? rec.history : [];
                    rec.history.push({
                        floor: Math.max(0, tip.msgIndex),
                        summary: payload.newMilestone,
                        evidence: '手动记录',
                    });
                }
                if (!isEdit) {
                    snap.presentIds = Array.from(new Set([...(snap.presentIds || []), payload.id]));
                }
            });
            refreshUiFromState(false);
            ui.showToast(isEdit ? '人物现状已更新' : '已新建人物档案');
        },
        async onMergeCharacter(fromId, intoId) {
            const context = getContextSafe();
            const tip = getChatTip(context);
            let ok = false;
            await mutateTipSnapshot(context, (snap) => {
                if (loreIndex?.byId?.[intoId] && !snap.characters?.[intoId]) {
                    touchLoreCharacterInSnapshot(snap, loreIndex.byId[intoId], Math.max(0, tip.msgIndex));
                }
                ok = mergeCharacterRecords(snap, fromId, intoId);
            });
            refreshUiFromState(false);
            ui.showToast(ok ? '已成功合并人物档案' : '合并失败');
        },
        async onUpdateScheduleStatus(id, status) {
            const context = getContextSafe();
            const tip = getChatTip(context);
            await mutateTipSnapshot(context, (snap) => {
                const target = (snap.schedules || []).find((s) => s.id === id);
                if (target && Object.values(SCHEDULE_STATUS).includes(status)) {
                    target.status = status;
                    target.updatedFloor = Math.max(0, tip.msgIndex);
                }
            });
            refreshUiFromState(false);
        },
        async onDeleteSchedule(id) {
            const context = getContextSafe();
            await mutateTipSnapshot(context, (snap) => {
                snap.schedules = (snap.schedules || []).filter((s) => s.id !== id);
            });
            refreshUiFromState(false);
            ui.showToast('已删除日程');
        },
        async onSaveSchedule(payload, isEdit) {
            const context = getContextSafe();
            const tip = getChatTip(context);
            await mutateTipSnapshot(context, (snap) => {
                snap.schedules = Array.isArray(snap.schedules) ? snap.schedules : [];
                if (isEdit) {
                    const idx = snap.schedules.findIndex((s) => s.id === payload.id);
                    if (idx !== -1) {
                        snap.schedules[idx] = {
                            ...snap.schedules[idx],
                            ...payload,
                            updatedFloor: Math.max(0, tip.msgIndex),
                        };
                        return;
                    }
                }
                snap.schedules.push({
                    ...payload,
                    createdFloor: Math.max(0, tip.msgIndex),
                    updatedFloor: Math.max(0, tip.msgIndex),
                });
            });
            refreshUiFromState(false);
            ui.showToast(isEdit ? '日程已更新' : '已添加新日程');
        },
        async onSaveStoryTime(storyTime) {
            const context = getContextSafe();
            await mutateTipSnapshot(context, (snap) => {
                snap.storyTime = storyTime;
            });
            refreshUiFromState(false);
            ui.showToast('当前剧情时间已更新');
        },
    });
}

/* ==========================================================================
   Bootstrap
   ========================================================================== */

async function initExtension() {
    if (initialized) return;
    const context = getContextSafe();
    if (!context) {
        console.warn('[st-fanshu-helper] SillyTavern context unavailable, retrying...');
        setTimeout(initExtension, 600);
        return;
    }
    initialized = true;

    const settings = getSettings();
    ui = createUiInstance();
    ui.mount(settings);

    try {
        await mountSettingsPanel();
    } catch (err) {
        console.error('[st-fanshu-helper] Failed to mount settings panel:', err);
    }

    // Bind native SillyTavern events (purely read-only, zero message DOM mutation)
    const { eventSource, event_types } = context;
    if (eventSource && event_types) {
        if (event_types.CHAT_CHANGED) eventSource.on(event_types.CHAT_CHANGED, onChatChanged);
        if (event_types.MESSAGE_RECEIVED) {
            eventSource.on(event_types.MESSAGE_RECEIVED, onMessageReceived);
        }
        if (event_types.MESSAGE_SWIPED) {
            eventSource.on(event_types.MESSAGE_SWIPED, onMessageSwiped);
        }
        if (event_types.MESSAGE_DELETED) {
            eventSource.on(event_types.MESSAGE_DELETED, onMessageDeleted);
        }
        if (event_types.MESSAGE_EDITED) {
            eventSource.on(event_types.MESSAGE_EDITED, onMessageEdited);
        }
        if (event_types.WORLDINFO_UPDATED) {
            eventSource.on(event_types.WORLDINFO_UPDATED, onLoreOrCharUpdated);
        }
        if (event_types.CHARACTER_EDITED) {
            eventSource.on(event_types.CHARACTER_EDITED, onLoreOrCharUpdated);
        }
    }

    // Initial load for whichever chat is already open
    await onChatChanged();
    console.log('[st-fanshu-helper] Loaded successfully.');
}

if (typeof window.jQuery === 'function') {
    window.jQuery(() => {
        initExtension();
    });
} else if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initExtension);
} else {
    initExtension();
}
