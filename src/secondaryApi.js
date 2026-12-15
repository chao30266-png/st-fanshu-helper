import { SCHEDULE_STATUS } from './constants.js';
import {
    cleanMessageText,
    deepClone,
    extractJsonFromLlmOutput,
    generateId,
    normalizeName,
    resolveOpenAiEndpoints,
    sanitizeLoreForDisplay,
    splitSpoilerContent,
    truncateText,
} from './utils.js';
import { findCharacterIdByName, touchLoreCharacterInSnapshot } from './lorebook.js';
import { mergeCharacterRecords } from './state.js';

/**
 * Secondary API transport (OpenAI-compatible custom endpoint + ST Connection Manager Profile)
 * plus precision extraction prompt & pure delta merger.
 */

/**
 * List available SillyTavern Connection Manager profiles.
 * @param {object} context
 * @returns {Array<{ id: string, name: string, api?: string, model?: string }>}
 */
export function getConnectionProfiles(context) {
    const profiles = context?.extensionSettings?.connectionManager?.profiles;
    if (!Array.isArray(profiles)) return [];
    return profiles
        .filter((p) => p && p.id)
        .map((p) => ({
            id: String(p.id),
            name: String(p.name || p.id),
            api: p.api || '',
            model: p.model || '',
        }));
}

/**
 * Check whether secondary API is currently configured and ready to call.
 * @param {object} context
 * @param {object} settings
 * @returns {{ ready: boolean, reason?: string }}
 */
export function isSecondaryApiReady(context, settings) {
    if (!settings) return { ready: false, reason: '插件设置未初始化' };

    if (settings.apiMode === 'profile') {
        if (!settings.profileId) {
            return { ready: false, reason: '未选择酒馆连接配置（Connection Profile）' };
        }
        if (!context?.ConnectionManagerRequestService?.sendRequest) {
            return {
                ready: false,
                reason: '当前酒馆版本不支持 ConnectionManagerRequestService，请改用独立副 API 配置',
            };
        }
        return { ready: true };
    }

    const cfg = settings.customApi || {};
    if (!cfg.baseUrl?.trim()) return { ready: false, reason: '未填写副 API 地址（Base URL）' };
    if (!cfg.model?.trim()) return { ready: false, reason: '未填写副 API 模型名（Model）' };
    return { ready: true };
}

/**
 * Fetch available model IDs from a custom OpenAI-compatible endpoint.
 * @param {object} customApi
 * @returns {Promise<string[]>}
 */
export async function fetchCustomModels(customApi) {
    const { modelsUrl } = resolveOpenAiEndpoints(customApi?.baseUrl || '');
    if (!modelsUrl) throw new Error('请先填写副 API 地址（Base URL）');

    const headers = { Accept: 'application/json' };
    if (customApi?.apiKey?.trim()) {
        headers.Authorization = `Bearer ${customApi.apiKey.trim()}`;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
        const res = await fetch(modelsUrl, {
            method: 'GET',
            headers,
            signal: controller.signal,
        });
        if (!res.ok) {
            const body = await res.text().catch(() => '');
            throw new Error(`HTTP ${res.status}: ${body.slice(0, 180)}`);
        }
        const json = await res.json();
        const rawList = Array.isArray(json?.data)
            ? json.data
            : Array.isArray(json?.models)
              ? json.models
              : [];
        return rawList
            .map((m) => (typeof m === 'string' ? m : m?.id || m?.name || ''))
            .filter(Boolean)
            .sort((a, b) => a.localeCompare(b));
    } catch (err) {
        if (err?.name === 'AbortError') {
            throw new Error('拉取模型超时，请检查网络或 API 地址');
        }
        if (err instanceof TypeError) {
            throw new Error(
                '浏览器请求失败（可能是跨域 CORS 限制或地址不可达）。如遇跨域限制，可改用“酒馆连接配置 Profile”模式通过酒馆后端代理转发。',
            );
        }
        throw err;
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Dispatch a chat-completions request via the configured Secondary API.
 * Never touches the user's Main API.
 * @param {object} context
 * @param {object} settings
 * @param {Array<{ role: string, content: string }>} messages
 * @param {AbortSignal} [externalSignal]
 * @returns {Promise<string>}
 */
export async function callSecondaryApi(context, settings, messages, externalSignal) {
    const readiness = isSecondaryApiReady(context, settings);
    if (!readiness.ready) {
        throw new Error(readiness.reason);
    }

    const maxTokens = Number(settings?.customApi?.maxTokens) || 1800;

    if (settings.apiMode === 'profile') {
        const res = await context.ConnectionManagerRequestService.sendRequest(
            settings.profileId,
            messages,
            maxTokens,
            {
                stream: false,
                signal: externalSignal,
                extractData: true,
                includePreset: false,
                includeInstruct: false,
            },
        );
        if (typeof res === 'string') return res;
        if (typeof res?.content === 'string') return res.content;
        if (typeof res?.choices?.[0]?.message?.content === 'string') {
            return res.choices[0].message.content;
        }
        if (typeof res?.text === 'string') return res.text;
        throw new Error('酒馆连接配置返回了无法识别的响应格式');
    }

    // Custom OpenAI-compatible endpoint
    const cfg = settings.customApi || {};
    const { chatCompletionsUrl } = resolveOpenAiEndpoints(cfg.baseUrl);
    const timeoutMs = Math.max(8000, Number(cfg.timeoutMs) || 45000);

    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
        if (externalSignal.aborted) controller.abort();
        else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
        const headers = {
            'Content-Type': 'application/json',
            Accept: 'application/json',
        };
        if (cfg.apiKey?.trim()) {
            headers.Authorization = `Bearer ${cfg.apiKey.trim()}`;
        }

        const payload = {
            model: cfg.model.trim(),
            messages,
            temperature: Number.isFinite(Number(cfg.temperature)) ? Number(cfg.temperature) : 0.2,
            max_tokens: maxTokens,
            stream: false,
        };

        const res = await fetch(chatCompletionsUrl, {
            method: 'POST',
            headers,
            body: JSON.stringify(payload),
            signal: controller.signal,
        });

        if (!res.ok) {
            const errText = await res.text().catch(() => '');
            throw new Error(`副 API 返回 HTTP ${res.status}: ${errText.slice(0, 240)}`);
        }

        const data = await res.json();
        const content =
            data?.choices?.[0]?.message?.content ??
            data?.choices?.[0]?.text ??
            data?.content?.[0]?.text ??
            '';

        if (typeof content !== 'string' || !content.trim()) {
            throw new Error('副 API 响应中未包含文本内容');
        }
        return content;
    } catch (err) {
        if (err?.name === 'AbortError') {
            throw new Error(externalSignal?.aborted ? '分析已取消' : '副 API 请求超时');
        }
        if (err instanceof TypeError) {
            throw new Error(
                '无法连接副 API（可能是跨域 CORS 限制或地址错误）。建议检查 URL，或改用“酒馆连接配置 Profile”模式。',
            );
        }
        throw err;
    } finally {
        clearTimeout(timer);
        if (externalSignal) {
            externalSignal.removeEventListener('abort', onExternalAbort);
        }
    }
}

/**
 * Run a lightweight connectivity check on the configured secondary API.
 * @param {object} context
 * @param {object} settings
 * @returns {Promise<string>}
 */
export async function testSecondaryApiConnection(context, settings) {
    const reply = await callSecondaryApi(context, settings, [
        { role: 'system', content: 'You are a connectivity test endpoint. Reply with {"ok":true}.' },
        { role: 'user', content: 'Reply with {"ok":true} only.' },
    ]);
    return reply.trim().slice(0, 120);
}

/**
 * Gather cleaned context window ending at targetIndex:
 * up to (contextTurns) preceding turns + target turn.
 * @param {object} context
 * @param {number} targetIndex
 * @param {object} settings
 * @returns {Array<{ floor: number, role: string, name: string, text: string }>}
 */
export function buildConversationWindow(context, targetIndex, settings) {
    const chat = Array.isArray(context?.chat) ? context.chat : [];
    if (targetIndex < 0 || targetIndex >= chat.length) return [];

    const extraBack = Math.max(1, Math.min(4, Number(settings?.contextTurns) || 2));
    const startIdx = Math.max(0, targetIndex - extraBack);
    const maxChars = Math.max(1000, Number(settings?.maxMessageChars) || 4200);
    const stripPattern = settings?.stripTagsRegex || '';

    const items = [];
    for (let i = startIdx; i <= targetIndex; i++) {
        const msg = chat[i];
        if (!msg || msg.is_system) continue;
        const cleaned = cleanMessageText(msg.mes || '', stripPattern);
        if (!cleaned) continue;
        const limit = i === targetIndex ? maxChars : Math.floor(maxChars * 0.55);
        items.push({
            floor: i,
            role: msg.is_user ? 'User' : 'AI',
            name: msg.name || (msg.is_user ? context.name1 || 'User' : context.name2 || 'Char'),
            text: truncateText(cleaned, limit),
        });
    }
    return items;
}

/**
 * Build the structured extraction prompt for the secondary API.
 * Implements:
 * - Explicit User identity anchor & pronoun disambiguation
 * - 4-point whitelist + 4-point blacklist for User schedules
 * - Tentative invitation vs confirmed appointment state machine
 * - Mandatory verbatim evidence quotes to suppress hallucination
 * - Worldbook non-character rejection + alias mapping + dynamic NPC creation + character delta tracking + identity merge
 */
export function buildAnalysisMessages({
    context,
    settings,
    baseSnapshot,
    loreIndex,
    localHits,
    targetIndex,
}) {
    const userName = String(context?.name1 || 'User').trim();
    const charName = String(context?.name2 || '').trim();
    const userPersona = truncateText(loreIndex?.userPersona || '', 420);
    const authorNote = truncateText(loreIndex?.authorNote || '', 600);

    // Compact existing schedules (only active/tentative + up to 8 most recent completed/cancelled for context)
    const activeSchedules = (baseSnapshot?.schedules || [])
        .filter((s) => s.status === SCHEDULE_STATUS.TENTATIVE || s.status === SCHEDULE_STATUS.CONFIRMED)
        .map((s) => ({
            id: s.id,
            title: s.title,
            type: s.type || 'appointment',
            status: s.status,
            time_text: s.time_text || '',
            resolved_time: s.resolved_time || '',
            location: s.location || '',
            participants: s.participants || [],
        }));

    // Local hit details (so secondary API can verify if they are real characters or places/rules)
    const localCandidates = (localHits || []).slice(0, 25).map((hit) => {
        const entry = loreIndex?.byId?.[hit.id];
        const tracked = baseSnapshot?.characters?.[hit.id];
        const snippetSource = entry?.content || tracked?.baseSummary || '';
        return {
            id: hit.id,
            name: hit.name,
            source: hit.source,
            comment: entry?.comment || '',
            matched_by: hit.matchedBy,
            snippet: truncateText(snippetSource, 160),
        };
    });

    // Known tracked characters (for alias matching, delta tracking, and merges)
    const trackedRoster = Object.values(baseSnapshot?.characters || {})
        .slice(0, 45)
        .map((c) => {
            const dynCompact = {};
            for (const [k, v] of Object.entries(c.dynamic || {})) {
                if (v) dynCompact[k] = v;
            }
            return {
                id: c.id,
                name: c.name,
                source: c.source,
                aliases: c.aliases || [],
                dynamic: Object.keys(dynCompact).length ? dynCompact : undefined,
            };
        });

    // Compact roster of other lorebook entries not locally hit (up to 150 compact lines for reliable matching)
    const localHitIdSet = new Set((localHits || []).map((h) => h.id));
    const trackedIdSet = new Set(Object.keys(baseSnapshot?.characters || {}));
    const untrackedLoreRoster = (loreIndex?.entries || [])
        .filter((e) => !localHitIdSet.has(e.id) && !trackedIdSet.has(e.id))
        .slice(0, 150)
        .map((e) => {
            const parts = [e.id, e.name];
            if (e.comment && normalizeName(e.comment) !== normalizeName(e.name)) {
                parts.push(truncateText(e.comment, 32));
            }
            return parts.join(' | ');
        });

    const windowMsgs = buildConversationWindow(context, targetIndex, settings);
    const dialogueText = windowMsgs
        .map((m) => {
            const tag = m.floor === targetIndex ? `【最新第${m.floor + 1}楼·重点分析】` : `【前文第${m.floor + 1}楼】`;
            return `${tag} [${m.role}:${m.name}]\n${m.text}`;
        })
        .join('\n\n---\n\n');

    const systemPrompt = `你是互动小说/跑团的后台数据提取引擎。你必须严格依据给定的对话内容，输出**唯一合法的 JSON 对象**，不要输出任何额外解释、寒暄或非 JSON 文字。

## 一、身份锚点（严格区分 User 与 NPC）
- User（玩家主角）姓名：${userName}
${charName ? `- 当前角色卡主角色：${charName}` : ''}
${userPersona ? `- User 设定摘要：${userPersona}` : ''}
- 人称判定规则：
  1. [User] 发言中的“我”指代 User（${userName}）。
  2. [AI] 正文旁白和 NPC 面向主角说话时的“你”或对应昵称/头衔，指代 User。
  3. 对话引号内 NPC 彼此交谈时的“你/我”不一定是 User，请结合说话对象判断。

## 二、User 日程提取规则（schedule_ops）
只提取**与 User 有关的未来安排或约定**：
【必须收录】
1. User 与他人达成的约定（见面、同行、约会、帮忙、交易）。
2. User 自己计划之后要做的事项。
3. 他人给 User 指派的任务，或 User 必须参加/面对的截止节点（考试、晚宴、考核、还款等）。
4. 他人向 User 发出但 User 尚未答应/表态的邀约 -> 必须将 status 设为 "tentative"（待确认）。
【必须排除】
1. 与 User 无关的纯 NPC 私人行程（除非邀请/要求 User 参与，或 User 明确决定去介入）。
2. 过去回忆、假设性对话、玩笑吐槽。
3. 此刻正在当下立即发生的动作（并非未来待办）。
4. 已有日程表中已存在且无变化的旧事项（严禁重复 add！）。
【跨轮联动与防幻觉】
- 若本轮 User 答应了上一轮的 tentative 邀约，必须用 op:"update" 指向原 id 并把 status 改为 "confirmed"；若拒绝则 op:"cancel"。
- 若已有日程在最新正文里已经演完/履约，用 op:"complete" 标记原 id。
- 每条 schedule_ops 必须填写 evidence（直接摘录本轮相关短句，25字以内）；找不到原文依据禁止凭空编造。
- 如无日程变化，schedule_ops 返回 []。

## 三、人物识别、动态建档与演化规则
1. mentioned_characters（最重要！先从正文直接抓人）：仔细通读【最新楼层·重点分析】的正文与对话，列出本楼**实际出场、发言、互动或被重点提及的所有具体人物**（不含 User 本人，排除无名路人/服务员），每项填 { "name": "正文中的角色姓名或固定称呼", "matched_id": "若能在下方 local_candidates / tracked_roster / untracked_lore_roster 中找到对应人物词条 ID 则填该 ID，不确定则留空字符串" }。**切勿漏掉主要角色！**
2. confirmed_present_ids：从 local_candidates、tracked_roster、untracked_lore_roster 中选出**最新楼层实际出场或被重点提及的真正「人物身份/人设档案」ID**。
3. rejected_non_character_ids：从 local_candidates 中严格剔除**所有不属于「单个具体人物身份档案」的词条 ID**，包括：
   - 多人合集总表（如《重要角色表》《人物总览》《登场人物列表》《关系总表》——请勿把总表当成单个角色！）
   - 角色的附属分析/机制/攻略类词条（如《XXX的心理分析》《XXX内心独白》《XXX好感阶段》《XXX行为逻辑》《XXX台词示例》《XXX剧情事件》《XXX日记/回忆》——即便标题包含人名也不是人物简介，必须剔除！）
   - 地点、场景、建筑、组织规则、世界观总表、物品道具、文风规范、状态栏模板、思维链指令等。
4. alias_matches：若最新楼层用简称/外号/头衔提到已知人物（local_candidates 未命中），输出 { "id", "matched_alias" }。
5. new_characters：${settings?.allowAutoCreateNpc ? '仅当 mentioned_characters 中有**确实不在任何已知世界书/列表里**、且有姓名/固定称呼和实质戏份的原创人物（排除一次性无名路人）时，为其建档；否则返回 []。' : '当前已关闭自动建档，请始终返回 []。'}
6. character_deltas：${settings?.trackCharacterChanges ? '仅当某人物在最新楼层发生了**明确且持久的变化**（外貌变化如剪发/留疤/换装特征、身份/职业/阵营变动、年龄增长、与User关系重大变化、重伤/失踪/被囚/死亡等状态变化、重要去向）时才输出增量字段；日常闲聊无实质变化请勿输出！仅填写发生变化的字段，未变化的字段省略。每条必须给 milestone 和原文 evidence。' : '当前已关闭变化追踪，请始终返回 []。'}
7. merges：若某个 source:"dynamic" 的神秘/代号角色在最新楼层揭晓真实身份为某个已知角色，输出 { "from_id", "into_id", "alias_to_add", "evidence" }；否则返回 []。
8. story_time：若最新楼层明确推进或交代了剧情内时间/日期（如“第4天 晚”、“周五 19:00”、“三年后秋”），输出更新后的简洁字符串，否则输出 null。

## 四、输出 JSON 结构（严格遵守键名）
{
  "story_time": null,
  "schedule_ops": [
    {
      "op": "add|update|complete|cancel",
      "id": "修改/完成/取消时必填已有id；add时省略",
      "title": "简洁事件标题",
      "type": "appointment|task|deadline|invitation",
      "status": "tentative|confirmed|done|cancelled",
      "time_text": "原文时间说法（如明晚7点、放学后）",
      "resolved_time": "换算后的明确时间锚点（无法推断可为空字符串）",
      "location": "地点（无则空字符串）",
      "participants": ["涉及的角色名，不含User"],
      "notes": "简短补充",
      "evidence": "原文短句依据"
    }
  ],
  "mentioned_characters": [{ "name": "角色姓名", "matched_id": "" }],
  "confirmed_present_ids": [],
  "rejected_non_character_ids": [],
  "alias_matches": [{ "id": "", "matched_alias": "" }],
  "new_characters": [
    {
      "name": "人物名",
      "aliases": [],
      "source": "dynamic|note",
      "summary": "简明初始人设简介",
      "identity": "",
      "appearance": "",
      "age": "",
      "relationship": "",
      "status": "",
      "location": "",
      "evidence": "原文依据"
    }
  ],
  "character_deltas": [
    {
      "id": "人物id或准确人物名",
      "changes": {
        "identity": "",
        "appearance": "",
        "age": "",
        "relationship": "",
        "status": "",
        "location": "",
        "notes": ""
      },
      "milestone": "一句话概括本次关键变化",
      "evidence": "原文依据"
    }
  ],
  "merges": []
}`;

    const userPayload = {
        current_story_time: baseSnapshot?.storyTime || '',
        existing_schedules: activeSchedules,
        local_candidates: localCandidates,
        tracked_roster: trackedRoster,
        untracked_lore_roster: untrackedLoreRoster,
        author_note_hint: authorNote || undefined,
    };

    const userPrompt = `【当前已知状态与候选词条 JSON】
${JSON.stringify(userPayload, null, 2)}

【对话文本】
${dialogueText}

请仅针对【最新第${targetIndex + 1}楼·重点分析】（结合前文与已知状态判断跨轮衔接）输出严格 JSON：`;

    return [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
    ];
}

/**
 * High-level helper: build prompt, call secondary API, parse JSON safely.
 * @param {object} params
 * @returns {Promise<{ parsed: object, raw: string }>}
 */
export async function runSecondaryAnalysis({
    context,
    settings,
    baseSnapshot,
    loreIndex,
    localHits,
    targetIndex,
    signal,
}) {
    const messages = buildAnalysisMessages({
        context,
        settings,
        baseSnapshot,
        loreIndex,
        localHits,
        targetIndex,
    });
    const raw = await callSecondaryApi(context, settings, messages, signal);
    const extracted = extractJsonFromLlmOutput(raw);
    if (!extracted.ok || !extracted.data || typeof extracted.data !== 'object') {
        throw new Error(extracted.error || '副 API 未返回有效的 JSON 对象');
    }
    return { parsed: extracted.data, raw };
}

/**
 * Pure function: merge parsed secondary API JSON result onto a cloned snapshot.
 * Keeps local-scan fallback intact if secondary API omitted valid character hits,
 * while removing explicitly rejected non-character lorebook hits.
 *
 * @param {object} params
 * @param {object} params.baseSnapshot  - ancestor snapshot before targetIndex
 * @param {object} params.parsed        - JSON returned by secondary API
 * @param {object} params.loreIndex     - current lore index
 * @param {Array}  params.localHits     - local scan hits on targetIndex
 * @param {number} params.targetIndex   - message index being analyzed
 * @param {number} params.swipeId       - active swipe_id of targetIndex
 * @param {string[]} params.ignoredIds  - per-char user-ignored IDs
 * @returns {{ snapshot: object, stats: { addedSchedules: number, updatedSchedules: number, newChars: number, deltas: number } }}
 */
export function applyAnalysisResult({
    baseSnapshot,
    parsed,
    loreIndex,
    localHits = [],
    targetIndex,
    swipeId = 0,
    ignoredIds = [],
}) {
    const snap = deepClone(baseSnapshot);
    snap.msgIndex = targetIndex;
    snap.swipeId = swipeId;
    snap.analyzedAt = Date.now();
    snap.characters = snap.characters || {};
    snap.schedules = Array.isArray(snap.schedules) ? snap.schedules : [];

    const ignoredSet = new Set(ignoredIds || []);
    const stats = { addedSchedules: 0, updatedSchedules: 0, newChars: 0, deltas: 0 };

    // 1. Update story time anchor
    if (typeof parsed?.story_time === 'string' && parsed.story_time.trim()) {
        snap.storyTime = parsed.story_time.trim();
    }

    // 2. Apply schedule operations
    const ops = Array.isArray(parsed?.schedule_ops) ? parsed.schedule_ops : [];
    for (const opItem of ops) {
        if (!opItem || typeof opItem !== 'object') continue;
        const op = String(opItem.op || '').toLowerCase().trim();
        const evidence = String(opItem.evidence || '').trim();

        if (op === 'add') {
            const title = String(opItem.title || '').trim();
            if (!title) continue;

            // Semantic/title dedup against active schedules
            const normTitle = normalizeName(title);
            const existing = snap.schedules.find(
                (s) =>
                    (s.status === SCHEDULE_STATUS.TENTATIVE ||
                        s.status === SCHEDULE_STATUS.CONFIRMED) &&
                    normalizeName(s.title) === normTitle,
            );
            if (existing) {
                if (opItem.time_text) existing.time_text = String(opItem.time_text).trim();
                if (opItem.resolved_time) existing.resolved_time = String(opItem.resolved_time).trim();
                if (opItem.location) existing.location = String(opItem.location).trim();
                if (opItem.status && Object.values(SCHEDULE_STATUS).includes(opItem.status)) {
                    existing.status = opItem.status;
                }
                if (evidence) existing.evidence = evidence;
                existing.updatedFloor = targetIndex;
                stats.updatedSchedules++;
                continue;
            }

            const validStatus = Object.values(SCHEDULE_STATUS).includes(opItem.status)
                ? opItem.status
                : opItem.type === 'invitation'
                  ? SCHEDULE_STATUS.TENTATIVE
                  : SCHEDULE_STATUS.CONFIRMED;

            snap.schedules.push({
                id: generateId('sch'),
                title,
                type: ['appointment', 'task', 'deadline', 'invitation'].includes(opItem.type)
                    ? opItem.type
                    : 'appointment',
                status: validStatus,
                time_text: String(opItem.time_text || '').trim(),
                resolved_time: String(opItem.resolved_time || '').trim(),
                location: String(opItem.location || '').trim(),
                participants: Array.isArray(opItem.participants)
                    ? Array.from(
                          new Set(
                              opItem.participants
                                  .map((p) => String(p || '').trim())
                                  .filter(Boolean),
                          ),
                      )
                    : [],
                notes: String(opItem.notes || '').trim(),
                evidence,
                createdFloor: targetIndex,
                updatedFloor: targetIndex,
            });
            stats.addedSchedules++;
        } else if (op === 'update' || op === 'complete' || op === 'cancel') {
            const targetId = String(opItem.id || '').trim();
            let target = snap.schedules.find((s) => s.id === targetId);
            if (!target && opItem.title) {
                const normTitle = normalizeName(opItem.title);
                target = snap.schedules.find(
                    (s) =>
                        (s.status === SCHEDULE_STATUS.TENTATIVE ||
                            s.status === SCHEDULE_STATUS.CONFIRMED) &&
                        normalizeName(s.title) === normTitle,
                );
            }
            if (!target) continue;

            if (op === 'complete') {
                target.status = SCHEDULE_STATUS.DONE;
            } else if (op === 'cancel') {
                target.status = SCHEDULE_STATUS.CANCELLED;
            } else if (opItem.status && Object.values(SCHEDULE_STATUS).includes(opItem.status)) {
                target.status = opItem.status;
            }

            if (opItem.title?.trim()) target.title = opItem.title.trim();
            if (opItem.time_text?.trim()) target.time_text = opItem.time_text.trim();
            if (opItem.resolved_time?.trim()) target.resolved_time = opItem.resolved_time.trim();
            if (opItem.location?.trim()) target.location = opItem.location.trim();
            if (Array.isArray(opItem.participants) && opItem.participants.length) {
                target.participants = Array.from(
                    new Set(opItem.participants.map((p) => String(p || '').trim()).filter(Boolean)),
                );
            }
            if (opItem.notes?.trim()) target.notes = opItem.notes.trim();
            if (evidence) target.evidence = evidence;
            target.updatedFloor = targetIndex;
            stats.updatedSchedules++;
        }
    }

    // 3. Filter out rejected non-character worldbook IDs (and purge them from tracked worldbook roster)
    const rejectedSet = new Set(
        (Array.isArray(parsed?.rejected_non_character_ids)
            ? parsed.rejected_non_character_ids
            : []
        ).map((x) => String(x || '').trim()),
    );
    snap.rejectedIds = Array.from(new Set([...(snap.rejectedIds || []), ...rejectedSet]));
    for (const rid of rejectedSet) {
        if (snap.characters[rid]?.source === 'worldbook') {
            delete snap.characters[rid];
        }
    }

    // 4. Collect present character IDs (confirmed by API + non-rejected local hits + alias matches)
    const presentSet = new Set();

    const registerIdPresent = (id) => {
        if (!id || ignoredSet.has(id) || rejectedSet.has(id)) return;
        const loreEntry = loreIndex?.byId?.[id];
        if (loreEntry) {
            touchLoreCharacterInSnapshot(snap, loreEntry, targetIndex);
            presentSet.add(id);
        } else if (snap.characters[id]) {
            snap.characters[id].lastSeenFloor = Math.max(
                snap.characters[id].lastSeenFloor ?? -1,
                targetIndex,
            );
            snap.characters[id].seenCount = (snap.characters[id].seenCount || 0) + 1;
            presentSet.add(id);
        }
    };

    for (const id of Array.isArray(parsed?.confirmed_present_ids) ? parsed.confirmed_present_ids : []) {
        registerIdPresent(String(id || '').trim());
    }

    // Text-first mentioned_characters resolution against the FULL loreIndex (catches main chars even if missed locally!)
    for (const mc of Array.isArray(parsed?.mentioned_characters) ? parsed.mentioned_characters : []) {
        const mcName = typeof mc === 'string' ? mc.trim() : String(mc?.name || '').trim();
        const mcId = typeof mc === 'object' ? String(mc?.matched_id || '').trim() : '';
        let resolvedId = '';
        if (mcId && (loreIndex?.byId?.[mcId] || snap.characters[mcId])) {
            resolvedId = mcId;
        } else if (mcName) {
            resolvedId = findCharacterIdByName(mcName, snap.characters, loreIndex) || '';
        }
        if (resolvedId) {
            registerIdPresent(resolvedId);
            const rec = snap.characters[resolvedId];
            if (rec && mcName && normalizeName(mcName) !== normalizeName(rec.name)) {
                rec.aliases = Array.from(new Set([...(rec.aliases || []), mcName]));
            }
        }
    }

    // Keep local hits that weren't rejected as non-characters
    for (const hit of localHits) {
        if (!rejectedSet.has(hit.id)) {
            registerIdPresent(hit.id);
        }
    }

    // Apply alias matches (e.g. nickname -> known character ID)
    for (const am of Array.isArray(parsed?.alias_matches) ? parsed.alias_matches : []) {
        if (!am || typeof am !== 'object') continue;
        const id = String(am.id || '').trim();
        const alias = String(am.matched_alias || '').trim();
        if (!id) continue;
        registerIdPresent(id);
        const rec = snap.characters[id];
        if (rec && alias && normalizeName(alias) !== normalizeName(rec.name)) {
            rec.aliases = Array.from(new Set([...(rec.aliases || []), alias]));
        }
    }

    // 5. Create newly introduced dynamic/note characters (with dedup against existing roster & loreIndex)
    const newChars = Array.isArray(parsed?.new_characters) ? parsed.new_characters : [];
    for (const nc of newChars) {
        if (!nc || typeof nc !== 'object') continue;
        const name = String(nc.name || '').trim();
        if (!name) continue;

        const existingId = findCharacterIdByName(name, snap.characters, loreIndex);
        if (existingId) {
            registerIdPresent(existingId);
            const rec = snap.characters[existingId];
            if (rec) {
                if (Array.isArray(nc.aliases)) {
                    for (const a of nc.aliases) {
                        const cleanA = String(a || '').trim();
                        if (cleanA && normalizeName(cleanA) !== normalizeName(rec.name)) {
                            rec.aliases = Array.from(new Set([...(rec.aliases || []), cleanA]));
                        }
                    }
                }
                if (!rec.baseSummary && nc.summary) rec.baseSummary = String(nc.summary).trim();
            }
            continue;
        }

        const newId = generateId('dyn');
        const aliases = Array.isArray(nc.aliases)
            ? Array.from(
                  new Set(
                      nc.aliases
                          .map((a) => String(a || '').trim())
                          .filter((a) => a && normalizeName(a) !== normalizeName(name)),
                  ),
              )
            : [];

        snap.characters[newId] = {
            id: newId,
            name,
            aliases,
            source: nc.source === 'note' ? 'note' : 'dynamic',
            sourceMeta: {
                bookName: nc.source === 'note' ? '作者注释/设定' : '剧情现场塑造',
                uid: newId,
                comment: '',
            },
            baseSummary: String(nc.summary || '').trim(),
            firstSeenFloor: targetIndex,
            lastSeenFloor: targetIndex,
            seenCount: 1,
            dynamic: {
                identity: String(nc.identity || '').trim(),
                appearance: String(nc.appearance || '').trim(),
                age: String(nc.age || '').trim(),
                relationship: String(nc.relationship || '').trim(),
                status: String(nc.status || '').trim(),
                location: String(nc.location || '').trim(),
                notes: '',
            },
            history: nc.evidence
                ? [
                      {
                          floor: targetIndex,
                          summary: `初次登场建档${nc.identity ? `（${nc.identity}）` : ''}`,
                          evidence: String(nc.evidence).trim(),
                      },
                  ]
                : [],
        };
        presentSet.add(newId);
        stats.newChars++;
    }

    // 6. Apply character dynamic evolution deltas
    const deltaList = Array.isArray(parsed?.character_deltas) ? parsed.character_deltas : [];
    const allowedDynKeys = ['identity', 'appearance', 'age', 'relationship', 'status', 'location', 'notes'];

    for (const d of deltaList) {
        if (!d || typeof d !== 'object') continue;
        let targetId = String(d.id || '').trim();
        if (!targetId) continue;

        // If model supplied a name instead of an ID, resolve it cleanly
        if (!snap.characters[targetId] && !loreIndex?.byId?.[targetId]) {
            const resolved = findCharacterIdByName(targetId, snap.characters, loreIndex);
            if (resolved) targetId = resolved;
        }

        if (loreIndex?.byId?.[targetId] && !snap.characters[targetId]) {
            touchLoreCharacterInSnapshot(snap, loreIndex.byId[targetId], targetIndex);
        }

        const rec = snap.characters[targetId];
        if (!rec) continue;

        rec.dynamic = rec.dynamic || {};
        const changes = d.changes && typeof d.changes === 'object' ? d.changes : {};
        let changedAny = false;
        for (const key of allowedDynKeys) {
            const val = changes[key];
            if (typeof val === 'string' && val.trim() && val.trim() !== rec.dynamic[key]) {
                rec.dynamic[key] = val.trim();
                changedAny = true;
            }
        }

        const milestone = String(d.milestone || '').trim();
        const evidence = String(d.evidence || '').trim();
        if (changedAny || milestone) {
            rec.history = Array.isArray(rec.history) ? rec.history : [];
            if (milestone) {
                const dup = rec.history.some(
                    (h) => h.floor === targetIndex && h.summary === milestone,
                );
                if (!dup) {
                    rec.history.push({
                        floor: targetIndex,
                        summary: milestone,
                        evidence,
                    });
                }
            }
            presentSet.add(targetId);
            rec.lastSeenFloor = Math.max(rec.lastSeenFloor ?? -1, targetIndex);
            stats.deltas++;
        }
    }

    // 7. Apply identity merges (e.g. mystery character revealed as existing character)
    const merges = Array.isArray(parsed?.merges) ? parsed.merges : [];
    for (const mg of merges) {
        if (!mg || typeof mg !== 'object') continue;
        const fromId = String(mg.from_id || '').trim();
        const intoId = String(mg.into_id || '').trim();
        if (!fromId || !intoId || fromId === intoId) continue;
        if (loreIndex?.byId?.[intoId] && !snap.characters[intoId]) {
            touchLoreCharacterInSnapshot(snap, loreIndex.byId[intoId], targetIndex);
        }
        const merged = mergeCharacterRecords(
            snap,
            fromId,
            intoId,
            String(mg.alias_to_add || '').trim(),
        );
        if (merged) {
            if (presentSet.has(fromId)) {
                presentSet.delete(fromId);
                presentSet.add(intoId);
            }
            if (mg.evidence) {
                snap.characters[intoId].history = snap.characters[intoId].history || [];
                snap.characters[intoId].history.push({
                    floor: targetIndex,
                    summary: `身份揭晓合并（原称：${mg.alias_to_add || fromId}）`,
                    evidence: String(mg.evidence).trim(),
                });
            }
        }
    }

    snap.presentIds = Array.from(presentSet);
    return { snapshot: snap, stats };
}

/**
 * Synthesize a clean, structured 5-section character encyclopedia profile
 * (身份 / 外貌 / 性格 / 身世背景 / 人物关系 + optional 隐藏设定)
 * from ALL worldbook entries associated with a character.
 *
 * @param {object} params
 * @param {object} params.context
 * @param {object} params.settings
 * @param {object} params.character
 * @param {object[]} params.relatedEntries
 * @param {AbortSignal} [params.signal]
 * @returns {Promise<object>}
 */
export async function synthesizeCharacterProfile({
    context,
    settings,
    character,
    relatedEntries = [],
    signal,
}) {
    const userName = String(context?.name1 || 'User').trim();
    const spoilerPattern = settings?.spoilerPatterns || '';

    const sourceSections = [];
    const sourceBooks = new Set();

    for (const entry of relatedEntries) {
        if (!entry?.content) continue;
        if (entry.bookName) sourceBooks.add(entry.bookName);
        const { publicText, hiddenBlocks } = splitSpoilerContent(entry.content, spoilerPattern);
        const cleanPub = sanitizeLoreForDisplay(publicText, userName);
        const cleanHid = hiddenBlocks
            .map((b) => sanitizeLoreForDisplay(b, userName))
            .filter(Boolean)
            .join('\n');
        let block = `【词条：${entry.comment || entry.name}（来源：${entry.bookName || '世界书'}）】\n${cleanPub}`;
        if (cleanHid) {
            block += `\n[原文隐藏设定段]\n${cleanHid}`;
        }
        sourceSections.push(block);
    }

    if (!sourceSections.length && character?.baseSummary) {
        sourceSections.push(`【现有简介】\n${sanitizeLoreForDisplay(character.baseSummary, userName)}`);
    }

    const combinedSource = truncateText(sourceSections.join('\n\n---\n\n'), 6500);
    if (!combinedSource.trim()) {
        throw new Error(`未在世界书中找到「${character?.name || '该角色'}」的相关设定内容`);
    }

    const systemPrompt = `你是互动小说角色档案整理助手。请根据给定的原始世界书资料，把角色「${character.name}」的设定整理成**排版清爽、分栏明确、绝对忠于原文**的 JSON 档案。

严格要求：
1. 只能输出唯一合法 JSON 对象，不要输出任何额外文字。
2. 严禁编造原文中不存在的设定；某栏位原文未提及则返回空字符串 ""。
3. 严禁把所有字挤成一大段！每一栏用清晰的短句或 "- 项：说明" 换行分行书写，方便手机端阅读。
4. 若原文包含多个人物信息，只提取与「${character.name}」直接相关的内容。
5. 若原文标注了 [原文隐藏设定段] 或明确写了隐藏秘密/剧透，请单独归入 secrets 栏，不要混入公开栏位。

输出 JSON 格式：
{
  "identity": "年龄、身份、职业、阵营、居所或核心定位（清晰换行）",
  "appearance": "外貌、体型、发色瞳色、穿着与标志性特征",
  "personality": "性格内核、行为风格、习惯或喜好",
  "background": "身世、家庭背景、过往重要经历与核心动机",
  "relationships": "与 ${userName} 及其他重要角色的关系（每人一行，如 - 与XXX：...）",
  "secrets": "仅填原文明确标注的隐藏设定/秘密，无则空字符串"
}`;

    const userPrompt = `请整理角色「${character.name}」${character.aliases?.length ? `（别名：${character.aliases.join('、')}）` : ''}的世界书档案：\n\n${combinedSource}`;

    const raw = await callSecondaryApi(
        context,
        settings,
        [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
        ],
        signal,
    );

    const extracted = extractJsonFromLlmOutput(raw);
    if (!extracted.ok || !extracted.data || typeof extracted.data !== 'object') {
        throw new Error(extracted.error || '整理档案失败：副 API 未返回有效 JSON');
    }

    const d = extracted.data;
    const str = (v) => (typeof v === 'string' ? v.trim() : '');

    return {
        identity: str(d.identity),
        appearance: str(d.appearance),
        personality: str(d.personality),
        background: str(d.background),
        relationships: str(d.relationships),
        secrets: str(d.secrets),
        sourceBooks: Array.from(sourceBooks),
        entryCount: relatedEntries.length,
        updatedAt: Date.now(),
    };
}

/**
 * Format active schedules as a compact prompt injection string for the main model.
 * ONLY used if the user explicitly turns ON `settings.injectScheduleToMain` (default OFF).
 * @param {object} snapshot
 * @param {string} userName
 * @returns {string}
 */
export function buildScheduleInjectionText(snapshot, userName = 'User') {
    const active = (snapshot?.schedules || []).filter(
        (s) => s.status === SCHEDULE_STATUS.CONFIRMED || s.status === SCHEDULE_STATUS.TENTATIVE,
    );
    if (active.length === 0) return '';

    const lines = [`[${userName}当前未完成日程备忘${snapshot?.storyTime ? `（当前时间：${snapshot.storyTime}）` : ''}]`];
    for (const s of active.slice(0, 12)) {
        const tag = s.status === SCHEDULE_STATUS.TENTATIVE ? '待确认邀约' : '已约定';
        const time = s.resolved_time || s.time_text || '待定时间';
        const who = s.participants?.length ? `（对象：${s.participants.join('、')}）` : '';
        const loc = s.location ? ` @${s.location}` : '';
        lines.push(`- [${tag}] ${time}：${s.title}${who}${loc}`);
    }
    return lines.join('\n');
}
