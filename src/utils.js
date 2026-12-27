/**
 * Pure utility functions: text sanitization, JSON recovery, escaping, spoiler splitting, export.
 */

const COMMON_STOP_WORDS = new Set([
    '你', '我', '他', '她', '它', '们', '的', '了', '是', '在', '有', '和', '与', '对',
    '说', '道', '人', '事', '物', '这', '那', '里', '上', '下', '中', '大', '小', '好',
    'a', 'an', 'the', 'i', 'you', 'he', 'she', 'it', 'we', 'they', 'me', 'my', 'your',
    'in', 'on', 'at', 'to', 'of', 'for', 'and', 'or', 'is', 'are', 'was', 'be', 'do',
    'npc', 'user', 'char', 'character', 'world', 'info', 'lore', 'setting',
]);

/**
 * Escape text safely for HTML insertion.
 * @param {unknown} str
 * @returns {string}
 */
export function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * Generate a compact random ID with prefix.
 * @param {string} prefix
 * @returns {string}
 */
export function generateId(prefix = 'id') {
    const rand = Math.random().toString(36).slice(2, 8);
    const ts = Date.now().toString(36).slice(-4);
    return `${prefix}_${ts}${rand}`;
}

/**
 * Safely compile a user-provided regex string. Returns null if empty or invalid.
 * @param {string} pattern
 * @param {string} flags
 * @returns {RegExp|null}
 */
export function safeCompileRegex(pattern, flags = 'gi') {
    if (!pattern || typeof pattern !== 'string' || !pattern.trim()) return null;
    try {
        return new RegExp(pattern.trim(), flags);
    } catch {
        return null;
    }
}

/**
 * Strip HTML, styles, scripts, thinking blocks, and status bar noise from message text in memory.
 * Never mutates any DOM node.
 * @param {string} rawText
 * @param {string} [customStripPattern]
 * @returns {string}
 */
export function cleanMessageText(rawText, customStripPattern = '') {
    if (!rawText || typeof rawText !== 'string') return '';
    let text = rawText;

    // 1. Remove HTML comments
    text = text.replace(/<!--[\s\S]*?-->/g, '');

    // 2. Apply configured strip regex (think, details, style, script, UpdateVariable, etc.)
    const customRe = safeCompileRegex(customStripPattern, 'gi');
    if (customRe) {
        text = text.replace(customRe, '\n');
    } else {
        text = text
            .replace(/<think>[\s\S]*?<\/think>/gi, '\n')
            .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '\n')
            .replace(/<style[\s\S]*?<\/style>/gi, '\n')
            .replace(/<script[\s\S]*?<\/script>/gi, '\n')
            .replace(/<details[\s\S]*?<\/details>/gi, '\n');
    }

    // 3. Remove fenced JSON/HTML/CSS blocks often used by status bars / trackers
    text = text.replace(/```(?:html|css|json|xml|yaml|yml|status)\b[\s\S]*?```/gi, '\n');

    // 4. Preserve line breaks from block HTML tags, then remove remaining tags
    text = text
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(?:p|div|li|tr|h[1-6]|blockquote)>/gi, '\n')
        .replace(/<[^>]+>/g, '');

    // 5. Decode basic HTML entities
    text = text
        .replace(/&nbsp;/gi, ' ')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, "'")
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&amp;/gi, '&');

    // 6. Normalize whitespace
    text = text
        .replace(/\r\n?/g, '\n')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();

    return text;
}

const PLACEHOLDER_ONLY_RE =
    /^(?:\.{2,}|…+|—+|-+|_+|\*+|\[(?:empty|none|null|error)\]|（空）|\(空\)|null|undefined|nan)$/i;

const ERROR_PREFIX_RE =
    /^(?:(?:api\s*)?error\s*[:：]|request\s*failed|fetch\s*failed|network\s*error|timeout\b|timed\s*out\b|bad\s*gateway|service\s*unavailable|internal\s*server\s*error|gateway\s*timeout|rate\s*limit|too\s*many\s*requests|quota\s*exceeded|invalid\s*api\s*key|unauthorized\b|forbidden\b|empty\s*response|no\s*response|generation\s*failed|blocked\s*by|content\s*filter|prohibited_content|HTTP\s*(?:Error\s*)?[45]\d{2}\b|[45]\d{2}\s+(?:Bad\s+Gateway|Gateway\s+Time-?out|Service\s+Unavailable|Too\s+Many\s+Requests|Internal\s+Server\s+Error|Unauthorized|Forbidden|Not\s+Found)\b|请求失败|生成失败|输出失败|接口报错|接口错误|接口异常|网络错误|网络连接失败|连接超时|请求超时|服务器错误|服务器繁忙|额度不足|余额不足|无有效响应|空回复|内容被拦截|触发安全过滤|模型返回为空|API\s*(?:错误|报错|异常|超时|返回为空))/i;

const ERROR_BODY_RE =
    /(?:Failed to fetch|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|ERR_CONNECTION|socket hang up|PROHIBITED_CONTENT|NO_CANDIDATES|Chat completion error|Proxy error|502 Bad Gateway|503 Service Unavailable|504 Gateway Time-?out|429 Too Many Requests)/i;

/**
 * Validate whether an AI story message represents a genuinely completed output suitable
 * for scanning and Secondary API calls.
 * Detects:
 *  1) Empty / missing / system / error-flagged messages
 *  2) Placeholder-only messages ("...", "…", etc.)
 *  3) Unclosed <think>/<thinking> blocks (mid-reasoning disconnect with no actual story prose)
 *  4) Raw API / proxy / network error JSON or error banners printed into chat
 *  5) Effective prose length below `minChars` after stripping thinking/HTML/status-bar blocks
 *
 * @param {object} msg
 * @param {{ stripTagsRegex?: string, minChars?: number }} [opts]
 * @returns {{ valid: boolean, shortReason: string, reason: string, cleanedText: string, effectiveLength: number }}
 */
export function validateStoryMessageForScan(msg, { stripTagsRegex = '', minChars = 15 } = {}) {
    if (!msg || typeof msg !== 'object') {
        return { valid: false, shortReason: '无消息', reason: '消息对象不存在', cleanedText: '', effectiveLength: 0 };
    }
    if (msg.is_system) {
        return { valid: false, shortReason: '系统消息', reason: '系统提示消息不参与扫描', cleanedText: '', effectiveLength: 0 };
    }
    if (msg.extra?.error || msg.extra?.api === 'error' || msg.extra?.isSmallSys) {
        return { valid: false, shortReason: '生成报错', reason: '消息带有错误或系统标记', cleanedText: '', effectiveLength: 0 };
    }

    const raw = String(msg.mes || '').trim();
    if (!raw) {
        return { valid: false, shortReason: '空回复', reason: '正文为空（输出失败）', cleanedText: '', effectiveLength: 0 };
    }
    if (PLACEHOLDER_ONLY_RE.test(raw)) {
        return { valid: false, shortReason: '空占位符', reason: '正文仅包含占位符', cleanedText: '', effectiveLength: 0 };
    }

    // Handle unclosed <think>/<thinking> tags (e.g. main model disconnected mid-thought)
    let rawForClean = raw;
    let hadUnclosedThink = false;
    if (/<(?:think|thinking)\b[^>]*>/i.test(rawForClean) && !/<\/(?:think|thinking)>/i.test(rawForClean)) {
        hadUnclosedThink = true;
        rawForClean = rawForClean.replace(/<(?:think|thinking)\b[^>]*>[\s\S]*$/i, '').trim();
    }

    // Check raw JSON error payload returned directly as message text
    if (raw.startsWith('{') && raw.endsWith('}') && raw.length < 1500) {
        try {
            const parsed = JSON.parse(raw);
            if (
                parsed &&
                typeof parsed === 'object' &&
                ('error' in parsed || 'statusCode' in parsed || ('code' in parsed && 'message' in parsed))
            ) {
                return {
                    valid: false,
                    shortReason: '接口报错',
                    reason: '正文为接口错误 JSON',
                    cleanedText: '',
                    effectiveLength: 0,
                };
            }
        } catch {
            // not valid JSON
        }
    }

    const cleanedText = cleanMessageText(rawForClean, stripTagsRegex);
    if (!cleanedText) {
        return {
            valid: false,
            shortReason: hadUnclosedThink ? '思考中断' : '无有效正文',
            reason: hadUnclosedThink
                ? '思考块未闭合且无正文内容（主模型中途断流）'
                : '剥离思考块/状态栏标签后无有效正文',
            cleanedText: '',
            effectiveLength: 0,
        };
    }

    if (PLACEHOLDER_ONLY_RE.test(cleanedText)) {
        return {
            valid: false,
            shortReason: '空占位符',
            reason: '清洗后仅剩占位符',
            cleanedText,
            effectiveLength: 0,
        };
    }

    // Detect proxy/API error text printed into message (guard length < 500 to never false-positive on story prose)
    if (cleanedText.length < 500) {
        if (ERROR_PREFIX_RE.test(cleanedText) || (cleanedText.length < 350 && ERROR_BODY_RE.test(cleanedText))) {
            return {
                valid: false,
                shortReason: '输出报错',
                reason: '检测到主 API 或中转报错文本，已自动跳过',
                cleanedText,
                effectiveLength: 0,
            };
        }
    }

    // Count meaningful characters (excluding whitespace and punctuation/symbols)
    const effectiveLength = cleanedText.replace(/[\s\p{P}\p{S}]/gu, '').length;
    const threshold = Math.max(0, Number(minChars) || 0);
    if (threshold > 0 && effectiveLength < threshold) {
        return {
            valid: false,
            shortReason: `正文过短(${effectiveLength}字)`,
            reason: `有效正文仅 ${effectiveLength} 字（低于阈值 ${threshold} 字），视为输出失败/不完整`,
            cleanedText,
            effectiveLength,
        };
    }

    return {
        valid: true,
        shortReason: '',
        reason: '',
        cleanedText,
        effectiveLength,
    };
}

/**
 * Truncate text smartly keeping beginning & end if it exceeds maxChars.
 * @param {string} text
 * @param {number} maxChars
 * @returns {string}
 */
export function truncateText(text, maxChars = 4200) {
    if (!text || text.length <= maxChars) return text || '';
    const head = Math.floor(maxChars * 0.65);
    const tail = Math.max(200, maxChars - head - 30);
    return `${text.slice(0, head)}\n...[中间省略]...\n${text.slice(-tail)}`;
}

/**
 * Robustly extract a JSON object from LLM text output (handles code fences, prose wrappers, trailing commas).
 * @param {string} raw
 * @returns {{ ok: boolean, data?: any, error?: string }}
 */
export function extractJsonFromLlmOutput(raw) {
    if (!raw || typeof raw !== 'string') {
        return { ok: false, error: '副 API 返回内容为空' };
    }

    const candidates = [];
    const trimmed = raw.trim();
    candidates.push(trimmed);

    // Fenced code blocks
    const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
    let m;
    while ((m = fenceRe.exec(trimmed)) !== null) {
        if (m[1]?.trim()) candidates.push(m[1].trim());
    }

    // Outermost { ... } slice
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
        candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
    }

    let lastErr = '无法解析 JSON';
    for (const cand of candidates) {
        try {
            return { ok: true, data: JSON.parse(cand) };
        } catch (err) {
            lastErr = err?.message || lastErr;
            // Retry after removing trailing commas before } or ]
            try {
                const fixed = cand.replace(/,\s*([}\]])/g, '$1');
                return { ok: true, data: JSON.parse(fixed) };
            } catch {
                // continue to next candidate
            }
        }
    }

    return { ok: false, error: `JSON 解析失败: ${lastErr}` };
}

/**
 * Normalize a name or keyword for loose comparison.
 * @param {string} name
 * @returns {string}
 */
export function normalizeName(name) {
    if (!name || typeof name !== 'string') return '';
    return name
        .trim()
        .toLowerCase()
        .replace(/[\s·•・\-_'"“”‘’()（）\[\]【】]/g, '');
}

/**
 * Validate whether a keyword is meaningful enough for text matching.
 * @param {string} kw
 * @returns {boolean}
 */
export function isValidMatchKeyword(kw) {
    if (!kw || typeof kw !== 'string') return false;
    const t = kw.trim();
    if (!t) return false;
    if (COMMON_STOP_WORDS.has(t.toLowerCase())) return false;
    // Ignore regex-style ST lore keys like /foo/i unless we unwrap them elsewhere
    if (t.length === 1) return false;
    if (/^[a-z0-9]+$/i.test(t) && t.length < 3) return false;
    return true;
}

/**
 * Extract an explicit character name from the top of a lorebook entry's content
 * (e.g. "姓名：陈默", "全名：橘 栞", "<character_profile name="橘栞">").
 * @param {string} content
 * @returns {string}
 */
export function extractNameFromContent(content) {
    if (!content || typeof content !== 'string') return '';
    const head = content.slice(0, 700);

    // <character_profile name="橘栞"> or <character name="陈默">
    const xmlMatch = head.match(/<(?:character_profile|character|npc|profile)\b[^>]*\bname\s*=\s*["']([^"']{2,18})["']/i);
    if (xmlMatch?.[1]) {
        return xmlMatch[1].trim().replace(/\s+/g, '');
    }

    // Explicit name field: 姓名 / 全名 / 名字 / 本名 / Name
    const fieldMatch = head.match(/(?:^|\n)\s*(?:[\-\*•]\s*)?(?:\*\*)?(?:全名|姓名|本名|名字|角色名|人物名|Name)(?:\*\*)?\s*[:：]\s*([^\n，,；;（(【\[/｜|]{2,20})/i);
    if (fieldMatch?.[1]) {
        const cleaned = fieldMatch[1].replace(/\*\*/g, '').trim();
        // Compact CJK spaced names like "橘 栞" -> "橘栞"
        if (/^[\u4e00-\u9fff\s]{2,10}$/.test(cleaned)) {
            return cleaned.replace(/\s+/g, '');
        }
        return cleaned;
    }

    return '';
}

/**
 * Clean a lorebook comment/title into a readable display character name.
 * Handles common Chinese ST naming patterns:
 * - "02_核心女主A_橘栞" -> "橘栞"
 * - "重要角色-陈默（刑警）" -> "陈默"
 * - "女主1：林清婉_详细设定" -> "林清婉"
 * - "【配角】周明远 - 背景" -> "周明远"
 * @param {string} comment
 * @param {string[]} keys
 * @param {string} [content]
 * @returns {string}
 */
export function deriveDisplayName(comment, keys = [], content = '') {
    const cleanComment = (comment || '').trim();
    const cleanKeys = (Array.isArray(keys) ? keys : [])
        .map((k) => String(k || '').trim())
        .filter((k) => k && !k.startsWith('/'));

    // 1. Check explicit name from content first when comment is long/structured
    const contentName = extractNameFromContent(content);

    // 2. Clean structured prefixes/suffixes from comment
    let stripped = cleanComment
        // Strip leading numbering: "01_", "02.", "1-"
        .replace(/^(?:\d+[._\-\s]+)+/, '')
        // Strip bracketed role tags: "[重要角色]", "【核心女主A】", "(配角)"
        .replace(/^(?:[\[【(（][^\]】)）]{1,16}[\]】)）]\s*[-_：:·\s]*)+/, '')
        // Strip text role prefixes: "核心女主A_", "重要角色-", "主要角色_", "可攻略女主1：", "NPC-"
        .replace(
            /^(?:核心|主要|重要|可攻略|主线|支线|隐藏|原创)?(?:女主|男主|主角|配角|反派|角色|人物|NPC|Char)[A-Za-z0-9一二三四五六七八九十]*\s*[-_：:·\s]+/i,
            '',
        )
        // Strip trailing parenthetical notes: "（刑警）", "(背景)"
        .replace(/\s*[（(][^）)]{1,20}[）)]\s*$/, '')
        // Strip trailing section suffixes: "_人设", "-身世背景", "的设定", "档案"
        .replace(
            /\s*[-_·\s]*(?:详细)?(?:人设|设定|档案|资料|简介|介绍|身世|背景|经历|关系|人际关系|人物卡|基础信息)+$/,
            '',
        )
        .trim();

    // If stripped still contains an underscore/dash separator with a short trailing name (e.g. "青梅_橘栞")
    const splitTail = stripped.match(/^.{2,14}[_\-—·]\s*([\u4e00-\u9fffA-Za-z·]{2,10})$/);
    if (splitTail && contentName && normalizeName(splitTail[1]) === normalizeName(contentName)) {
        stripped = splitTail[1];
    } else if (splitTail && cleanKeys.some((k) => normalizeName(k) === normalizeName(splitTail[1]))) {
        stripped = splitTail[1];
    }

    // Prefer explicit contentName if it appears inside the comment or keys (ultra-reliable!)
    if (contentName) {
        const normContent = normalizeName(contentName);
        if (
            !stripped ||
            normalizeName(cleanComment).includes(normContent) ||
            cleanKeys.some((k) => normalizeName(k) === normContent)
        ) {
            return contentName;
        }
    }

    // If stripped is still long/complex, check if one of the keys appears verbatim inside comment
    if (stripped.length > 10 && cleanKeys.length) {
        const normComment = normalizeName(cleanComment);
        const keyInComment = cleanKeys.find(
            (k) => k.length >= 2 && k.length <= 12 && normComment.includes(normalizeName(k)),
        );
        if (keyInComment) return keyInComment;
    }

    if (stripped) return stripped;
    if (contentName) return contentName;
    if (cleanKeys.length) return cleanKeys[0];
    return cleanComment || '未命名词条';
}

/**
 * Strip technical metadata/template wrappers (HTML comments, EJS tags, XML profile wrappers)
 * and resolve {{user}} macro for clean reader-friendly display.
 * @param {string} rawText
 * @param {string} [userName]
 * @returns {string}
 */
export function sanitizeLoreForDisplay(rawText, userName = '') {
    if (!rawText || typeof rawText !== 'string') return '';
    let text = rawText;

    // Remove HTML comments like <!-- Lorebook Metadata ... -->
    text = text.replace(/<!--[\s\S]*?-->/g, '');
    // Remove EJS control blocks like <% if (...) { %> / <% } %>
    text = text.replace(/<%[\s\S]*?%>/g, '');
    // Remove outer XML wrapper tags like <character_profile ...> or </character_profile>
    text = text.replace(/<\/?[a-zA-Z][a-zA-Z0-9_-]*(?:\s+[^>]*)?>/g, '');

    if (userName && userName.trim()) {
        text = text.replace(/\{\{\s*user\s*\}\}/gi, userName.trim());
    }

    return text
        .replace(/\r\n?/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/**
 * Clean single-line preview snippet for collapsed character cards.
 * @param {string} rawText
 * @param {string} [userName]
 * @param {number} [maxLen]
 * @returns {string}
 */
export function buildLorePreviewText(rawText, userName = '', maxLen = 88) {
    const clean = sanitizeLoreForDisplay(rawText, userName)
        .replace(/^#{1,6}\s*/gm, '')
        .replace(/^[\[【][^\]】]{1,20}[\]】]\s*$/gm, '')
        .replace(/^[\-\*•]\s*/gm, '')
        .replace(/\*\*(.*?)\*\*/g, '$1')
        .replace(/\s+/g, ' ')
        .trim();
    return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean;
}

/**
 * Apply safe inline markdown styling (bold) on ALREADY HTML-escaped text.
 * @param {string} escapedText
 * @returns {string}
 */
function formatInlineEscaped(escapedText) {
    return escapedText.replace(/\*\*(.+?)\*\*/g, '<strong class="stsc-lore-strong">$1</strong>');
}

/**
 * Unpack dense single-line lorebook strings packed with semicolons/pipes or inline [Section] markers
 * so even raw compressed lorebook text reads cleanly without walls of crammed characters.
 * @param {string} text
 * @returns {string}
 */
function unpackCompactLoreText(text) {
    if (!text) return '';
    const out = [];
    for (const rawLine of text.split('\n')) {
        let line = rawLine.trim();
        if (!line) {
            out.push('');
            continue;
        }
        // Break inline section markers like "...。 【身世背景】..." into separate lines
        line = line.replace(/([^\n])\s*(【[^】]{2,14}】)\s*/g, '$1\n$2\n');

        // Split compact multi-KV single lines separated by ； / ; / ｜ / | (e.g. "姓名：A；年龄：18；背景：...")
        for (const sub of line.split('\n')) {
            const s = sub.trim();
            if (!s) continue;
            const sepParts = s.split(/\s*[；;｜|]\s*/);
            const kvHits = sepParts.filter((p) =>
                /^(?:\*\*)?[^:：*。！？\s]{1,14}(?:\*\*)?\s*[:：]\s*\S+/.test(p),
            ).length;
            if (sepParts.length >= 2 && kvHits >= 2) {
                for (const p of sepParts) {
                    if (p.trim()) out.push(p.trim());
                }
            } else {
                out.push(s);
            }
        }
    }
    return out.join('\n');
}

/**
 * Convert raw World Info / Character Card markdown/YAML/bracket text into
 * clean, spacious, XSS-safe HTML blocks for comfortable reading on mobile & desktop.
 * @param {string} rawText
 * @param {string} [userName]
 * @returns {string}
 */
export function formatLoreToHtml(rawText, userName = '') {
    const cleaned = unpackCompactLoreText(sanitizeLoreForDisplay(rawText, userName));
    if (!cleaned) return '';

    const lines = cleaned.split('\n');
    const blocks = [];
    let paragraphBuf = [];

    const flushParagraph = () => {
        if (!paragraphBuf.length) return;
        const joined = paragraphBuf.join('\n');
        blocks.push(`<p class="stsc-lore-p">${formatInlineEscaped(escapeHtml(joined)).replace(/\n/g, '<br>')}</p>`);
        paragraphBuf = [];
    };

    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) {
            flushParagraph();
            continue;
        }

        // Horizontal divider
        if (/^[-=*_]{3,}$/.test(line)) {
            flushParagraph();
            blocks.push('<hr class="stsc-lore-hr" />');
            continue;
        }

        // Markdown heading: # / ## / ###
        const mdHeading = line.match(/^#{1,6}\s+(.+)$/);
        if (mdHeading) {
            flushParagraph();
            const title = mdHeading[1].replace(/\*\*/g, '').trim();
            blocks.push(`<div class="stsc-lore-h">${escapeHtml(title)}</div>`);
            continue;
        }

        // Standalone bracketed section heading: [基础信息] / 【外貌特征】
        const bracketHeading = line.match(/^(?:[■◆●▪★]\s*)?[\[【]([^\]】]{1,28})[\]】]\s*[:：]?$/);
        if (bracketHeading) {
            flushParagraph();
            blocks.push(`<div class="stsc-lore-h">${escapeHtml(bracketHeading[1].trim())}</div>`);
            continue;
        }

        // Numbered item: 1. xxx / 2、xxx
        const numMatch = line.match(/^(\d+[.、)）])\s+(.+)$/);
        if (numMatch) {
            flushParagraph();
            const body = numMatch[2].trim();
            const kv = body.match(/^(?:\*\*)?([^:：*]{1,18})(?:\*\*)?\s*[:：]\s*(.+)$/);
            if (kv) {
                blocks.push(
                    `<div class="stsc-lore-li"><span class="stsc-lore-num">${escapeHtml(numMatch[1])}</span><span class="stsc-lore-li-text"><span class="stsc-lore-k">${escapeHtml(kv[1].trim())}：</span>${formatInlineEscaped(escapeHtml(kv[2].trim()))}</span></div>`,
                );
            } else {
                blocks.push(
                    `<div class="stsc-lore-li"><span class="stsc-lore-num">${escapeHtml(numMatch[1])}</span><span class="stsc-lore-li-text">${formatInlineEscaped(escapeHtml(body))}</span></div>`,
                );
            }
            continue;
        }

        // Bullet item (- / * / • / ·) -> check if it's a Key: Value attribute
        const bulletMatch = line.match(/^[\-\*•·▪]\s+(.+)$/);
        if (bulletMatch) {
            flushParagraph();
            const body = bulletMatch[1].trim();
            const kv = body.match(/^(?:\*\*)?([^:：*]{1,18})(?:\*\*)?\s*[:：]\s*(.+)$/);
            if (kv) {
                blocks.push(
                    `<div class="stsc-lore-kv"><span class="stsc-lore-k">${escapeHtml(kv[1].trim())}</span><span class="stsc-lore-v">${formatInlineEscaped(escapeHtml(kv[2].trim()))}</span></div>`,
                );
            } else {
                blocks.push(
                    `<div class="stsc-lore-li"><span class="stsc-lore-bullet">•</span><span class="stsc-lore-li-text">${formatInlineEscaped(escapeHtml(body))}</span></div>`,
                );
            }
            continue;
        }

        // Plain Key: Value line (e.g. 姓名：橘栞 / **身份**：学生会长)
        const plainKv = line.match(/^(?:\*\*)?([^:：*。！？；，,\s][^:：*。！？]{0,16})(?:\*\*)?\s*[:：]\s*(.+)$/);
        if (plainKv && !/^https?$/i.test(plainKv[1].trim())) {
            flushParagraph();
            blocks.push(
                `<div class="stsc-lore-kv"><span class="stsc-lore-k">${escapeHtml(plainKv[1].trim())}</span><span class="stsc-lore-v">${formatInlineEscaped(escapeHtml(plainKv[2].trim()))}</span></div>`,
            );
            continue;
        }

        // Regular prose line (split long dense paragraphs nicely per line if preceded by sentence end)
        if (paragraphBuf.length > 0) {
            flushParagraph();
        }
        paragraphBuf.push(line);
    }

    flushParagraph();
    return blocks.join('');
}

/**
 * Split lorebook text into public text and hidden/spoiler blocks.
 * @param {string} content
 * @param {string} spoilerPatternStr
 * @returns {{ publicText: string, hiddenBlocks: string[] }}
 */
export function splitSpoilerContent(content, spoilerPatternStr) {
    const text = String(content || '').trim();
    if (!text) return { publicText: '', hiddenBlocks: [] };

    const re = safeCompileRegex(spoilerPatternStr, 'gi');
    if (!re) return { publicText: text, hiddenBlocks: [] };

    const hiddenBlocks = [];
    const publicText = text
        .replace(re, (match) => {
            const cleaned = match
                .replace(/^<(?:secret|hidden)>/i, '')
                .replace(/<\/(?:secret|hidden)>$/i, '')
                .trim();
            if (cleaned) hiddenBlocks.push(cleaned);
            return '';
        })
        .replace(/\n{3,}/g, '\n\n')
        .trim();

    return { publicText, hiddenBlocks };
}

/**
 * Normalize an OpenAI-compatible base URL to the `/chat/completions` and `/models` endpoints.
 * @param {string} rawUrl
 * @returns {{ chatCompletionsUrl: string, modelsUrl: string }}
 */
export function resolveOpenAiEndpoints(rawUrl) {
    let url = String(rawUrl || '').trim().replace(/\/+$/, '');
    if (!url) return { chatCompletionsUrl: '', modelsUrl: '' };

    if (/\/chat\/completions$/i.test(url)) {
        const base = url.replace(/\/chat\/completions$/i, '');
        return {
            chatCompletionsUrl: url,
            modelsUrl: `${base}/models`,
        };
    }

    if (/\/v\d+(?:beta\d*)?$/i.test(url) || /\/openai$/i.test(url)) {
        return {
            chatCompletionsUrl: `${url}/chat/completions`,
            modelsUrl: `${url}/models`,
        };
    }

    // Default append /v1/...
    return {
        chatCompletionsUrl: `${url}/v1/chat/completions`,
        modelsUrl: `${url}/v1/models`,
    };
}

/**
 * Format a character record (including dynamic changes & history) as a clean SillyTavern lorebook text block.
 * @param {object} record
 * @param {string} [staticContent]
 * @returns {string}
 */
export function formatCharacterForExport(record, staticContent = '') {
    const lines = [];
    lines.push(`# ${record.name}`);
    if (record.aliases?.length) {
        lines.push(`别名/称呼：${record.aliases.join('、')}`);
    }
    const dyn = record.dynamic || {};
    const fieldMap = [
        ['identity', '当前身份'],
        ['age', '当前年龄'],
        ['appearance', '外貌特征'],
        ['relationship', '与User关系'],
        ['status', '当前状态'],
        ['location', '当前去向'],
        ['notes', '补充备注'],
    ];
    for (const [k, label] of fieldMap) {
        if (dyn[k]) lines.push(`${label}：${dyn[k]}`);
    }
    if (record.baseSummary) {
        lines.push('');
        lines.push(`基础简介：${record.baseSummary}`);
    }
    if (staticContent) {
        lines.push('');
        lines.push('【原始设定】');
        lines.push(staticContent.trim());
    }
    if (record.history?.length) {
        lines.push('');
        lines.push('【剧情经历与变化】');
        for (const h of record.history) {
            lines.push(`- [第${h.floor + 1}楼] ${h.summary}`);
        }
    }
    return lines.join('\n').trim();
}

/**
 * Deep clone plain JSON-serializable object safely.
 * @template T
 * @param {T} obj
 * @returns {T}
 */
export function deepClone(obj) {
    return JSON.parse(JSON.stringify(obj));
}
