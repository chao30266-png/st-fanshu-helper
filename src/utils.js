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
 * Clean a lorebook comment/title into a readable display name (e.g. "02_核心女主A_橘栞" -> "橘栞" or "核心女主A_橘栞").
 * Keeps original comment separately.
 * @param {string} comment
 * @param {string[]} keys
 * @returns {string}
 */
export function deriveDisplayName(comment, keys = []) {
    const cleanComment = (comment || '').trim();
    const cleanKeys = (Array.isArray(keys) ? keys : [])
        .map((k) => String(k || '').trim())
        .filter((k) => k && !k.startsWith('/'));

    // If first primary key looks like a concise personal name (2-12 chars), prefer it if comment looks prefixed/long
    if (cleanKeys.length > 0) {
        const firstKey = cleanKeys[0];
        if (!cleanComment) return firstKey;
        if (cleanComment.length > 14 && firstKey.length >= 2 && firstKey.length <= 16) {
            return firstKey;
        }
    }

    if (!cleanComment) return '未命名词条';

    // Strip common author prefixes like "[NPC]", "【人物】", "角色-", "01_"
    const stripped = cleanComment
        .replace(/^(?:[\[【(（]\s*(?:npc|角色|人物|女主|男主|配角|反派|人物卡|档案)\s*[\]】)）]\s*)/i, '')
        .replace(/^(?:\d+[._\-\s]+)/, '')
        .replace(/^(?:npc|角色|人物)\s*[:：\-_]\s*/i, '')
        .trim();

    return stripped || cleanComment;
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
