import { MODULE_NAME } from './constants.js';
import { deepClone, normalizeName } from './utils.js';

/**
 * Snapshot-based chat state manager.
 * Every floor + swipeId gets its own snapshot inside chatMetadata[MODULE_NAME],
 * so Swipe, Delete, Edit, and Branching automatically stay timeline-consistent.
 */

export function makeSnapshotKey(msgIndex, swipeId = 0) {
    return `${msgIndex}:${swipeId ?? 0}`;
}

export function createEmptySnapshot(msgIndex = -1, swipeId = 0) {
    return {
        msgIndex,
        swipeId,
        analyzedAt: 0,
        localScannedAt: 0,
        storyTime: '',
        schedules: [],
        characters: {},
        presentIds: [],
        rejectedIds: [],
    };
}

/**
 * Get current SillyTavern character scope key (for per-character ignored lorebook entries).
 * @param {object} context
 * @returns {string}
 */
export function getCharScopeKey(context) {
    if (!context) return '__global__';
    if (context.groupId) return `group:${context.groupId}`;
    const ch = context.characters?.[context.characterId];
    if (ch?.avatar) return `char:${ch.avatar}`;
    if (ch?.name) return `char:${ch.name}`;
    return '__global__';
}

/**
 * Ensure chatMetadata container exists on the current active chat.
 * Never caches chatMetadata globally.
 * @param {object} context
 * @returns {{ version: number, snapshots: Record<string, any> }}
 */
export function ensureChatStore(context) {
    if (!context || !context.chatMetadata) {
        return { version: 1, snapshots: {} };
    }
    if (
        !context.chatMetadata[MODULE_NAME] ||
        typeof context.chatMetadata[MODULE_NAME] !== 'object'
    ) {
        context.chatMetadata[MODULE_NAME] = {
            version: 1,
            snapshots: {},
        };
    }
    if (
        !context.chatMetadata[MODULE_NAME].snapshots ||
        typeof context.chatMetadata[MODULE_NAME].snapshots !== 'object'
    ) {
        context.chatMetadata[MODULE_NAME].snapshots = {};
    }
    return context.chatMetadata[MODULE_NAME];
}

/**
 * Get the active floor index and swipe_id at the tip of the current chat.
 * @param {object} context
 * @returns {{ msgIndex: number, swipeId: number, message: object|null }}
 */
export function getChatTip(context) {
    const chat = Array.isArray(context?.chat) ? context.chat : [];
    if (chat.length === 0) {
        return { msgIndex: -1, swipeId: 0, message: null };
    }
    const msgIndex = chat.length - 1;
    const message = chat[msgIndex];
    const swipeId = Number.isInteger(message?.swipe_id) ? message.swipe_id : 0;
    return { msgIndex, swipeId, message };
}

/**
 * Find the exact snapshot for (msgIndex, swipeId), if present.
 * @param {object} context
 * @param {number} msgIndex
 * @param {number} swipeId
 * @returns {object|null}
 */
export function getExactSnapshot(context, msgIndex, swipeId = 0) {
    if (msgIndex < 0) return null;
    const store = ensureChatStore(context);
    return store.snapshots[makeSnapshotKey(msgIndex, swipeId)] || null;
}

/**
 * Find the closest ancestor snapshot strictly BEFORE `beforeIndex` along the active chat's swipes.
 * Used as the clean parent state before analyzing `beforeIndex` (prevents swipe leakage).
 * @param {object} context
 * @param {number} beforeIndex
 * @returns {object} cloned snapshot (never mutates stored snapshot)
 */
export function getBaseSnapshotBefore(context, beforeIndex) {
    const chat = Array.isArray(context?.chat) ? context.chat : [];
    const store = ensureChatStore(context);

    for (let i = Math.min(beforeIndex - 1, chat.length - 1); i >= 0; i--) {
        const swipeId = Number.isInteger(chat[i]?.swipe_id) ? chat[i].swipe_id : 0;
        const snap = store.snapshots[makeSnapshotKey(i, swipeId)];
        if (snap) {
            return deepClone(snap);
        }
    }
    return createEmptySnapshot(-1, 0);
}

/**
 * Resolve the currently active snapshot at or before the current chat tip.
 * @param {object} context
 * @returns {object}
 */
export function getActiveSnapshot(context) {
    const chat = Array.isArray(context?.chat) ? context.chat : [];
    if (chat.length === 0) return createEmptySnapshot(-1, 0);
    const store = ensureChatStore(context);

    for (let i = chat.length - 1; i >= 0; i--) {
        const swipeId = Number.isInteger(chat[i]?.swipe_id) ? chat[i].swipe_id : 0;
        const snap = store.snapshots[makeSnapshotKey(i, swipeId)];
        if (snap) {
            return deepClone(snap);
        }
    }
    return createEmptySnapshot(-1, 0);
}

/**
 * Save a snapshot at (msgIndex, swipeId) and prune snapshots beyond current chat length.
 * @param {object} context
 * @param {object} snapshot
 * @returns {Promise<void>}
 */
export async function saveSnapshot(context, snapshot) {
    if (!context || !context.chatMetadata) return;
    const store = ensureChatStore(context);
    const key = makeSnapshotKey(snapshot.msgIndex, snapshot.swipeId);
    store.snapshots[key] = deepClone(snapshot);

    // Prune orphaned floor snapshots beyond current chat length (after deletions)
    const chatLen = Array.isArray(context.chat) ? context.chat.length : 0;
    for (const k of Object.keys(store.snapshots)) {
        const idx = parseInt(k.split(':')[0], 10);
        if (!Number.isNaN(idx) && idx >= chatLen) {
            delete store.snapshots[k];
        }
    }

    // Cap stored snapshot count to keep chatMetadata compact (retain latest 120 snapshots)
    const keys = Object.keys(store.snapshots);
    if (keys.length > 120) {
        keys.sort((a, b) => {
            const ai = parseInt(a.split(':')[0], 10);
            const bi = parseInt(b.split(':')[0], 10);
            return ai - bi;
        });
        const removeCount = keys.length - 120;
        for (let i = 0; i < removeCount; i++) {
            delete store.snapshots[keys[i]];
        }
    }

    if (typeof context.saveMetadata === 'function') {
        await context.saveMetadata();
    }
}

/**
 * Prune snapshots with floor >= chat.length (called on MESSAGE_DELETED).
 * @param {object} context
 * @returns {Promise<boolean>} true if anything was pruned
 */
export async function pruneOrphanedSnapshots(context) {
    if (!context || !context.chatMetadata) return false;
    const store = ensureChatStore(context);
    const chatLen = Array.isArray(context.chat) ? context.chat.length : 0;
    let changed = false;

    for (const k of Object.keys(store.snapshots)) {
        const idx = parseInt(k.split(':')[0], 10);
        if (!Number.isNaN(idx) && idx >= chatLen) {
            delete store.snapshots[k];
            changed = true;
        }
    }

    if (changed && typeof context.saveMetadata === 'function') {
        await context.saveMetadata();
    }
    return changed;
}

/**
 * Mutate the current tip snapshot via a callback and persist.
 * Used by manual UI actions (edit schedule, check off, edit/merge character, etc.).
 * @param {object} context
 * @param {(snap: object) => void} mutator
 * @returns {Promise<object>}
 */
export async function mutateTipSnapshot(context, mutator) {
    const tip = getChatTip(context);
    const base = getActiveSnapshot(context);
    base.msgIndex = tip.msgIndex;
    base.swipeId = tip.swipeId;
    mutator(base);
    if (tip.msgIndex >= 0) {
        await saveSnapshot(context, base);
    }
    return base;
}

/**
 * Merge a source character record (e.g. a mystery/dynamic NPC) into a target character record.
 * Also rewrites schedule participant names if needed.
 * @param {object} snapshot
 * @param {string} fromId
 * @param {string} intoId
 * @param {string} [extraAlias]
 * @returns {boolean}
 */
export function mergeCharacterRecords(snapshot, fromId, intoId, extraAlias = '') {
    if (!snapshot?.characters || !fromId || !intoId || fromId === intoId) return false;
    const src = snapshot.characters[fromId];
    const dst = snapshot.characters[intoId];
    if (!src || !dst) return false;

    // Merge aliases (including src.name and optional extraAlias)
    const aliasSet = new Set(dst.aliases || []);
    const dstNorm = normalizeName(dst.name);
    const addAlias = (a) => {
        const clean = String(a || '').trim();
        if (clean && normalizeName(clean) !== dstNorm) {
            aliasSet.add(clean);
        }
    };
    addAlias(src.name);
    addAlias(extraAlias);
    for (const a of src.aliases || []) addAlias(a);
    dst.aliases = Array.from(aliasSet);

    // Merge dynamic fields (preserve existing target values, fill empty ones from source)
    dst.dynamic = dst.dynamic || {};
    for (const [k, v] of Object.entries(src.dynamic || {})) {
        if (v && !dst.dynamic[k]) {
            dst.dynamic[k] = v;
        }
    }

    // Merge baseSummary if target lacks one
    if (!dst.baseSummary && src.baseSummary) {
        dst.baseSummary = src.baseSummary;
    }

    // Merge verified worldbook IDs
    const mergedLoreIds = Array.from(
        new Set([...(dst.verifiedLoreIds || []), ...(src.verifiedLoreIds || [])]),
    );
    if (mergedLoreIds.length) {
        dst.verifiedLoreIds = mergedLoreIds;
        dst.loreVerified = true;
    }

    // Merge floor stats & history chronologically
    dst.firstSeenFloor = Math.min(
        Number.isFinite(dst.firstSeenFloor) ? dst.firstSeenFloor : Infinity,
        Number.isFinite(src.firstSeenFloor) ? src.firstSeenFloor : Infinity,
    );
    if (!Number.isFinite(dst.firstSeenFloor)) dst.firstSeenFloor = 0;
    dst.lastSeenFloor = Math.max(dst.lastSeenFloor ?? -1, src.lastSeenFloor ?? -1);
    dst.seenCount = (dst.seenCount || 0) + (src.seenCount || 0);

    const combinedHistory = [...(dst.history || []), ...(src.history || [])];
    combinedHistory.sort((a, b) => (a.floor ?? 0) - (b.floor ?? 0));
    dst.history = combinedHistory;

    // Update presentIds
    if (Array.isArray(snapshot.presentIds)) {
        if (snapshot.presentIds.includes(fromId) && !snapshot.presentIds.includes(intoId)) {
            snapshot.presentIds.push(intoId);
        }
        snapshot.presentIds = snapshot.presentIds.filter((id) => id !== fromId);
    }

    // Remap schedule participants pointing to src.name -> dst.name
    const srcNorm = normalizeName(src.name);
    for (const sch of snapshot.schedules || []) {
        if (Array.isArray(sch.participants)) {
            sch.participants = Array.from(
                new Set(
                    sch.participants.map((p) => (normalizeName(p) === srcNorm ? dst.name : p)),
                ),
            );
        }
    }

    delete snapshot.characters[fromId];
    return true;
}
