import {
    deriveDisplayName,
    extractNameFromContent,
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
 * Strictly requires a table/list/summary noun so "重要角色-张三" is NEVER falsely excluded!
 */
const ROSTER_TABLE_TITLE_RE =
    /(?:重要角色表|角色总?表|角色总览|角色列表|角色一览|人物总?表|人物总览|人物列表|人物一览|人物名录|登场人物(?:表|列表|总览|一览)|全员(?:简介|介绍|列表|档案|总览)|关系总?表|NPC(?:列表|总览|总表|汇总)|Roster|Character\s*List|Cast\s*List)/i;

/**
 * Surgical built-in filter for obvious non-character system/analysis/guide entries
 * (e.g. "xxx的心理分析", "文风规范", "状态栏模板").
 * Deliberately avoids broad words like "主线/攻略/阶段/路线/说明/重要角色" that often appear in real main-character titles!
 */
const SMART_NON_CHAR_TITLE_RE =
    /(?:心理分析|心理描写|心理状态|心理活动|内心独白|内心活动|思维方式|思维链|行为模式|行为逻辑|行为锁|行动逻辑|性格分析|角色分析|人物分析|分析报告|深度剖析|好感阶段|阶段锁|攻略指南|数值判定|触发条件|状态栏|变量|模板|系统提示|系统指令|提示词|写作规范|语言规范|文风|输出要求|输出格式|格式规范|注意事项|禁止事项|台词示例|对话示例|说话规范|称呼规范|世界观总表|世界地图|时间建筑总表|建筑总表|地点总表|物品总表|道具列表|技能列表|立绘提示词|生图|画风|NSFW|R18|COT|MVU|EJS|System\s*Prompt|Writing\s*Rule|Style\s*Guide|Status\s*Bar|Psychology|Analysis)/i;

/**
 * Heuristic for obviously non-person location/place/generic trigger keys that ST authors
 * frequently add to character lorebooks (e.g. "2年A组", "柑橘坡道", "隔壁", "县城").
 * Kept out of character aliases and strict cross-entry matching to avoid bizarre wrong matches.
 */
const NON_PERSON_KEY_RE =
    /(?:学校|高中|初中|大学|学院|班级|教室|宿舍|公寓|小区|住宅|老宅|医院|诊所|警察局|公安局|派出所|公司|集团|企业|餐厅|咖啡|酒吧|商店|超市|商场|公园|广场|街道|坡道|神社|寺庙|教堂|车站|站前|地铁|机场|码头|海边|海滨|图书馆|办公室|房间|卧室|厨房|阳台|走廊|天台|地下室|森林|山谷|村庄|小镇|县城|城市|隔壁|对面|家里|家中|便当|手机|电脑|地图|天气|台风|祭典|烟花|制服|校服|组$|班$|室$|馆$|店$|站$|楼$|区$|路$|街$|镇$|村$|市$|省$|国$)/;

function isLikelyLocationOrCommonKey(kw) {
    const t = String(kw || '').trim();
    if (!t) return true;
    if (/^\d/.test(t)) return true; // e.g. "2年A组", "101室"
    return NON_PERSON_KEY_RE.test(t);
}

/**
 * Determine whether a worldbook key is likely a real name/alias of the character
 * rather than a triggering location/item/concept keyword.
 * @param {string} key
 * @param {string} primaryName
 * @returns {boolean}
 */
function isLikelyNameAlias(key, primaryName) {
    const k = String(key || '').trim();
    if (!isValidMatchKeyword(k)) return false;
    if (k.startsWith('/') || k.length > 14) return false;
    if (isLikelyLocationOrCommonKey(k)) return false;

    const normK = normalizeName(k);
    const normP = normalizeName(primaryName);
    if (!normK || normK === normP) return false;

    // Shares at least one CJK character with primaryName (e.g. "周明远" <-> "老周" / "周局长" / "明远")
    if (normP) {
        const cjkChars = normP.match(/[\u4e00-\u9fff]/g) || [];
        if (cjkChars.some((ch) => normK.includes(ch))) {
            return true;
        }
    }

    // Short English/Latin name alias
    if (/^[a-zA-Z][a-zA-Z\s'-]{2,14}$/.test(k)) {
        return true;
    }

    return false;
}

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

    const contentName = extractNameFromContent(content);
    const displayName = deriveDisplayName(comment, keys, content);

    // True character names (clean derived name + explicit content name + name-like aliases only)
    const nameAliases = keys.filter((k) => isLikelyNameAlias(k, displayName));
    const primaryNames = Array.from(
        new Set(
            [displayName, contentName, ...nameAliases]
                .map((k) => String(k || '').trim())
                .filter((k) => !k.startsWith('/') && isValidMatchKeyword(k)),
        ),
    );
    primaryNames.sort((a, b) => b.length - a.length);

    // Local scan keywords: strictly prefer primaryNames; only fall back to non-location keys if primaryNames is empty
    const scanKeywords = primaryNames.length
        ? primaryNames
        : keys
              .filter((k) => !k.startsWith('/') && isValidMatchKeyword(k) && !isLikelyLocationOrCommonKey(k))
              .sort((a, b) => b.length - a.length);

    return {
        id: `wb:${bookName}:${uid}`,
        uid: String(uid),
        bookName,
        origin,
        source: 'worldbook',
        name: displayName,
        contentName,
        comment,
        keys,
        secondaryKeys,
        nameAliases,
        primaryNames,
        matchKeywords: scanKeywords,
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
        const contentName = extractNameFromContent(content);
        const cardLooksLikeWorld = isLikelyLocationOrCommonKey(chName);
        const cardPrimaryNames = cardLooksLikeWorld
            ? []
            : Array.from(new Set([chName, contentName].filter(isValidMatchKeyword)));
        pushEntry({
            id,
            uid: ch.avatar || chName,
            bookName: '当前角色卡本体',
            origin: 'card',
            source: 'card',
            name: chName,
            contentName,
            comment: `${chName}（角色卡主设定）`,
            keys: cardPrimaryNames,
            secondaryKeys: [],
            nameAliases: [],
            primaryNames: cardPrimaryNames,
            matchKeywords: cardPrimaryNames,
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
 * Resolve a character name/title mentioned in story prose (e.g. "橘栞", "周局长", "老陈")
 * to its best matching entry in loreIndex (searches ALL indexed entries without truncation).
 * @param {string} targetName
 * @param {Record<string, object>} snapshotChars
 * @param {object} loreIndex
 * @returns {string|null}
 */
export function findCharacterIdByName(targetName, snapshotChars = {}, loreIndex = null) {
    const cleanTarget = String(targetName || '').trim();
    const norm = normalizeName(cleanTarget);
    if (!norm) return null;

    // 1. Exact match in already tracked snapshot characters (name or real aliases)
    for (const [id, rec] of Object.entries(snapshotChars || {})) {
        if (normalizeName(rec.name) === norm) return id;
        for (const a of rec.aliases || []) {
            if (normalizeName(a) === norm) return id;
        }
    }

    const entries = loreIndex?.entries || [];

    // 2. Exact match on entry clean name / contentName / primaryNames
    for (const entry of entries) {
        if (normalizeName(entry.name) === norm) return entry.id;
        if (entry.contentName && normalizeName(entry.contentName) === norm) return entry.id;
        for (const pn of entry.primaryNames || []) {
            if (normalizeName(pn) === norm) return entry.id;
        }
    }

    // 3. Exact match on entry raw keys (only if targetName is >= 2 chars and not a place noun)
    if (norm.length >= 2 && !isLikelyLocationOrCommonKey(cleanTarget)) {
        for (const entry of entries) {
            if (entry.source === 'card' && isLikelyLocationOrCommonKey(entry.name)) continue;
            for (const k of entry.keys || []) {
                if (normalizeName(k) === norm) return entry.id;
            }
        }
    }

    // 4. Entry comment contains targetName cleanly (e.g. "橘栞" inside "02_核心女主A_橘栞")
    if (norm.length >= 2 && !isLikelyLocationOrCommonKey(cleanTarget)) {
        const commentMatches = entries.filter(
            (e) => e.comment && normalizeName(e.comment).includes(norm),
        );
        if (commentMatches.length === 1) {
            return commentMatches[0].id;
        }
        if (commentMatches.length > 1) {
            // Prefer shortest comment / primary profile entry
            commentMatches.sort((a, b) => (a.comment?.length || 999) - (b.comment?.length || 999));
            return commentMatches[0].id;
        }
    }

    return null;
}

/**
 * Find ALL worldbook/card entries that strictly describe a given character (primary profile + separate
 * background/history/relationship entries), excluding roster tables & unrelated entries.
 * NEVER matches solely on noisy trigger keys or location aliases!
 *
 * @param {object} rec - character record (from snapshot or loreEntry)
 * @param {object} loreIndex
 * @returns {object[]} ordered list of relevant lore entries
 */
export function findAllLoreEntriesForCharacter(rec, loreIndex) {
    if (!rec || !loreIndex?.entries?.length) return [];

    const primaryNorm = normalizeName(rec.name);
    // Keep only true name aliases (filter out any legacy noisy location/common-noun keys from old snapshots!)
    const strictAliases = (rec.aliases || []).filter((a) => {
        const clean = String(a || '').trim();
        if (clean.length < 2) return false;
        if (isLikelyLocationOrCommonKey(clean)) return false;
        return true;
    });
    const strictNames = Array.from(
        new Set([rec.name, ...strictAliases].map((n) => String(n || '').trim()).filter((n) => n.length >= 2)),
    );
    const strictNormSet = new Set(strictNames.map((n) => normalizeName(n)).filter(Boolean));

    const scored = [];
    const seen = new Set();

    for (const entry of loreIndex.entries) {
        if (!entry || seen.has(entry.id)) continue;
        if (isRosterSummaryEntry(entry.comment, entry.content)) continue;
        // Don't attach a scenario/world card (like "县城") onto an individual character unless it's that card itself
        if (entry.source === 'card' && entry.id !== rec.id && isLikelyLocationOrCommonKey(entry.name)) {
            continue;
        }

        let score = 0;
        if (entry.id === rec.id) {
            score = 100;
        } else {
            const entryNormName = normalizeName(entry.name);
            const entryNormContentName = normalizeName(entry.contentName || '');
            const entryNormComment = normalizeName(entry.comment || '');

            // 1. Content's explicit "姓名/全名" field matches this character's primary name
            if (entryNormContentName && primaryNorm && entryNormContentName === primaryNorm) {
                score = Math.max(score, 95);
            }

            // 2. Entry's derived display name matches character's primary name or confirmed alias
            if (entryNormName && strictNormSet.has(entryNormName)) {
                score = Math.max(score, 90);
            }

            // 3. Entry's comment/title explicitly contains the character's primary name (e.g. "陈默-身世背景")
            if (score === 0 && primaryNorm && primaryNorm.length >= 2 && entryNormComment.includes(primaryNorm)) {
                score = Math.max(score, 80);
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
 * Stores ONLY clean name aliases (never noisy location/trigger keys!).
 * @param {object} snapshot
 * @param {object} loreEntry
 * @param {number} floorIndex
 */
export function touchLoreCharacterInSnapshot(snapshot, loreEntry, floorIndex) {
    if (!snapshot || !loreEntry) return;
    snapshot.characters = snapshot.characters || {};
    let rec = snapshot.characters[loreEntry.id];
    const cleanAliases = Array.isArray(loreEntry.nameAliases)
        ? loreEntry.nameAliases.slice()
        : (loreEntry.keys || []).filter((k) => isLikelyNameAlias(k, loreEntry.name));

    if (!rec) {
        rec = {
            id: loreEntry.id,
            name: loreEntry.name,
            aliases: cleanAliases,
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
        // Refresh display name & scrub legacy noisy location aliases
        rec.name = loreEntry.name || rec.name;
        rec.aliases = Array.from(
            new Set([
                ...(rec.aliases || []).filter((a) => !isLikelyLocationOrCommonKey(a)),
                ...cleanAliases,
            ]),
        ).filter((a) => normalizeName(a) !== normalizeName(rec.name));
        rec.sourceMeta = {
            bookName: loreEntry.bookName,
            uid: loreEntry.uid,
            comment: loreEntry.comment,
        };
    }
}
