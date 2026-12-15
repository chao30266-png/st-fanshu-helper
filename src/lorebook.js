import {
    deriveDisplayName,
    extractNameFromContent,
    isValidMatchKeyword,
    normalizeName,
    safeCompileRegex,
} from './utils.js';
import { getCharScopeKey } from './state.js';

/**
 * Multi-source Worldbook & Character Card index (v2.0.0).
 *
 * Design philosophy:
 * - Do NOT aggressively delete entries with brittle regexes at index time (prevents missing main chars!).
 * - Keep ALL enabled prose entries in `loreIndex.allEntries` for broad candidate retrieval by name.
 * - Let the Secondary API act as the semantic "Quality Checker" to decide which candidate entries
 *   genuinely match a character's profile/background definition based on title, word count, and content.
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
            // try next path
        }
    }
    cachedWorldInfoModule = null;
    return cachedWorldInfoModule;
}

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
 * Only reject pure code/JSON/empty blocks at raw index time — keep ALL real prose entries
 * available so AI verification never misses a main character due to unusual naming!
 */
function isPureCodeOrEmpty(content) {
    const text = String(content || '').trim();
    if (!text || text.length < 4) return true;

    if ((text.startsWith('{') && text.endsWith('}')) || (text.startsWith('[') && text.endsWith(']'))) {
        try {
            JSON.parse(text);
            return true;
        } catch {
            // not pure JSON
        }
    }

    const ejsMatches = text.match(/<%[\s\S]*?%>/g);
    if (ejsMatches && ejsMatches.join('').length > text.length * 0.65) {
        return true;
    }

    return false;
}

const ROSTER_TABLE_TITLE_RE =
    /(?:重要角色表|角色总?表|角色总览|角色列表|角色一览|人物总?表|人物总览|人物列表|人物一览|人物名录|登场人物(?:表|列表|总览|一览)|全员(?:简介|介绍|列表|档案|总览)|关系总?表|NPC(?:列表|总览|总表|汇总)|Roster|Character\s*List|Cast\s*List)/i;

const OBVIOUS_NON_CHAR_TITLE_RE =
    /(?:心理分析|心理描写|内心独白|行为逻辑|行为模式|思维链|性格分析|角色分析|人物分析|好感阶段|行为锁|状态栏|变量|模板|系统提示|系统指令|提示词|写作规范|语言规范|文风|输出要求|输出格式|立绘提示词|生图|画风|NSFW|R18|MVU|COT|EJS|System\s*Prompt|Writing\s*Rule|Status\s*Bar)/i;

const NON_PERSON_KEY_RE =
    /(?:学校|高中|初中|大学|学院|班级|教室|宿舍|公寓|小区|住宅|老宅|医院|诊所|警察局|公安局|派出所|公司|集团|企业|餐厅|咖啡|酒吧|商店|超市|商场|公园|广场|街道|坡道|神社|寺庙|教堂|车站|站前|地铁|机场|码头|海边|海滨|图书馆|办公室|房间|卧室|厨房|阳台|走廊|天台|地下室|森林|山谷|村庄|小镇|县城|城市|隔壁|对面|家里|家中|便当|手机|电脑|地图|天气|台风|祭典|烟花|制服|校服|组$|班$|室$|馆$|店$|站$|楼$|区$|路$|街$|镇$|村$|市$|省$|国$)/;

export function isRosterSummaryEntry(comment, content = '') {
    const title = String(comment || '').trim();
    if (title && ROSTER_TABLE_TITLE_RE.test(title)) return true;
    const firstLine = String(content || '').trim().split('\n')[0] || '';
    if (firstLine.length <= 40 && ROSTER_TABLE_TITLE_RE.test(firstLine)) return true;
    return false;
}

export function isLikelyNonCharacterEntry(comment, content) {
    const title = String(comment || '').trim();
    if (isRosterSummaryEntry(title, content)) return true;
    if (title && OBVIOUS_NON_CHAR_TITLE_RE.test(title)) return true;
    return isPureCodeOrEmpty(content);
}

function isLikelyLocationOrCommonKey(kw) {
    const t = String(kw || '').trim();
    if (!t) return true;
    if (/^\d/.test(t)) return true;
    return NON_PERSON_KEY_RE.test(t);
}

function isLikelyNameAlias(key, primaryName) {
    const k = String(key || '').trim();
    if (!isValidMatchKeyword(k)) return false;
    if (k.startsWith('/') || k.length > 14) return false;
    if (isLikelyLocationOrCommonKey(k)) return false;

    const normK = normalizeName(k);
    const normP = normalizeName(primaryName);
    if (!normK || normK === normP) return false;

    if (normP) {
        const cjkChars = normP.match(/[\u4e00-\u9fff]/g) || [];
        if (cjkChars.some((ch) => normK.includes(ch))) return true;
    }
    if (/^[a-zA-Z][a-zA-Z\s'-]{2,14}$/.test(k)) return true;
    return false;
}

function buildNormalizedEntry(rawEntry, uid, bookName, origin) {
    if (!rawEntry || typeof rawEntry !== 'object') return null;
    if (rawEntry.disable === true || rawEntry.enabled === false) return null;

    const content = String(rawEntry.content || '').trim();
    if (isPureCodeOrEmpty(content)) return null;

    const comment = String(rawEntry.comment || rawEntry.name || '').trim();
    const keys = parseKeys(rawEntry.key ?? rawEntry.keys);
    const secondaryKeys = parseKeys(rawEntry.keysecondary ?? rawEntry.secondary_keys);

    const contentName = extractNameFromContent(content);
    const displayName = deriveDisplayName(comment, keys, content);
    const nameAliases = keys.filter((k) => isLikelyNameAlias(k, displayName));
    const primaryNames = Array.from(
        new Set(
            [displayName, contentName, ...nameAliases]
                .map((k) => String(k || '').trim())
                .filter((k) => !k.startsWith('/') && isValidMatchKeyword(k)),
        ),
    ).sort((a, b) => b.length - a.length);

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
        matchKeywords: primaryNames,
        content,
        charCount: content.length,
        constant: Boolean(rawEntry.constant),
        likelyNonChar: isLikelyNonCharacterEntry(comment, content),
    };
}

/**
 * Build complete Worldbook & Character Card index.
 * - `allEntries` / `byId`: EVERY enabled non-code entry (never accidentally drops main characters!)
 * - `entries`: filtered subset used only for "全部世界书" browsing & offline local fallback
 */
export async function buildLoreIndex(context, settings) {
    const wiMod = await getWorldInfoModule();
    const includeRe = safeCompileRegex(settings?.loreIncludeFilter || '', 'i');
    const excludeRe = safeCompileRegex(settings?.loreExcludeFilter || '', 'i');
    const smartFilter = settings?.smartFilterNonChar !== false;
    const charScopeKey = getCharScopeKey(context);

    const allEntries = [];
    const entries = [];
    const byId = {};
    const booksLoaded = [];
    const seenIds = new Set();

    const addEntry = (entry) => {
        if (!entry || seenIds.has(entry.id)) return;
        seenIds.add(entry.id);
        allEntries.push(entry);
        byId[entry.id] = entry;

        // Apply optional view/offline filter only to `entries`, NEVER to `allEntries`/`byId`!
        const filterTarget = `${entry.bookName} ${entry.comment}`;
        if (includeRe && !includeRe.test(filterTarget)) return;
        if (excludeRe && entry.comment && excludeRe.test(entry.comment)) return;
        if (smartFilter && entry.source === 'worldbook' && entry.likelyNonChar) return;
        entries.push(entry);
    };

    // 1. Active Character Card(s) + embedded character_book
    const activeChars = getActiveCharacters(context);
    for (const ch of activeChars) {
        const chName = String(ch?.name || '').trim();
        if (chName) {
            const parts = [];
            if (ch.description) parts.push(String(ch.description).trim());
            if (ch.personality) parts.push(`【性格】${String(ch.personality).trim()}`);
            if (ch.scenario) parts.push(`【场景/背景】${String(ch.scenario).trim()}`);
            const content = parts.join('\n\n').trim();
            if (content) {
                const contentName = extractNameFromContent(content);
                const looksLikeWorld = isLikelyLocationOrCommonKey(chName);
                const cardPrimaryNames = looksLikeWorld
                    ? []
                    : Array.from(new Set([chName, contentName].filter(isValidMatchKeyword)));
                addEntry({
                    id: `card:${ch.avatar || chName}`,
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
                    charCount: content.length,
                    constant: true,
                    likelyNonChar: looksLikeWorld,
                });
            }
        }

        const embeddedBook = ch?.data?.character_book;
        if (embeddedBook && embeddedBook.entries) {
            const embName = String(embeddedBook.name || `${chName || '角色卡'}-内置世界书`).trim();
            const rawList = Array.isArray(embeddedBook.entries)
                ? embeddedBook.entries.map((e, i) => [e?.id ?? e?.uid ?? String(i), e])
                : Object.entries(embeddedBook.entries);
            let added = 0;
            for (const [uid, rawEntry] of rawList) {
                const norm = buildNormalizedEntry(rawEntry, uid, embName, 'embedded');
                if (norm) {
                    addEntry(norm);
                    added++;
                }
            }
            if (added > 0) booksLoaded.push(`${embName} (内置)`);
        }
    }

    // 2. Named Worldbooks
    const bookList = collectActiveWorldbookNames(context, wiMod);
    for (const { bookName, origin } of bookList) {
        const data = await loadBookSafely(context, wiMod, bookName);
        if (!data || !data.entries) continue;
        booksLoaded.push(bookName);

        const rawList = Array.isArray(data.entries)
            ? data.entries.map((e, i) => [e?.uid ?? e?.id ?? String(i), e])
            : Object.entries(data.entries);

        for (const [uid, rawEntry] of rawList) {
            const norm = buildNormalizedEntry(rawEntry, uid, bookName, origin);
            if (norm) addEntry(norm);
        }
    }

    const authorNote = String(context?.chatMetadata?.note_prompt || '').trim();
    const userPersona = String(
        context?.powerUserSettings?.persona_description || context?.persona || '',
    ).trim();

    return {
        allEntries,
        entries,
        byId,
        booksLoaded,
        authorNote,
        userPersona,
        charScopeKey,
    };
}

function keywordMatchesText(text, lowerText, keyword) {
    if (!keyword) return false;
    if (/^[a-z0-9 _-]+$/i.test(keyword)) {
        const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, 'i');
        return re.test(text);
    }
    return lowerText.includes(keyword.toLowerCase());
}

/**
 * Broad candidate search across ALL enabled worldbook & card entries for a given character name.
 * Intentionally wide (does not blindly discard entries by title regex) so the Secondary API
 * Quality-Checker can examine word count + content and pick the exact valid character entries.
 *
 * @param {string} charName
 * @param {string[]} aliases
 * @param {object} loreIndex
 * @param {{ maxCandidates?: number, ignoredIds?: string[] }} [opts]
 * @returns {object[]}
 */
export function searchWorldbookCandidatesForName(
    charName,
    aliases = [],
    loreIndex = null,
    { maxCandidates = 6, ignoredIds = [] } = {},
) {
    const pool = loreIndex?.allEntries || loreIndex?.entries || [];
    if (!pool.length) return [];

    const primaryClean = String(charName || '').trim();
    const primaryNorm = normalizeName(primaryClean);
    const aliasList = (Array.isArray(aliases) ? aliases : [])
        .map((a) => String(a || '').trim())
        .filter((a) => a.length >= 2 && !isLikelyLocationOrCommonKey(a));
    const searchTerms = Array.from(new Set([primaryClean, ...aliasList].filter((t) => t.length >= 2)));
    if (!searchTerms.length) return [];

    const ignoredSet = new Set(ignoredIds || []);
    const scored = [];

    for (const entry of pool) {
        if (!entry || ignoredSet.has(entry.id)) continue;

        let score = 0;
        const eNameNorm = normalizeName(entry.name || '');
        const eContentNameNorm = normalizeName(entry.contentName || '');
        const eCommentNorm = normalizeName(entry.comment || '');
        const eKeysNorm = (entry.keys || []).map((k) => normalizeName(k)).filter(Boolean);
        const contentHead = (entry.content || '').slice(0, 500);
        const contentHeadLower = contentHead.toLowerCase();
        const contentFullLower = (entry.content || '').toLowerCase();

        // 1. Direct name match on derived name or explicit "姓名/全名" field
        if (primaryNorm && (eNameNorm === primaryNorm || eContentNameNorm === primaryNorm)) {
            score = Math.max(score, 100);
        }

        // 2. Entry comment/title contains primary character name
        if (primaryNorm && primaryNorm.length >= 2 && eCommentNorm.includes(primaryNorm)) {
            score = Math.max(score, 90);
        }

        // 3. Entry keys directly include primary name or alias
        for (const term of searchTerms) {
            const tn = normalizeName(term);
            if (!tn) continue;
            if (eKeysNorm.includes(tn)) {
                score = Math.max(score, term === primaryClean ? 82 : 70);
            } else if (term !== primaryClean && eCommentNorm.includes(tn)) {
                score = Math.max(score, 72);
            }
        }

        // 4. Content opening (first 500 chars) mentions primary character name
        if (score === 0 && primaryClean.length >= 2 && keywordMatchesText(contentHead, contentHeadLower, primaryClean)) {
            score = 55;
        }

        // 5. Fallback: full content mentions primary name at least twice (or entry is short & mentions it)
        if (score === 0 && primaryClean.length >= 2 && keywordMatchesText(entry.content, contentFullLower, primaryClean)) {
            const count = contentFullLower.split(primaryClean.toLowerCase()).length - 1;
            if (count >= 2 || entry.charCount <= 600) {
                score = 35;
            }
        }

        if (score > 0) {
            // Slight penalty for obvious roster/psychology titles so real profiles stay inside top 6
            if (entry.likelyNonChar) score -= 20;
            // Prefer fuller entries over tiny stubs when scores tie
            scored.push({ entry, score });
        }
    }

    scored.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return (b.entry.charCount || 0) - (a.entry.charCount || 0);
    });

    return scored.slice(0, maxCandidates).map((s) => s.entry);
}

/**
 * Offline / fallback zero-cost local scan (used when Secondary API is not configured).
 */
export function scanTextLocally(cleanText, loreIndex, existingCharacters = {}, ignoredIds = []) {
    if (!cleanText || typeof cleanText !== 'string') return [];
    const lowerText = cleanText.toLowerCase();
    const ignoredSet = new Set(ignoredIds || []);
    const hits = [];
    const hitIds = new Set();

    for (const entry of loreIndex?.entries || []) {
        if (ignoredSet.has(entry.id)) continue;
        const tracked = existingCharacters?.[entry.id];
        const kwList = Array.from(
            new Set([...(entry.primaryNames || []), ...(tracked?.aliases || [])]),
        ).filter((k) => isValidMatchKeyword(k) && !isLikelyLocationOrCommonKey(k));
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

    for (const [id, rec] of Object.entries(existingCharacters || {})) {
        if (hitIds.has(id) || ignoredSet.has(id)) continue;
        const kwList = [rec.name, ...(rec.aliases || [])].filter(
            (k) => isValidMatchKeyword(k) && !isLikelyLocationOrCommonKey(k),
        );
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
 * Get the verified Worldbook entries for a character card.
 * - If the character has been AI-verified (`rec.loreVerified === true`), strictly return ONLY
 *   the entries approved by the AI Quality-Checker (`rec.verifiedLoreIds`)!
 * - Otherwise (e.g. offline mode / browsing "全部世界书"), return direct entry match only.
 *
 * @param {object} rec
 * @param {object} loreIndex
 * @returns {object[]}
 */
export function getVerifiedLoreEntriesForCharacter(rec, loreIndex) {
    if (!rec || !loreIndex?.byId) return [];

    if (rec.loreVerified === true) {
        const ids = Array.isArray(rec.verifiedLoreIds) ? rec.verifiedLoreIds : [];
        return ids.map((id) => loreIndex.byId[id]).filter(Boolean);
    }

    // Fallback before AI verification (e.g. direct worldbook preview in "全部世界书" or no secondary API)
    const direct = loreIndex.byId[rec.id];
    return direct ? [direct] : [];
}

/**
 * Find an existing tracked character ID by name or alias.
 */
export function findTrackedCharacterId(name, aliases = [], snapshotChars = {}) {
    const candidates = [name, ...(Array.isArray(aliases) ? aliases : [])]
        .map((n) => normalizeName(n))
        .filter(Boolean);
    if (!candidates.length) return null;

    for (const [id, rec] of Object.entries(snapshotChars || {})) {
        const recNames = [rec.name, ...(rec.aliases || [])]
            .map((n) => normalizeName(n))
            .filter(Boolean);
        if (candidates.some((c) => recNames.includes(c))) {
            return id;
        }
    }
    return null;
}

/**
 * Ensure a character entry from loreIndex exists inside snapshot.characters (used in offline local scan).
 */
export function touchLoreCharacterInSnapshot(snapshot, loreEntry, floorIndex) {
    if (!snapshot || !loreEntry) return;
    snapshot.characters = snapshot.characters || {};
    let rec = snapshot.characters[loreEntry.id];
    const cleanAliases = Array.isArray(loreEntry.nameAliases) ? loreEntry.nameAliases.slice() : [];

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
            loreVerified: false,
            verifiedLoreIds: [loreEntry.id],
            loreCheckReason: '',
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
        rec.name = loreEntry.name || rec.name;
    }
}
