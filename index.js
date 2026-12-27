import {
    EXTENSION_PROMPT_KEY,
    MODULE_NAME,
    SCHEDULE_STATUS,
    mergeSettings,
} from './src/constants.js';
import { cleanMessageText, validateStoryMessageForScan } from './src/utils.js';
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
    getVerifiedLoreEntriesForCharacter,
    scanTextLocally,
    touchLoreCharacterInSnapshot,
} from './src/lorebook.js';
import {
    applyLoreVerificationDecisions,
    applyStage1Result,
    buildScheduleInjectionText,
    fetchCustomModels,
    getConnectionProfiles,
    isSecondaryApiReady,
    runStage1TextAnalysis,
    runStage2LoreVerification,
    synthesizeCharacterProfile,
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
let generationAborted = false;
let generationAbortedAt = 0;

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

/**
 * Determine whether automatic scanning & secondary API execution is currently active
 * (respects plugin enabled flag, global pause switch, and per-character switch).
 * @param {object} context
 * @param {object} settings
 * @returns {{ active: boolean, reason: string }}
 */
function isAutoRunActive(context, settings) {
    if (!settings?.enabled) return { active: false, reason: '插件已禁用' };
    if (settings.paused) return { active: false, reason: '全局已暂停' };
    const scope = getCharScopeKey(context);
    if (scope && settings.disabledChars?.[scope]) {
        return { active: false, reason: '本卡已关闭' };
    }
    return { active: true, reason: '' };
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
    const runState = isAutoRunActive(context, settings);

    if (!runState.active || !settings.injectScheduleToMain) {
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
    ui.setData({
        snapshot,
        loreIndex,
        ignoredIds,
        userName: context.name1 || '',
        charScopeKey: getCharScopeKey(context),
        markUnread,
    });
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
 * Full 2-Stage Floor Pipeline (v2.0.0):
 *  - If Secondary API is NOT ready: falls back to clean offline local scan.
 *  - If Secondary API IS ready:
 *      Stage 1: Read story prose ONLY -> extract ALL character names + User schedules + floor dynamic stats.
 *      Stage 2: For any unverified character, broad-search ALL worldbooks & run AI Quality-Check
 *               (inspecting word count & content fit) -> approved entries copied verbatim; else chat summary!
 */
async function analyzeFloor(targetIndex, swipeId, { forceApi = false } = {}) {
    const context = getContextSafe();
    const settings = getSettings();
    if (!context || !settings.enabled) return;

    const runState = isAutoRunActive(context, settings);
    if (!forceApi && !runState.active) {
        ui?.setStatus('idle', runState.reason, null);
        return;
    }

    const chat = Array.isArray(context.chat) ? context.chat : [];
    if (targetIndex < 0 || targetIndex >= chat.length) {
        ui?.setStatus('idle', '暂无对话', null);
        return;
    }

    const targetMsg = chat[targetIndex];
    const msgCheck = validateStoryMessageForScan(targetMsg, {
        stripTagsRegex: settings.stripTagsRegex,
        minChars: settings.minValidOutputChars ?? 15,
    });

    if (!forceApi && settings.skipFailedOutput !== false && !msgCheck.valid) {
        // Main output failed / empty / error / truncated: DO NOT scan, DO NOT call secondary API, DO NOT overwrite snapshots!
        ui?.setStatus('idle', `已跳过：${msgCheck.shortReason}`, null);
        return;
    }
    if (forceApi && msgCheck.effectiveLength === 0) {
        ui?.showToast(`本楼无有效正文（${msgCheck.shortReason}），已跳过分析`);
        ui?.setStatus('idle', `已跳过：${msgCheck.shortReason}`, null);
        return;
    }

    const startChatId = getChatIdentity(context);
    abortInFlightAnalysis();
    const myToken = runToken;

    if (!loreIndex) {
        await rebuildLoreIndex();
    }

    const readiness = isSecondaryApiReady(context, settings);
    if (!readiness.ready || (!settings.autoAnalyze && !forceApi)) {
        if (settings.autoLocalScan || forceApi) {
            await performLocalScan(context, targetIndex, swipeId, { markUnread: true });
        }
        if (forceApi && !readiness.ready) {
            ui?.setStatus('error', '未配置副API', {
                kind: 'warn',
                text: `${readiness.reason}。目前仅运行本地扫描；请点右上角 ⚙️ 配置副 API 开启「正文抓人名 + AI世界书质检 + 日程提取」。`,
            });
        } else {
            ui?.setStatus('idle', `本地扫描 #${targetIndex + 1}楼`, null);
        }
        return;
    }

    const controller = new AbortController();
    activeAbortController = controller;
    ui?.setStatus('loading', `① 解析正文 #${targetIndex + 1}楼...`, null);

    try {
        const baseSnapshot = getBaseSnapshotBefore(context, targetIndex);
        const ignoredIds = getIgnoredIdsForCurrentChar(context, settings);

        // STAGE 1: Pure story-text analysis (names + schedules + floor dynamic stats)
        const { parsed } = await runStage1TextAnalysis({
            context,
            settings,
            baseSnapshot,
            loreIndex,
            targetIndex,
            signal: controller.signal,
        });

        let latestContext = getContextSafe();
        if (myToken !== runToken || getChatIdentity(latestContext) !== startChatId) {
            return;
        }

        const stage1 = applyStage1Result({
            baseSnapshot,
            parsed,
            targetIndex,
            swipeId,
            ignoredIds,
            allowAutoCreateNpc: settings.allowAutoCreateNpc !== false,
        });

        let finalSnap = stage1.snapshot;
        await saveSnapshot(latestContext, finalSnap);
        refreshUiFromState(false);

        // STAGE 2: Broad Worldbook Search + AI Quality-Checker for newly encountered/unverified characters
        let verifiedWbCount = 0;
        if (stage1.charsNeedingLoreCheck.length > 0) {
            ui?.setStatus(
                'loading',
                `② 质检世界书 (${stage1.charsNeedingLoreCheck.length}人)...`,
                null,
            );
            const decisionMap = await runStage2LoreVerification({
                context: latestContext,
                settings,
                snapshot: finalSnap,
                charIds: stage1.charsNeedingLoreCheck,
                loreIndex,
                ignoredIds,
                signal: controller.signal,
            });

            latestContext = getContextSafe();
            if (myToken !== runToken || getChatIdentity(latestContext) !== startChatId) {
                return;
            }

            const stage2 = applyLoreVerificationDecisions({
                snapshot: finalSnap,
                decisionMap,
                loreIndex,
                allowAutoCreateNpc: settings.allowAutoCreateNpc !== false,
            });
            finalSnap = stage2.snapshot;
            verifiedWbCount = stage2.matchedWorldbookCount;
            await saveSnapshot(latestContext, finalSnap);
        }

        const hasNotableUpdates =
            stage1.stats.addedSchedules > 0 ||
            stage1.stats.updatedSchedules > 0 ||
            stage1.stats.newChars > 0 ||
            stage1.stats.deltas > 0;

        refreshUiFromState(hasNotableUpdates);

        const summaryParts = [];
        if (stage1.stats.addedSchedules) summaryParts.push(`+${stage1.stats.addedSchedules}日程`);
        if (verifiedWbCount) summaryParts.push(`匹配${verifiedWbCount}世界书`);
        else if (stage1.stats.newChars) summaryParts.push(`+${stage1.stats.newChars}人物`);
        if (stage1.stats.deltas) summaryParts.push(`${stage1.stats.deltas}动态`);
        const suffix = summaryParts.length ? ` (${summaryParts.join('/')})` : '';
        ui?.setStatus('ok', `已同步 #${targetIndex + 1}楼${suffix}`, null);
    } catch (err) {
        if (myToken !== runToken) return;
        const msg = err?.message || String(err);
        console.warn('[st-fanshu-helper] Secondary API error:', err);
        ui?.setStatus('error', '副API失败', {
            kind: 'error',
            text: `副 API 分析失败：${msg}（可稍后点右上角 🔄 重试）`,
        });
    } finally {
        if (activeAbortController === controller) {
            activeAbortController = null;
        }
    }
}

/**
 * Re-run Stage 2 (Broad Worldbook Search + AI Quality-Checker) for one character.
 * Keeps all floor dynamic stats & history intact.
 */
async function reverifySingleCharacterLore(charId, { silent = false } = {}) {
    const context = getContextSafe();
    const settings = getSettings();
    if (!context) return false;

    const readiness = isSecondaryApiReady(context, settings);
    if (!readiness.ready) {
        if (!silent) ui?.showToast(`请先点右上角 ⚙️ 配置副 API：${readiness.reason}`);
        return false;
    }

    await rebuildLoreIndex();
    const snap = getActiveSnapshot(context);
    const rec = snap.characters?.[charId];
    if (!rec) {
        if (!silent) ui?.showToast('未找到该人物档案');
        return false;
    }

    const ignoredIds = getIgnoredIdsForCurrentChar(context, settings);
    ui?.setCharRefreshing(charId, true);
    try {
        const decisionMap = await runStage2LoreVerification({
            context,
            settings,
            snapshot: snap,
            charIds: [charId],
            loreIndex,
            ignoredIds,
        });
        const decision = decisionMap.get(charId);
        const applied = applyLoreVerificationDecisions({
            snapshot: snap,
            decisionMap,
            loreIndex,
            allowAutoCreateNpc: true,
        });
        const tip = getChatTip(context);
        applied.snapshot.msgIndex = Math.max(0, tip.msgIndex);
        applied.snapshot.swipeId = tip.swipeId;
        await saveSnapshot(context, applied.snapshot);
        refreshUiFromState(false);

        if (!silent) {
            const cnt = decision?.validIds?.length || 0;
            ui?.showToast(
                cnt > 0
                    ? `质检完成：为「${rec.name}」匹配到 ${cnt} 条有效世界书原文`
                    : `质检完成：世界书中未找到「${rec.name}」的有效设定，保留聊天记录档案`,
            );
        }
        return true;
    } catch (err) {
        console.warn('[st-fanshu-helper] Reverify lore failed:', err);
        if (!silent) ui?.showToast(`重检失败：${err?.message || err}`);
        return false;
    } finally {
        ui?.setCharRefreshing(charId, false);
    }
}

/**
 * Optional: synthesize 5-section structured summary from a character's AI-verified worldbook entries.
 */
async function structurizeSingleCharacter(charId) {
    const context = getContextSafe();
    const settings = getSettings();
    if (!context) return false;

    const readiness = isSecondaryApiReady(context, settings);
    if (!readiness.ready) {
        ui?.showToast(`请先点右上角 ⚙️ 配置副 API：${readiness.reason}`);
        return false;
    }

    if (!loreIndex) await rebuildLoreIndex();
    const snap = getActiveSnapshot(context);
    const loreEntry = loreIndex?.byId?.[charId];
    const rec =
        snap.characters?.[charId] ||
        (loreEntry
            ? {
                  id: loreEntry.id,
                  name: loreEntry.name,
                  aliases: [],
                  source: loreEntry.source,
                  loreVerified: false,
                  verifiedLoreIds: [loreEntry.id],
                  baseSummary: '',
              }
            : null);
    if (!rec) return false;

    const verifiedEntries = getVerifiedLoreEntriesForCharacter(rec, loreIndex);
    if (!verifiedEntries.length && !rec.baseSummary) {
        ui?.showToast(`「${rec.name}」暂无可整理的世界书或聊天设定`);
        return false;
    }

    ui?.setCharRefreshing(charId, true);
    try {
        const profile = await synthesizeCharacterProfile({
            context,
            settings,
            character: rec,
            relatedEntries: verifiedEntries,
        });
        const tip = getChatTip(context);
        await mutateTipSnapshot(context, (curSnap) => {
            curSnap.characters = curSnap.characters || {};
            if (!curSnap.characters[charId] && loreEntry) {
                touchLoreCharacterInSnapshot(curSnap, loreEntry, Math.max(0, tip.msgIndex));
            }
            if (curSnap.characters[charId]) {
                curSnap.characters[charId].structuredProfile = profile;
            }
        });
        refreshUiFromState(false);
        ui?.showToast(`已整理「${rec.name}」分栏摘要`);
        return true;
    } catch (err) {
        console.warn('[st-fanshu-helper] Structurize failed:', err);
        ui?.showToast(`整理失败：${err?.message || err}`);
        return false;
    } finally {
        ui?.setCharRefreshing(charId, false);
    }
}

/**
 * Batch re-run Stage 2 AI Worldbook Quality-Check for all tracked characters in current chat.
 */
async function reverifyAllTrackedCharacters() {
    const context = getContextSafe();
    const settings = getSettings();
    if (!context) return;

    const readiness = isSecondaryApiReady(context, settings);
    if (!readiness.ready) {
        ui?.showToast(`请先点右上角 ⚙️ 配置副 API：${readiness.reason}`);
        return;
    }

    await rebuildLoreIndex();
    const snap = getActiveSnapshot(context);
    const visibleChars = ui?.getVisibleTrackedCharacters?.() || [];
    if (!visibleChars.length) {
        ui?.showToast('当前没有已记录的人物，请点右上角 🔄 分析当前楼层');
        return;
    }

    const ignoredIds = getIgnoredIdsForCurrentChar(context, settings);
    ui?.setStatus('loading', `AI重检世界书 (${visibleChars.length}人)...`, null);
    try {
        const decisionMap = await runStage2LoreVerification({
            context,
            settings,
            snapshot: snap,
            charIds: visibleChars.map((c) => c.id),
            loreIndex,
            ignoredIds,
        });
        const applied = applyLoreVerificationDecisions({
            snapshot: snap,
            decisionMap,
            loreIndex,
            allowAutoCreateNpc: true,
        });
        const tip = getChatTip(context);
        applied.snapshot.msgIndex = Math.max(0, tip.msgIndex);
        applied.snapshot.swipeId = tip.swipeId;
        await saveSnapshot(context, applied.snapshot);
        refreshUiFromState(false);
        ui?.setStatus(
            'ok',
            `质检完成：${applied.matchedWorldbookCount}/${visibleChars.length}人命中世界书`,
            null,
        );
        ui?.showToast(
            `全部重检完成：${applied.matchedWorldbookCount} 人匹配到有效世界书，其余保留聊天记录档案`,
        );
    } catch (err) {
        console.warn('[st-fanshu-helper] Batch reverify failed:', err);
        ui?.setStatus('error', '重检世界书失败', {
            kind: 'error',
            text: `重检世界书失败：${err?.message || err}`,
        });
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

function onGenerationStarted() {
    generationAborted = false;
    generationAbortedAt = 0;
}

function onGenerationStopped() {
    generationAborted = true;
    generationAbortedAt = Date.now();
    abortInFlightAnalysis();
}

async function onChatChanged() {
    abortInFlightAnalysis();
    generationAborted = false;
    generationAbortedAt = 0;

    const context = getContextSafe();
    const settings = getSettings();
    if (!context) return;

    await rebuildLoreIndex();
    const tip = findLatestAnalyzableFloor(context);
    const existingSnap = tip.msgIndex >= 0 ? getExactSnapshot(context, tip.msgIndex, tip.swipeId) : null;
    const runState = isAutoRunActive(context, settings);

    if (!runState.active) {
        refreshUiFromState(false);
        ui?.setStatus('idle', runState.reason, null);
        return;
    }

    if (!existingSnap && tip.msgIndex >= 0 && settings.autoLocalScan) {
        const msgCheck =
            settings.skipFailedOutput !== false
                ? validateStoryMessageForScan(tip.message, {
                      stripTagsRegex: settings.stripTagsRegex,
                      minChars: settings.minValidOutputChars ?? 15,
                  })
                : { valid: true };
        if (msgCheck.valid) {
            await performLocalScan(context, tip.msgIndex, tip.swipeId, { markUnread: false });
            ui?.setStatus('idle', `本地扫描 #${tip.msgIndex + 1}楼`, null);
        } else {
            refreshUiFromState(false);
            ui?.setStatus('idle', `已跳过：${msgCheck.shortReason}`, null);
        }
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

    const runState = isAutoRunActive(context, settings);
    if (!runState.active) {
        ui?.setStatus('idle', runState.reason, null);
        return;
    }

    if (settings.skipFailedOutput !== false && generationAborted && Date.now() - generationAbortedAt < 15000) {
        generationAborted = false;
        generationAbortedAt = 0;
        ui?.setStatus('idle', '已跳过：生成已中止', null);
        return;
    }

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
    const runState = isAutoRunActive(context, settings);

    if (cached && (cached.analyzedAt || !settings.autoAnalyze || !runState.active)) {
        // Instant zero-cost timeline restore for previously analyzed swipe!
        abortInFlightAnalysis();
        refreshUiFromState(false);
        ui?.setStatus(
            cached.analyzedAt ? 'ok' : 'idle',
            runState.active
                ? `已切换至 #${targetIndex + 1}楼 (分支${swipeId + 1})`
                : runState.reason,
            null,
        );
        return;
    }

    if (!runState.active) {
        abortInFlightAnalysis();
        refreshUiFromState(false);
        ui?.setStatus('idle', runState.reason, null);
        return;
    }

    if (settings.skipFailedOutput !== false && generationAborted && Date.now() - generationAbortedAt < 15000) {
        generationAborted = false;
        generationAbortedAt = 0;
        refreshUiFromState(false);
        ui?.setStatus('idle', '已跳过：生成已中止', null);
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
    const runState = isAutoRunActive(context, getSettings());
    const snap = getActiveSnapshot(context);
    ui?.setStatus(
        'idle',
        !runState.active
            ? runState.reason
            : snap.msgIndex >= 0
              ? `已回溯至 #${snap.msgIndex + 1}楼`
              : '就绪',
        null,
    );
}

async function onMessageEdited(messageId) {
    const context = getContextSafe();
    const settings = getSettings();
    const runState = isAutoRunActive(context, settings);
    if (!context || !runState.active || !settings.autoLocalScan) return;

    const tip = getChatTip(context);
    const targetIndex = Number.isInteger(messageId) ? messageId : tip.msgIndex;
    if (targetIndex !== tip.msgIndex) return;

    if (settings.skipFailedOutput !== false) {
        const msgCheck = validateStoryMessageForScan(tip.message, {
            stripTagsRegex: settings.stripTagsRegex,
            minChars: settings.minValidOutputChars ?? 15,
        });
        if (!msgCheck.valid) {
            ui?.setStatus('idle', `已跳过：${msgCheck.shortReason}`, null);
            return;
        }
    }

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
    setChecked('stsc_active_run', !s.paused);
    setChecked('stsc_skip_failed', s.skipFailedOutput !== false);
    setValue('stsc_min_valid_chars', s.minValidOutputChars ?? 15);
    setChecked('stsc_auto_local_scan', s.autoLocalScan);
    setChecked('stsc_auto_analyze', s.autoAnalyze);
    setChecked('stsc_allow_auto_npc', s.allowAutoCreateNpc);
    setChecked('stsc_track_changes', s.trackCharacterChanges);
    setChecked('stsc_smart_filter', s.smartFilterNonChar !== false);
    setChecked('stsc_auto_structurize', s.autoStructurizeLore === true);
    setValue('stsc_profile_view', s.charProfileView || 'raw');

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

const SETTINGS_PANEL_HTML = `
<div class="stsc-settings">
    <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
            <b>🍠 番薯小助手 · 日程与人物手账 (v2.1.0)</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
            <div class="stsc-settings-group">
                <div class="stsc-settings-subtitle">基础开关（完全零侵入正文）</div>
                <label class="checkbox_label" for="stsc_enabled">
                    <input id="stsc_enabled" type="checkbox" />
                    <span>显示 🍠 悬浮球并启用插件</span>
                </label>
                <label class="checkbox_label" for="stsc_active_run">
                    <input id="stsc_active_run" type="checkbox" />
                    <span>总开关：自动运行扫描与副 API（关闭时保留悬浮球但完全静默，悬浮窗顶部可一键切换）</span>
                </label>
                <label class="checkbox_label" for="stsc_skip_failed">
                    <input id="stsc_skip_failed" type="checkbox" />
                    <span>正文输出失败 / 中断 / 报错 / 无有效内容时，自动跳过扫描与副 API 调用</span>
                </label>
                <div class="stsc-settings-field">
                    <label for="stsc_min_valid_chars">有效正文最短字数门槛（剥离思考块/状态栏后低于此字数视为输出失败，0 为不限）</label>
                    <input id="stsc_min_valid_chars" type="number" min="0" max="500" step="1" class="text_pole" />
                </div>
                <label class="checkbox_label" for="stsc_auto_local_scan">
                    <input id="stsc_auto_local_scan" type="checkbox" />
                    <span>正文输出后自动本地扫描世界书（零延迟、零消耗）</span>
                </label>
                <label class="checkbox_label" for="stsc_auto_analyze">
                    <input id="stsc_auto_analyze" type="checkbox" />
                    <span>正文输出后自动调用副 API 提取日程与人物演化</span>
                </label>
                <label class="checkbox_label" for="stsc_allow_auto_npc">
                    <input id="stsc_allow_auto_npc" type="checkbox" />
                    <span>允许副 API 为正文/玩家自创的非世界书重要角色自动建档</span>
                </label>
                <label class="checkbox_label" for="stsc_track_changes">
                    <input id="stsc_track_changes" type="checkbox" />
                    <span>允许副 API 追踪角色外貌/身份/年龄/关系/状态等剧情变化</span>
                </label>
                <label class="checkbox_label" for="stsc_smart_filter">
                    <input id="stsc_smart_filter" type="checkbox" />
                    <span>智能过滤非人物世界书（自动排除重要角色总表/心理分析/好感阶段/规则/场景等）</span>
                </label>
                <label class="checkbox_label" for="stsc_auto_structurize">
                    <input id="stsc_auto_structurize" type="checkbox" />
                    <span>新人物出场时自动整理世界书档案（身世 / 背景 / 关系分栏视图）</span>
                </label>
                <div class="stsc-settings-field">
                    <label for="stsc_profile_view">默认人物介绍展示方式</label>
                    <select id="stsc_profile_view" class="text_pole">
                        <option value="raw">📄 世界书原文（AI 质检通过后原样搬运排版）</option>
                        <option value="structured">✨ 整理版分栏（身世 / 背景 / 关系提炼视图）</option>
                    </select>
                </div>
            </div>

            <div class="stsc-settings-group">
                <div class="stsc-settings-subtitle">副 API 配置（不消耗昂贵的主 API 额度）</div>
                <div class="stsc-settings-field">
                    <label for="stsc_api_mode">副 API 接入方式</label>
                    <select id="stsc_api_mode" class="text_pole">
                        <option value="custom">独立 OpenAI 兼容接口（Base URL + Key + 模型）</option>
                        <option value="profile">复用酒馆 Connection Manager 连接配置（免跨域）</option>
                    </select>
                </div>

                <div id="stsc_custom_api_block">
                    <div class="stsc-settings-field">
                        <label for="stsc_base_url">接口地址（Base URL）</label>
                        <input id="stsc_base_url" type="text" class="text_pole" placeholder="例如：https://api.deepseek.com/v1 或中转地址" />
                        <div class="stsc-settings-hint">支持自动补全 /v1/chat/completions；如浏览器提示 CORS 跨域，请改用“酒馆连接配置 Profile”模式。</div>
                    </div>
                    <div class="stsc-settings-field">
                        <label for="stsc_api_key">API Key</label>
                        <input id="stsc_api_key" type="password" class="text_pole" placeholder="sk-..." autocomplete="off" />
                    </div>
                    <div class="stsc-settings-field">
                        <label for="stsc_model">副模型名称（Model）</label>
                        <div class="stsc-settings-row" style="margin:0;">
                            <input id="stsc_model" type="text" class="text_pole" placeholder="例如：deepseek-chat / gemini-2.5-flash" style="flex:1;min-width:120px;" />
                            <button id="stsc_fetch_models" type="button" class="menu_button" style="width:auto;">拉取模型</button>
                            <button id="stsc_toggle_models" type="button" class="menu_button" style="width:auto;display:none;">选模型</button>
                        </div>
                        <div id="stsc_model_picker" class="stsc-model-picker" style="display:none;">
                            <div class="stsc-model-picker-head">
                                <input id="stsc_model_filter" type="text" class="stsc-model-filter" placeholder="输入关键词筛选（如 flash / deepseek / mini）..." />
                                <button id="stsc_close_picker" type="button" class="stsc-model-close">收起</button>
                            </div>
                            <div id="stsc_model_list" class="stsc-model-list"></div>
                        </div>
                    </div>
                    <div class="stsc-settings-row">
                        <div class="stsc-settings-field" style="flex:1;min-width:110px;">
                            <label for="stsc_temperature">温度（Temperature）</label>
                            <input id="stsc_temperature" type="number" step="0.05" min="0" max="1" class="text_pole" />
                        </div>
                        <div class="stsc-settings-field" style="flex:1;min-width:110px;">
                            <label for="stsc_max_tokens">最大输出 Token</label>
                            <input id="stsc_max_tokens" type="number" step="100" min="400" max="8192" class="text_pole" />
                        </div>
                    </div>
                </div>

                <div id="stsc_profile_api_block" style="display:none;">
                    <div class="stsc-settings-field">
                        <label for="stsc_profile_id">选择酒馆连接配置（Connection Profile）</label>
                        <div class="stsc-settings-row" style="margin:0;">
                            <select id="stsc_profile_id" class="text_pole" style="flex:1;"></select>
                            <button id="stsc_refresh_profiles" type="button" class="menu_button" style="width:auto;">刷新</button>
                        </div>
                        <div class="stsc-settings-hint">先在酒馆「Connection Manager」新建一个平价副模型配置，再在这里选中即可通过酒馆后端代理转发。</div>
                    </div>
                </div>

                <div class="stsc-settings-row">
                    <button id="stsc_test_api" type="button" class="menu_button" style="width:auto;">测试副 API 连接</button>
                </div>
                <div id="stsc_test_result" class="stsc-test-result"></div>
            </div>

            <div class="stsc-settings-group">
                <div class="stsc-settings-subtitle">小悬浮窗设置</div>
                <div class="stsc-settings-field">
                    <label for="stsc_window_width">小悬浮窗最大宽度（px，手机端自动适配屏幕宽度）</label>
                    <input id="stsc_window_width" type="number" min="320" max="640" step="10" class="text_pole" />
                </div>
                <label class="checkbox_label" for="stsc_show_badge">
                    <input id="stsc_show_badge" type="checkbox" />
                    <span>在 🍠 悬浮球上显示待办日程/出场人数角标</span>
                </label>
                <div class="stsc-settings-row">
                    <button id="stsc_btn_open_window" type="button" class="menu_button" style="width:auto;">打开小悬浮窗</button>
                    <button id="stsc_btn_reset_fab" type="button" class="menu_button" style="width:auto;">重置悬浮球位置</button>
                </div>
                <div class="stsc-settings-hint">提示：按住 🍠 悬浮球可自由拖动到屏幕任意位置，轻点即可打开/关闭小悬浮窗。</div>
            </div>

            <div class="stsc-settings-group">
                <div class="stsc-settings-subtitle">扫描与过滤规则（适配各类第三方角色卡）</div>
                <div class="stsc-settings-field">
                    <label for="stsc_context_turns">传给副 API 的前文衔接条数（用于跨轮邀约判定）</label>
                    <input id="stsc_context_turns" type="number" min="1" max="4" step="1" class="text_pole" />
                </div>
                <div class="stsc-settings-field">
                    <label for="stsc_lore_exclude">世界书排除正则（匹配备注名，过滤非人物规则条目）</label>
                    <input id="stsc_lore_exclude" type="text" class="text_pole" />
                </div>
                <div class="stsc-settings-field">
                    <label for="stsc_lore_include">世界书仅包含正则（可选，留空表示扫描全部）</label>
                    <input id="stsc_lore_include" type="text" class="text_pole" placeholder="留空默认扫描全部世界书条目" />
                </div>
                <div class="stsc-settings-field">
                    <label for="stsc_spoiler_patterns">防剧透折叠正则（命中的隐藏设定段默认折叠）</label>
                    <textarea id="stsc_spoiler_patterns" rows="2" class="text_pole"></textarea>
                </div>
                <div class="stsc-settings-field">
                    <label for="stsc_strip_tags">正文清洗正则（内存中剔除思考块、状态栏、样式标签）</label>
                    <textarea id="stsc_strip_tags" rows="2" class="text_pole"></textarea>
                </div>
            </div>

            <div class="stsc-settings-group">
                <div class="stsc-settings-subtitle">可选：将临近日程反注给主模型（默认关闭）</div>
                <label class="checkbox_label" for="stsc_inject_main">
                    <input id="stsc_inject_main" type="checkbox" />
                    <span>发消息前把未完成 User 日程精简注入主模型（防 AI 忘事）</span>
                </label>
                <div class="stsc-settings-field">
                    <label for="stsc_inject_depth">注入深度（Depth，仅开启上方开关后生效）</label>
                    <input id="stsc_inject_depth" type="number" min="0" max="10" step="1" class="text_pole" />
                </div>
                <div class="stsc-settings-hint">默认关闭时，插件完全不向主 API 注入任何字符（0 主模型 Token 消耗）。</div>
            </div>

            <div class="stsc-settings-row">
                <button id="stsc_btn_reanalyze" type="button" class="menu_button" style="width:auto;">立即分析本楼</button>
                <button id="stsc_btn_refresh_lore" type="button" class="menu_button" style="width:auto;">刷新世界书索引</button>
                <button id="stsc_btn_clear_chat" type="button" class="menu_button" style="width:auto;">清空本聊天快照</button>
            </div>
        </div>
    </div>
</div>
`;

async function mountSettingsPanel() {
    const container =
        document.getElementById('extensions_settings2') ||
        document.getElementById('extensions_settings');
    if (!container) return;

    // Remove any stale mounted instance and mount inline template directly (immune to settings.html HTTP cache)
    container.querySelector('.stsc-settings')?.remove();
    const wrapper = document.createElement('div');
    wrapper.innerHTML = SETTINGS_PANEL_HTML.trim();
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
        if (!s.enabled) abortInFlightAnalysis();
        ui?.applySettings(s);
        syncMainPromptInjection(getContextSafe(), getActiveSnapshot(getContextSafe()));
    });
    document.getElementById('stsc_active_run')?.addEventListener('change', (e) => {
        const s = getSettings();
        s.paused = !e.target.checked;
        if (s.paused) abortInFlightAnalysis();
        persistSettings();
        ui?.applySettings(s);
        refreshUiFromState(false);
        const runState = isAutoRunActive(getContextSafe(), s);
        ui?.setStatus('idle', runState.active ? '就绪' : runState.reason, null);
    });
    bindCheckbox('stsc_skip_failed', 'skipFailedOutput');
    bindInput('stsc_min_valid_chars', (s, v) => {
        const n = parseInt(v, 10);
        if (!Number.isNaN(n)) s.minValidOutputChars = Math.max(0, Math.min(500, n));
    });
    bindCheckbox('stsc_auto_local_scan', 'autoLocalScan');
    bindCheckbox('stsc_auto_analyze', 'autoAnalyze');
    bindCheckbox('stsc_allow_auto_npc', 'allowAutoCreateNpc');
    bindCheckbox('stsc_track_changes', 'trackCharacterChanges');
    bindCheckbox('stsc_smart_filter', 'smartFilterNonChar', async () => {
        await rebuildLoreIndex();
        refreshUiFromState(false);
    });
    bindCheckbox('stsc_auto_structurize', 'autoStructurizeLore');
    bindInput(
        'stsc_profile_view',
        (s, v) => (s.charProfileView = v === 'raw' ? 'raw' : 'structured'),
        () => refreshUiFromState(false),
    );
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
            persistSettings();
            if (filterEl) filterEl.value = '';
            syncSettingsControlsFromState();
            if (pickerEl && models.length) {
                pickerEl.style.display = 'block';
                pickerEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            }
            showTestMsg(
                true,
                models.length
                    ? `拉取成功，共 ${models.length} 个模型！请直接在下方列表搜索并点击选择`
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
        onToggleGlobalPause() {
            const context = getContextSafe();
            const s = getSettings();
            s.paused = !s.paused;
            if (s.paused) abortInFlightAnalysis();
            persistSettings();
            syncSettingsControlsFromState();
            ui.applySettings(s);
            refreshUiFromState(false);
            const runState = isAutoRunActive(context, s);
            ui.setStatus('idle', runState.active ? '已恢复运行' : runState.reason, null);
            ui.showToast(
                s.paused
                    ? '总开关已暂停：后续不会扫描正文或调用副 API'
                    : '总开关已开启：恢复自动扫描与记录',
            );
        },
        onToggleCharPause() {
            const context = getContextSafe();
            const s = getSettings();
            const scope = getCharScopeKey(context);
            s.disabledChars = s.disabledChars && typeof s.disabledChars === 'object' ? s.disabledChars : {};
            const nowDisabled = !s.disabledChars[scope];
            if (nowDisabled) {
                s.disabledChars[scope] = true;
                abortInFlightAnalysis();
            } else {
                delete s.disabledChars[scope];
            }
            persistSettings();
            ui.applySettings(s);
            refreshUiFromState(false);
            const runState = isAutoRunActive(context, s);
            ui.setStatus('idle', runState.active ? '本卡已开启' : runState.reason, null);
            ui.showToast(
                nowDisabled
                    ? '已关闭本角色卡的自动扫描与副 API 调用'
                    : '已为本角色卡重新开启自动运行',
            );
        },
        onOpenSettings() {
            const s = getSettings();
            ui.openApiConfigModal({
                settings: s,
                profiles: getConnectionProfiles(getContextSafe()),
            });
        },
        onOpenFullSettings() {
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
        async onFetchModelsFromModal(customApiPatch) {
            const s = getSettings();
            s.customApi.baseUrl = customApiPatch.baseUrl;
            s.customApi.apiKey = customApiPatch.apiKey;
            persistSettings();
            const models = await fetchCustomModels(s.customApi);
            s.customApi.cachedModels = models.slice(0, 500);
            persistSettings();
            syncSettingsControlsFromState();
            return s.customApi.cachedModels;
        },
        async onTestApiFromModal(apiConfig) {
            const s = getSettings();
            s.apiMode = apiConfig.apiMode;
            s.profileId = apiConfig.profileId;
            s.customApi.baseUrl = apiConfig.baseUrl;
            s.customApi.apiKey = apiConfig.apiKey;
            s.customApi.model = apiConfig.model;
            persistSettings();
            syncSettingsControlsFromState();
            return await testSecondaryApiConnection(getContextSafe(), s);
        },
        onSaveApiConfig(apiConfig) {
            const s = getSettings();
            s.apiMode = apiConfig.apiMode;
            s.profileId = apiConfig.profileId;
            s.customApi.baseUrl = apiConfig.baseUrl;
            s.customApi.apiKey = apiConfig.apiKey;
            s.customApi.model = apiConfig.model;
            persistSettings();
            syncSettingsControlsFromState();
            ui.applySettings(s);
            ui.showToast('副 API 配置已保存');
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
        async onReverifyCharacterLore(charId) {
            await reverifySingleCharacterLore(charId, { silent: false });
        },
        async onStructurizeCharacter(charId) {
            await structurizeSingleCharacter(charId);
        },
        async onRefreshAllProfiles() {
            await reverifyAllTrackedCharacters();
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
        if (event_types.GENERATION_STARTED) {
            eventSource.on(event_types.GENERATION_STARTED, onGenerationStarted);
        }
        if (event_types.GENERATION_STOPPED) {
            eventSource.on(event_types.GENERATION_STOPPED, onGenerationStopped);
        }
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
