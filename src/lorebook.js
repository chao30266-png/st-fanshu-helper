import {
    deriveDisplayName,
    isValidMatchKeyword,
    normalizeName,
    safeCompileRegex,
} from './utils.js';
import { getCharScopeKey } from './state.js';

/**
 * Multi-source character & World Info index builder + zero-DOM pure-text local scanner.
 * Reads:
 *  1) Active Worldbooks (character primary, character extraBooks, embedded character_book, chat-bound, global)
 *  2) Character Card itself (main {{char}} or group members)
 *  3) Author's Note hint (passed to secondary API for custom NPCs)
 */

let cachedWorldInfoModule = undefined;

async function getWorldInfoModule() {
    if (cachedWorldInfoModule !== undefined) return cachedWorldInfoModule;
    const candidates = ['../../../../world-info.js', '../../../world-info.js', '/scripts/world-info.js'];
    for (const url of candidates) {
        try {
            cachedWorldInfoModule = await import(url);
            return cachedWorldInfoModule;
        } catch {
            // try next candidate path
        }
    }
    cachedWorldInfoModule = null;
    return cachedWorldInfoModule;
}

/**
 * Resolve all active character objects for single or group chat.
 * @param {object} context
 * @returns {object[]}
 */
export function getActiveCharacters(context) {
    if (!context) return [];
    const chars = [];
    if (context.groupId && Array.isArray(context.groups)) {
        const group = context.groups.find((g) => g.id === context.groupId);
        const members = Array.isArray(group?.members) ? group.members : [];
        for (const avatar of members) {
            const found = (context.characters || []).find((c) => c?.avatar === avatar);
            if (found) chars.push(found);
        }
    } else {
        const ch = context.characters?.[context.characterId];
        if (ch) chars.push(ch);
    }
    return chars;
}

/**
 * Collect names of all active World Info books for current chat/character/group.
 * @param {object} context
 * @param {object|null} wiMod
 * @returns {Array<{ bookName: string, origin: string }>}
 */
function collectActiveWorldbookNames(context, wiMod) {
    const seen = new Set();
    const list = [];
    const add = (name, origin) => {
        const clean = String(name || '').trim();
        if (!clean || seen.has(clean)) return;
        seen.add(clean);
        list.push({ bookName: clean, origin });
    };

    const activeChars = getActiveCharacters(context);

    // 1. Character primary worldbook
    for (const ch of activeChars) {
        const primary = ch?.data?.extensions?.world;
        if (primary) add(primary, 'character');
    }

    // 2. Character extra lorebooks (world_info.charLore)
    const wiSettings = wiMod?.world_info || context?.worldInfo || null;
    const charLoreList = Array.isArray(wiSettings?.charLore) ? wiSettings.charLore : [];
    for (const ch of activeChars) {
        const avatar = String(ch?.avatar || '');
        const avatarBase = avatar.replace(/\.[^.]+$/, '');
        for (const item of charLoreList) {
            if (!item) continue;
            if (item.name === avatar || item.name === avatarBase || item.name === ch?.name) {
                for (const extra of item.extraBooks || []) {
                    add(extra, 'character_extra');
                }
            }
        }
    }

    // 3. Chat-bound worldbook
    const metadataKey = wiMod?.METADATA_KEY || 'world_info';
    const chatBook = context?.chatMetadata?.[metadataKey];
    if (chatBook) add(chatBook, 'chat');

    // 4. Global active worldbooks
    const globalSelected = Array.isArray(wiMod?.selected_world_info)
        ? wiMod.selected_world_info
        : Array.isArray(wiSettings?.globalSelect)
          ? wiSettings.globalSelect
          : [];
    for (const gb of globalSelected) {
        add(gb, 'global');
    }

    return list;
}

/**
 * Parse keys array from a SillyTavern lorebook entry (supports V2/V3 array or comma string).
 * @param {any} rawKeys
 * @returns {string[]}
 */
function parseKeys(rawKeys) {
    if (Array.isArray(rawKeys)) {
        return rawKeys
            .flatMap((k) => String(k || '').split(','))
            .map((k) => k.trim())
            .filter(Boolean);
    }
    if (typeof rawKeys === 'string') {
        return rawKeys
            .split(',')
            .map((k) => k.trim())
            .filter(Boolean);
    }
    return [];
}

/**
 * Load a single worldbook by name using context.loadWorldInfo or world-info.js fallback.
 * @param {object} context
 * @param {object|null} wiMod
 * @param {string} bookName
 * @returns {Promise<object|null>}
 */
async function loadBookSafely(context, wiMod, bookName) {
    try {
        if (typeof context?.loadWorldInfo === 'function') {
            return await context.loadWorldInfo(bookName);
        }
        if (typeof wiMod?.loadWorldInfo === 'function') {
            return await wiMod.loadWorldInfo(bookName);
        }
    } catch (err) {
        console.warn('[st-fanshu-helper] Failed to load worldbook:', bookName, err);
    }
    return null;
}

/**
 * Matches multi-character roster/summary table entries (e.g. "重要角色表", "人物总览")
 * so they don't hijack or replace a character's real detailed lorebook entries.
 */
const ROSTER_TABLE_TITLE_RE =
    /(?:重要角色表?|角色总?表|角色总览|角色列表|人物总?表|人物总览|人物列表|登场人物|全员(?:简介|介绍|列表|档案)|关系总?表|NPC(?:列表|总览|总表|汇总)|Roster|Character\s*List|Cast\s*List)/i;

/**
 * Built-in smart heuristic for filtering out non-character lorebook entries
 * (psychology analyses, affection stages, writing rules, scenes, locations, CG guides, etc.)
 * even when their title contains a character's name (e.g. "xxx的心理分析").
 */
const SMART_NON_CHAR_TITLE_RE =
    /(?:心理分析|心理描写|心理状态|心理活动|内心独白|内心活动|思维方式|思维链|行为模式|行为逻辑|行为锁|行动逻辑|性格分析|角色分析|人物分析|分析报告|深度剖析|好感|阶段|攻略|路线|结局|支线|主线|事件|剧情|触发|条件|判定|数值|属性|状态栏|变量|模板|系统|规则|指令|提示词|规范|文风|语言规范|写作|输出要求|指南|手册|注意事项|禁止|格式|台词|语录|对话示例|说话方式|口癖|声线|称呼规范|日记|聊天记录|世界观|时代背景|历史年表|年表|时间线|地图|地点|场所|建筑|设施|场景|地理|总表|百科|目录|索引|说明|注释|备忘|物品|道具|装备|技能|魔法|立绘|生图|画风|衣柜|穿搭|CG|NSFW|R18|COT|MVU|EJS|System|Rule|Style|Prompt|Format|Template|Analysis|Psychology|Guide|Stage|Event|Trigger|Affection|Dialogue|Location|Worldview)/i;

/**
 * Detect whether an entry is a multi-person roster summary table.
 * @param {string} comment
 * @param {string} content
 * @returns {boolean}
 */
export function isRosterSummaryEntry(comment, content = '') {
    const title = String(comment || '').trim();
    if (title && ROSTER_TABLE_TITLE_RE.test(title)) return true;
    const firstLine = String(content || '').trim().split('\n')[0] || '';
    if (firstLine.length <= 40 && ROSTER_TABLE_TITLE_RE.test(firstLine)) return true;
    return false;
}

/**
 * Detect whether a lorebook entry is obviously a non-character system/analysis/guide/roster entry.
 * @param {string} comment
 * @param {string} content
 * @returns {boolean}
 */
export function isLikelyNonCharacterEntry(comment, content) {
    const title = String(comment || '').trim();
    if (isRosterSummaryEntry(title, content)) {
        return true;
    }
    if (title && SMART_NON_CHAR_TITLE_RE.test(title)) {
        return true;
    }

    const text = String(content || '').trim();
    if (!text) return true;

    // Pure system/prompt instruction blocks
    if (/^(?:\[?\s*system\b|you are\b|请严格遵守|写作要求|输出规范|思维链|不要输出|禁止)/i.test(text)) {
        return true;
    }

    // Pure JSON / code / variable table entries
    if ((text.startsWith('{') && text.endsWith('}')) || (text.startsWith('[') && text.endsWith(']'))) {
        try {
            JSON.parse(text);
            return true;
        } catch {
            // not pure JSON
        }
    }

    // Heavy EJS / variable logic script with minimal prose
    const ejsMatches = text.match(/<%[\s\S]*?%>/g);
    if (ejsMatches && ejsMatches.join('').length > text.length * 0.45) {
        return true;
    }

    return false;
}

/**
 * Normalize raw entry object from either named Worldbook or embedded character_book.
 * @param {object} rawEntry
 * @param {string} uid
 * @param {string} bookName
 * @param {string} origin
 * @param {RegExp|null} includeRe
 * @param {RegExp|null} excludeRe
 * @param {boolean} smartFilter
 * @returns {object|null}
 */
function normalizeLoreEntry(
    rawEntry,
    uid,
    bookName,
    origin,
    includeRe,
    excludeRe,
    smartFilter = true,
) {
    if (!rawEntry || typeof rawEntry !== 'object') return null;
    if (rawEntry.disable === true || rawEntry.enabled === false) return null;

    const content = String(rawEntry.content || '').trim();
    if (!content) return null;

    const comment = String(rawEntry.comment || rawEntry.name || '').trim();
    const keys = parseKeys(rawEntry.key ?? rawEntry.keys);
    const secondaryKeys = parseKeys(rawEntry.keysecondary ?? rawEntry.secondary_keys);

    const filterTarget = `${bookName} ${comment}`;
    if (includeRe && !includeRe.test(filterTarget)) {
        return null;
    }
    if (excludeRe && comment && excludeRe.test(comment)) {
        return null;
    }
    if (smartFilter && isLikelyNonCharacterEntry(comment, content)) {
        return null;
    }

    const displayName = deriveDisplayName(comment, keys);
    const matchKeywords = Array.from(
        new Set(
            [displayName, ...keys, ...secondaryKeys]
                .map((k) => String(k || '').trim())
                .filter((k) => !k.startsWith('/') && isValidMatchKeyword(k)),
        ),
    );

    // Sort longest first so longer full names take precedence
    matchKeywords.sort((a, b) => b.length - a.length);

    return {
        id: `wb:${bookName}:${uid}`,
        uid: String(uid),
        bookName,
        origin,
        source: 'worldbook',
        name: displayName,
        comment,
        keys,
        secondaryKeys,
        matchKeywords,
        content,
        constant: Boolean(rawEntry.constant),
    };
}

/**
 * Build the complete static index for the current chat:
 * - Worldbook entries
 * - Character card entries ({{char}})
 * - Author's note & Persona hints
 *
 * @param {object} context
 * @param {object} settings
 * @returns {Promise<{
 *   entries: object[],
 *   byId: Record<string, object>,
 *   booksLoaded: string[],
 *   authorNote: string,
 *   userPersona: string,
 *   charScopeKey: string
 * }>}
 */
export async function buildLoreIndex(context, settings) {
    const wiMod = await getWorldInfoModule();
    const includeRe = safeCompileRegex(settings?.loreIncludeFilter || '', 'i');
    const excludeRe = safeCompileRegex(settings?.loreExcludeFilter || '', 'i');
    const smartFilter = settings?.smartFilterNonChar !== false;
    const charScopeKey = getCharScopeKey(context);

    const entries = [];
    const byId = {};
    const booksLoaded = [];
    const seenEntryIds = new Set();

    const pushEntry = (entry) => {
        if (!entry || seenEntryIds.has(entry.id)) return;
        seenEntryIds.add(entry.id);
        entries.push(entry);
        byId[entry.id] = entry;
    };

    // 1. Load active character card(s) themselves as 'card' entries
    const activeChars = getActiveCharacters(context);
    for (const ch of activeChars) {
        const chName = String(ch?.name || '').trim();
        if (!chName) continue;
        const parts = [];
        if (ch.description) parts.push(String(ch.description).trim());
        if (ch.personality) parts.push(`【性格】${String(ch.personality).trim()}`);
        if (ch.scenario) parts.push(`【场景/背景】${String(ch.scenario).trim()}`);
        const content = parts.join('\n\n').trim();
        if (!content) continue;

        const id = `card:${ch.avatar || chName}`;
        const keywords = [chName].filter(isValidMatchKeyword);
        pushEntry({
            id,
            uid: ch.avatar || chName,
            bookName: '当前角色卡本体',
            origin: 'card',
            source: 'card',
            name: chName,
            comment: `${chName}（角色卡主设定）`,
            keys: [chName],
            secondaryKeys: [],
            matchKeywords: keywords,
            content,
            constant: true,
        });

        // Also inspect embedded character_book if present and not already loaded by name
        const embeddedBook = ch?.data?.character_book;
        if (embeddedBook && embeddedBook.entries) {
            const embName = String(embeddedBook.name || `${chName}-内置世界书`).trim();
            const rawEntries = Array.isArray(embeddedBook.entries)
                ? embeddedBook.entries.map((e, i) => [e?.id ?? e?.uid ?? String(i), e])
                : Object.entries(embeddedBook.entries);
            let addedFromEmbedded = 0;
            for (const [uid, rawEntry] of rawEntries) {
                const norm = normalizeLoreEntry(
                    rawEntry,
                    uid,
                    embName,
                    'embedded',
                    includeRe,
                    excludeRe,
                    smartFilter,
                );
                if (norm) {
                    pushEntry(norm);
                    addedFromEmbedded++;
                }
            }
            if (addedFromEmbedded > 0) booksLoaded.push(`${embName} (内置)`);
        }
    }

    // 2. Load named Worldbooks
    const bookList = collectActiveWorldbookNames(context, wiMod);
    for (const { bookName, origin } of bookList) {
        const data = await loadBookSafely(context, wiMod, bookName);
        if (!data || !data.entries) continue;
        booksLoaded.push(bookName);

        const rawEntries = Array.isArray(data.entries)
            ? data.entries.map((e, i) => [e?.uid ?? e?.id ?? String(i), e])
            : Object.entries(data.entries);

        for (const [uid, rawEntry] of rawEntries) {
            const norm = normalizeLoreEntry(
                rawEntry,
                uid,
                bookName,
                origin,
                includeRe,
                excludeRe,
                smartFilter,
            );
            if (norm) pushEntry(norm);
        }
    }

    // 3. Gather Author's Note & User Persona text for secondary API disambiguation
    const authorNote = String(context?.chatMetadata?.note_prompt || '').trim();
    const userPersona = String(
        context?.powerUserSettings?.persona_description ||
            context?.persona ||
            '',
    ).trim();

    return {
        entries,
        byId,
        booksLoaded,
        authorNote,
        userPersona,
        charScopeKey,
    };
}

/**
 * Test if a keyword matches within pure text.
 * Uses word boundaries for ASCII words to avoid false matches (e.g. "Lin" in "online").
 * @param {string} text
 * @param {string} lowerText
 * @param {string} keyword
 * @returns {boolean}
 */
function keywordMatchesText(text, lowerText, keyword) {
    if (!keyword) return false;
    // Pure ASCII word -> boundary match
    if (/^[a-z0-9 _-]+$/i.test(keyword)) {
        const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, 'i');
        return re.test(text);
    }
    return lowerText.includes(keyword.toLowerCase());
}

/**
 * Pure-memory local scan against the lore index + already tracked dynamic characters.
 * Zero DOM modifications, zero token cost.
 *
 * @param {string} cleanText
 * @param {object} loreIndex
 * @param {Record<string, object>} existingCharacters
 * @param {string[]} ignoredIds
 * @returns {Array<{ id: string, name: string, source: string, matchedBy: string }>}
 */
export function scanTextLocally(cleanText, loreIndex, existingCharacters = {}, ignoredIds = []) {
    if (!cleanText || typeof cleanText !== 'string') return [];
    const lowerText = cleanText.toLowerCase();
    const ignoredSet = new Set(ignoredIds || []);
    const hits = [];
    const hitIds = new Set();

    // 1. Scan indexed lorebook & card entries
    for (const entry of loreIndex?.entries || []) {
        if (ignoredSet.has(entry.id)) continue;
        // Include any extra aliases previously learned for this character in snapshot
        const tracked = existingCharacters?.[entry.id];
        const kwList = Array.from(
            new Set([
                ...(entry.matchKeywords || []),
                ...(tracked?.aliases || []),
            ]),
        ).filter(isValidMatchKeyword);
        kwList.sort((a, b) => b.length - a.length);

        for (const kw of kwList) {
            if (keywordMatchesText(cleanText, lowerText, kw)) {
                hits.push({
                    id: entry.id,
                    name: tracked?.name || entry.name,
                    source: entry.source,
                    matchedBy: kw,
                });
                hitIds.add(entry.id);
                break;
            }
        }
    }

    // 2. Scan existing dynamic / note characters not in loreIndex
    for (const [id, rec] of Object.entries(existingCharacters || {})) {
        if (hitIds.has(id) || ignoredSet.has(id)) continue;
        const kwList = [rec.name, ...(rec.aliases || [])].filter(isValidMatchKeyword);
        kwList.sort((a, b) => b.length - a.length);
        for (const kw of kwList) {
            if (keywordMatchesText(cleanText, lowerText, kw)) {
                hits.push({
                    id,
                    name: rec.name,
                    source: rec.source || 'dynamic',
                    matchedBy: kw,
                });
                hitIds.add(id);
                break;
            }
        }
    }

    return hits;
}

/**
 * Find an existing character ID (in snapshot or loreIndex) matching a given name or alias.
 * @param {string} targetName
 * @param {Record<string, object>} snapshotChars
 * @param {object} loreIndex
 * @returns {string|null}
 */
export function findCharacterIdByName(targetName, snapshotChars = {}, loreIndex = null) {
    const norm = normalizeName(targetName);
    if (!norm) return null;

    // 1. Exact name match in snapshot characters
    for (const [id, rec] of Object.entries(snapshotChars || {})) {
        if (normalizeName(rec.name) === norm) return id;
        for (const a of rec.aliases || []) {
            if (normalizeName(a) === norm) return id;
        }
    }

    // 2. Exact match in loreIndex
    for (const entry of loreIndex?.entries || []) {
        if (normalizeName(entry.name) === norm) return entry.id;
        for (const kw of entry.matchKeywords || []) {
            if (normalizeName(kw) === norm) return entry.id;
        }
    }

    return null;
}

/**
 * Find ALL worldbook/card entries that describe a given character (primary profile + separate
 * background/history/relationship entries), excluding roster tables & system/analysis entries.
 * Works for worldbook characters, card characters, AND dynamic characters whose name matches lore.
 *
 * @param {object} rec - character record (from snapshot or loreEntry)
 * @param {object} loreIndex
 * @returns {object[]} ordered list of relevant lore entries
 */
export function findAllLoreEntriesForCharacter(rec, loreIndex) {
    if (!rec || !loreIndex?.entries?.length) return [];

    const names = Array.from(
        new Set(
            [rec.name, ...(rec.aliases || [])]
                .map((n) => String(n || '').trim())
                .filter((n) => n.length >= 2),
        ),
    );
    const normNames = new Set(names.map((n) => normalizeName(n)).filter(Boolean));
    const scored = [];
    const seen = new Set();

    for (const entry of loreIndex.entries) {
        if (!entry || seen.has(entry.id)) continue;
        if (isRosterSummaryEntry(entry.comment, entry.content)) continue;

        let score = 0;
        if (entry.id === rec.id) {
            score = 100;
        } else {
            const entryNormName = normalizeName(entry.name);
            const entryNormComment = normalizeName(entry.comment || '');
            const entryKeysNorm = (entry.keys || []).map((k) => normalizeName(k)).filter(Boolean);

            // Exact character name match on entry display name
            if (entryNormName && normNames.has(entryNormName)) {
                score = Math.max(score, 90);
            }

            // Entry title/comment explicitly mentions the character (e.g. "橘栞_身世背景", "沈墨-人际关系")
            if (entryNormComment) {
                for (const nn of normNames) {
                    if (nn.length >= 2 && entryNormComment.includes(nn)) {
                        score = Math.max(score, 80);
                        break;
                    }
                }
            }

            // Entry primary keys directly include this character's name (and not a huge multi-char dump)
            if (score === 0 && entryKeysNorm.length > 0 && entryKeysNorm.length <= 12) {
                for (const kn of entryKeysNorm) {
                    if (normNames.has(kn)) {
                        score = Math.max(score, 65);
                        break;
                    }
                }
            }
        }

        if (score > 0) {
            seen.add(entry.id);
            scored.push({ entry, score });
        }
    }

    scored.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return (b.entry.content?.length || 0) - (a.entry.content?.length || 0);
    });

    return scored.map((s) => s.entry);
}

/**
 * Ensure a character entry from loreIndex exists inside snapshot.characters and mark it present.
 * @param {object} snapshot
 * @param {object} loreEntry
 * @param {number} floorIndex
 */
export function touchLoreCharacterInSnapshot(snapshot, loreEntry, floorIndex) {
    if (!snapshot || !loreEntry) return;
    snapshot.characters = snapshot.characters || {};
    let rec = snapshot.characters[loreEntry.id];
    if (!rec) {
        rec = {
            id: loreEntry.id,
            name: loreEntry.name,
            aliases: (loreEntry.keys || []).filter(
                (k) => normalizeName(k) !== normalizeName(loreEntry.name),
            ),
            source: loreEntry.source || 'worldbook',
            sourceMeta: {
                bookName: loreEntry.bookName,
                uid: loreEntry.uid,
                comment: loreEntry.comment,
            },
            baseSummary: '',
            firstSeenFloor: floorIndex,
            lastSeenFloor: floorIndex,
            seenCount: 1,
            dynamic: {
                identity: '',
                appearance: '',
                age: '',
                relationship: '',
                status: '',
                location: '',
                notes: '',
            },
            history: [],
        };
        snapshot.characters[loreEntry.id] = rec;
    } else {
        rec.lastSeenFloor = Math.max(rec.lastSeenFloor ?? -1, floorIndex);
        rec.seenCount = (rec.seenCount || 0) + 1;
        // Refresh metadata in case lorebook comment updated
        rec.sourceMeta = {
            bookName: loreEntry.bookName,
            uid: loreEntry.uid,
            comment: loreEntry.comment,
        };
    }
}
