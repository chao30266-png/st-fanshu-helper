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
import {
    findTrackedCharacterId,
    searchWorldbookCandidatesForName,
} from './lorebook.js';
import { mergeCharacterRecords } from './state.js';

/**
 * Secondary API transport + 2-Stage Pipeline (v2.0.0):
 *   Stage 1: Pure-text analysis -> extract ALL character names in story + User schedules + floor dynamic stats
 *   Stage 2: Broad Worldbook candidate search + AI Quality-Checker (verifies word count & content fit)
 *            -> valid entries copied verbatim; no valid entry -> fallback to chat-derived profile.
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

export async function callSecondaryApi(context, settings, messages, externalSignal) {
    const readiness = isSecondaryApiReady(context, settings);
    if (!readiness.ready) {
        throw new Error(readiness.reason);
    }

    const maxTokens = Number(settings?.customApi?.maxTokens) || 2000;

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

export async function testSecondaryApiConnection(context, settings) {
    const reply = await callSecondaryApi(context, settings, [
        { role: 'system', content: 'You are a connectivity test endpoint. Reply with {"ok":true}.' },
        { role: 'user', content: 'Reply with {"ok":true} only.' },
    ]);
    return reply.trim().slice(0, 120);
}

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

/* ==========================================================================
   STAGE 1: Pure Story Text Analysis (Extract ALL character names + User Schedules + Floor Dynamics)
   No worldbook clutter -> 100% accuracy on reading who is actually in the story!
   ========================================================================== */

export function buildStage1Messages({
    context,
    settings,
    baseSnapshot,
    loreIndex,
    targetIndex,
}) {
    const userName = String(context?.name1 || 'User').trim();
    const charName = String(context?.name2 || '').trim();
    const userPersona = truncateText(loreIndex?.userPersona || '', 400);
    const authorNote = truncateText(loreIndex?.authorNote || '', 500);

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

    const knownCharacters = Object.values(baseSnapshot?.characters || {})
        .slice(0, 50)
        .map((c) => {
            const dynCompact = {};
            for (const [k, v] of Object.entries(c.dynamic || {})) {
                if (v) dynCompact[k] = v;
            }
            return {
                id: c.id,
                name: c.name,
                aliases: c.aliases || [],
                dynamic: Object.keys(dynCompact).length ? dynCompact : undefined,
            };
        });

    const windowMsgs = buildConversationWindow(context, targetIndex, settings);
    const dialogueText = windowMsgs
        .map((m) => {
            const tag =
                m.floor === targetIndex
                    ? `【最新第${m.floor + 1}楼·重点分析】`
                    : `【前文第${m.floor + 1}楼】`;
            return `${tag} [${m.role}:${m.name}]\n${m.text}`;
        })
        .join('\n\n---\n\n');

    const systemPrompt = `你是互动小说/跑团的「第1阶段·正文解析引擎」。你的任务是**纯粹基于对话正文**，精准提取：
1. 本楼出现的所有具体人物姓名及其楼层动态数据；
2. User 的日程与约定更新；
3. 当前剧情时间。

你必须输出**唯一合法的 JSON 对象**，不要输出任何额外文字。

## 一、身份锚点（严格区分 User 与 NPC）
- User（玩家主角）姓名：${userName}
${charName ? `- 当前角色卡名称：${charName}` : ''}
${userPersona ? `- User 设定摘要：${userPersona}` : ''}
- 人称判定：
  1. [User] 发言中的“我”指代 User（${userName}）。
  2. [AI] 旁白和角色面向主角说话时的“你”或主角昵称，指代 User。
  3. 对话引号内 NPC 彼此交谈时的“你/我”不一定是 User。

## 二、提取本楼所有出场/提及人物（characters_in_turn）
仔细通读【最新第${targetIndex + 1}楼·重点分析】全文（含本轮 User 发言与 AI 正文）：
1. **一个都不能漏**：把正文里实际出场、说话、互动、或被具体点名讨论到的**所有真实人物**全部列出来（包括主要角色、配角、新登场人物、玩家自创人物）。
2. **严格排除**：
   - 不要包含 User 本人（${userName}）；
   - 不要包含纯一次性无名龙套（如“服务员”“路人甲”“司机”“老板娘”无具体姓名且无后续戏份）；
   - 不要把**地名、组织名、事件名、物品名**当成人物！
3. **对应已有档案**：如果某人与 known_characters 里某人明显是同一人（即便是用昵称/头衔/简称称呼），把其 id 填入 existing_id，并在 aliases 里补充新出现的称呼。
4. **chat_summary（兜底简介）**：仅根据当前对话里透露出的信息，用 1~2 句客观概括该人物的身份与特点（若稍后世界书查不到此人，会直接用这段话建档）。
5. **dynamic_updates（楼层动态数据）**：${settings?.trackCharacterChanges ? '总结该人物在目前楼层呈现的**实际现状或新变化**（如当前身份、外貌特征/变化、明确提及的年龄、与User的当前关系/态度、当前状态如受伤/紧张/失踪/已故、当前所在位置/去向）。没有体现或无变化的字段留空字符串 ""！' : '当前已关闭变化追踪，dynamic_updates 全部留空字符串 ""。'}
6. **milestone & evidence**：仅当本楼发生值得记录的关键剧情转折/变化时填写一句 milestone，并摘录原文短句 evidence。

## 三、提取 User 专属日程（schedule_ops）
【必须收录】
1. User 与他人达成的约定（见面、同行、约会、帮忙、交易）。
2. User 自己计划之后要做的事。
3. 他人给 User 指派的任务，或 User 必须面对的截止节点（考试、晚宴、考核、还款等）。
4. 他人向 User 发出但 User 尚未答应的邀约 -> status 必须设为 "tentative"（待确认）。
【必须排除】
1. 纯 NPC 自己的私人行程（User 未受邀也未参与）。
2. 过去回忆、假设、玩笑吐槽、此刻正在立刻发生的动作。
3. 已有日程表中已存在且无变化的旧事项（严禁重复 add）。
【跨轮状态更新】
- 上一轮 tentative 邀约若本轮 User 答应了 -> op:"update" 原 id，status:"confirmed"；拒绝 -> op:"cancel"。
- 已有日程若已履约完成 -> op:"complete"。
- 每条 schedule_ops 必须摘录原文短句填入 evidence。

## 四、输出 JSON 结构（严格遵守键名）
{
  "story_time": "若最新楼层明确推进/交代了剧情时间则填简洁字符串，否则填 null",
  "schedule_ops": [
    {
      "op": "add|update|complete|cancel",
      "id": "update/complete/cancel 时必填已有id；add时省略",
      "title": "简洁事件标题",
      "type": "appointment|task|deadline|invitation",
      "status": "tentative|confirmed|done|cancelled",
      "time_text": "原文时间说法",
      "resolved_time": "换算后的时间锚点（无法推断留空）",
      "location": "地点（无留空）",
      "participants": ["涉及的角色姓名，不含User"],
      "notes": "简短补充",
      "evidence": "原文短句依据"
    }
  ],
  "characters_in_turn": [
    {
      "existing_id": "若匹配 known_characters 中已有角色则填其 id，否则留空字符串",
      "name": "最规范的人物姓名或固定称呼",
      "aliases": ["本楼提到的其他称呼/外号"],
      "chat_summary": "根据聊天记录概括的身份与特点（1~2句）",
      "dynamic_updates": {
        "identity": "",
        "appearance": "",
        "age": "",
        "relationship": "",
        "status": "",
        "location": "",
        "notes": ""
      },
      "milestone": "",
      "evidence": ""
    }
  ],
  "merges": [
    {
      "from_id": "旧代号角色id",
      "into_id": "真实身份角色id",
      "alias_to_add": "旧代号",
      "evidence": "身份揭晓原文"
    }
  ]
}`;

    const userPayload = {
        current_story_time: baseSnapshot?.storyTime || '',
        existing_schedules: activeSchedules,
        known_characters: knownCharacters,
        author_note_hint: authorNote || undefined,
    };

    const userPrompt = `【当前已知日程与已知人物】
${JSON.stringify(userPayload, null, 2)}

【对话正文】
${dialogueText}

请仅针对【最新第${targetIndex + 1}楼·重点分析】（结合前文判断跨轮约定）输出严格 JSON：`;

    return [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
    ];
}

export async function runStage1TextAnalysis({
    context,
    settings,
    baseSnapshot,
    loreIndex,
    targetIndex,
    signal,
}) {
    const messages = buildStage1Messages({
        context,
        settings,
        baseSnapshot,
        loreIndex,
        targetIndex,
    });
    const raw = await callSecondaryApi(context, settings, messages, signal);
    const extracted = extractJsonFromLlmOutput(raw);
    if (!extracted.ok || !extracted.data || typeof extracted.data !== 'object') {
        throw new Error(extracted.error || '第1阶段正文分析未返回有效 JSON');
    }
    return { parsed: extracted.data, raw };
}

/**
 * Pure merger for Stage 1 results: updates schedules, floor dynamics, and extracts characters
 * who still need Stage 2 Worldbook quality verification.
 */
export function applyStage1Result({
    baseSnapshot,
    parsed,
    targetIndex,
    swipeId = 0,
    ignoredIds = [],
    allowAutoCreateNpc = true,
}) {
    const snap = deepClone(baseSnapshot);
    snap.msgIndex = targetIndex;
    snap.swipeId = swipeId;
    snap.analyzedAt = Date.now();
    snap.characters = snap.characters || {};
    snap.schedules = Array.isArray(snap.schedules) ? snap.schedules : [];

    const ignoredSet = new Set(ignoredIds || []);
    const stats = { addedSchedules: 0, updatedSchedules: 0, newChars: 0, deltas: 0 };

    // 1. Story time
    if (typeof parsed?.story_time === 'string' && parsed.story_time.trim()) {
        snap.storyTime = parsed.story_time.trim();
    }

    // 2. Schedule ops
    const ops = Array.isArray(parsed?.schedule_ops) ? parsed.schedule_ops : [];
    for (const opItem of ops) {
        if (!opItem || typeof opItem !== 'object') continue;
        const op = String(opItem.op || '').toLowerCase().trim();
        const evidence = String(opItem.evidence || '').trim();

        if (op === 'add') {
            const title = String(opItem.title || '').trim();
            if (!title) continue;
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

            if (op === 'complete') target.status = SCHEDULE_STATUS.DONE;
            else if (op === 'cancel') target.status = SCHEDULE_STATUS.CANCELLED;
            else if (opItem.status && Object.values(SCHEDULE_STATUS).includes(opItem.status)) {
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

    // 3. Process characters extracted from story prose
    const presentSet = new Set();
    const charsNeedingLoreCheck = [];
    const allowedDynKeys = ['identity', 'appearance', 'age', 'relationship', 'status', 'location', 'notes'];

    const inTurn = Array.isArray(parsed?.characters_in_turn) ? parsed.characters_in_turn : [];
    for (const item of inTurn) {
        if (!item || typeof item !== 'object') continue;
        const name = String(item.name || '').trim();
        if (!name) continue;
        const aliases = Array.isArray(item.aliases)
            ? item.aliases
                  .map((a) => String(a || '').trim())
                  .filter((a) => a && normalizeName(a) !== normalizeName(name))
            : [];

        // Match existing tracked character by explicit existing_id OR name/alias
        let charId = '';
        const candidateId = String(item.existing_id || '').trim();
        if (candidateId && snap.characters[candidateId]) {
            charId = candidateId;
        } else {
            charId = findTrackedCharacterId(name, aliases, snap.characters) || '';
        }

        if (charId && ignoredSet.has(charId)) continue;

        let rec = charId ? snap.characters[charId] : null;
        if (!rec) {
            // Create a fresh character slot pending Stage 2 Worldbook Quality-Check
            charId = generateId('char');
            rec = {
                id: charId,
                name,
                aliases: Array.from(new Set(aliases)),
                source: 'dynamic', // upgraded to 'worldbook' or 'card' in Stage 2 if valid lore passes QA!
                loreVerified: false,
                verifiedLoreIds: [],
                loreCheckReason: '',
                baseSummary: String(item.chat_summary || '').trim(),
                firstSeenFloor: targetIndex,
                lastSeenFloor: targetIndex,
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
                allowFallbackIfNoLore: allowAutoCreateNpc,
            };
            snap.characters[charId] = rec;
            stats.newChars++;
        } else {
            rec.lastSeenFloor = Math.max(rec.lastSeenFloor ?? -1, targetIndex);
            rec.seenCount = (rec.seenCount || 0) + 1;
            const mergedAliases = new Set([...(rec.aliases || []), ...aliases]);
            if (normalizeName(name) !== normalizeName(rec.name)) {
                mergedAliases.add(name);
            }
            mergedAliases.delete(rec.name);
            rec.aliases = Array.from(mergedAliases).slice(0, 10);

            if (item.chat_summary?.trim()) {
                if (!rec.baseSummary) {
                    rec.baseSummary = item.chat_summary.trim();
                } else if (rec.source === 'dynamic' && !rec.baseSummary.includes(item.chat_summary.trim())) {
                    // Gently enrich chat-derived bio for non-worldbook characters
                    rec.baseSummary = truncateText(`${rec.baseSummary}\n${item.chat_summary.trim()}`, 600);
                }
            }
        }

        // Apply floor dynamic updates
        rec.dynamic = rec.dynamic || {};
        const dynUpdates =
            item.dynamic_updates && typeof item.dynamic_updates === 'object'
                ? item.dynamic_updates
                : {};
        let changedDyn = false;
        for (const key of allowedDynKeys) {
            const v = dynUpdates[key];
            if (typeof v === 'string' && v.trim() && v.trim() !== rec.dynamic[key]) {
                rec.dynamic[key] = v.trim();
                changedDyn = true;
            }
        }

        const milestone = String(item.milestone || '').trim();
        const evidence = String(item.evidence || '').trim();
        if (milestone) {
            rec.history = Array.isArray(rec.history) ? rec.history : [];
            const dup = rec.history.some(
                (h) => h.floor === targetIndex && h.summary === milestone,
            );
            if (!dup) {
                rec.history.push({ floor: targetIndex, summary: milestone, evidence });
                changedDyn = true;
            }
        }
        if (changedDyn) stats.deltas++;

        presentSet.add(charId);

        if (rec.loreVerified !== true) {
            charsNeedingLoreCheck.push(charId);
        }
    }

    // 4. Identity merges
    const merges = Array.isArray(parsed?.merges) ? parsed.merges : [];
    for (const mg of merges) {
        if (!mg || typeof mg !== 'object') continue;
        const fromId = String(mg.from_id || '').trim();
        const intoId = String(mg.into_id || '').trim();
        if (!fromId || !intoId || fromId === intoId) continue;
        const ok = mergeCharacterRecords(
            snap,
            fromId,
            intoId,
            String(mg.alias_to_add || '').trim(),
        );
        if (ok) {
            if (presentSet.has(fromId)) {
                presentSet.delete(fromId);
                presentSet.add(intoId);
            }
            if (mg.evidence && snap.characters[intoId]) {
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
    return {
        snapshot: snap,
        stats,
        charsNeedingLoreCheck: Array.from(new Set(charsNeedingLoreCheck)).filter(
            (id) => Boolean(snap.characters[id]),
        ),
    };
}

/* ==========================================================================
   STAGE 2: Broad Worldbook Search + AI Quality-Checker (Inspects Word Count & Content Fit!)
   ========================================================================== */

/**
 * Build the Stage 2 AI Quality-Check prompt for a batch of characters and their broad worldbook candidates.
 */
export function buildStage2LoreCheckMessages({ context, batchItems }) {
    const userName = String(context?.name1 || 'User').trim();

    const systemPrompt = `你是「第2阶段·世界书人物词条质检官」。
程序已经根据正文里提取出的人物姓名，在世界书里宽搜出了一批候选词条（附带了标题、字数 char_count 和正文内容）。
请你像专业编辑一样逐条审阅，**判断哪些词条对这位人物真正有用、且符合“该人物设定/背景/介绍”的定义**！

## 严格质检标准（4 条必须同时满足才放行）
1. **主体必须一致**：该词条介绍的核心主角必须是这位人物本人。如果词条写的是某个地点/组织/别的NPC，只是顺口提了一句这个人的名字 -> **淘汰！**
2. **类型必须符合人物介绍定义**：内容必须是该人物的身份、外貌、性格、身世、背景、经历、人际关系等设定。以下类型即便标题带该人名也必须**全部淘汰**：
   - 心理分析、内心独白指南、性格剖析、思维方式
   - 好感阶段、行为锁、攻略条件、数值/属性/状态栏、变量代码
   - 台词示例、说话规范、写作指令、文风要求、生图/立绘/画风/NSFW指令
3. **字数与内容含金量把关（看 char_count 和实际内容）**：
   - 如果是「重要角色表」「人物总览」「登场人物列表」这类多人合集词条（每个人只占一两句简短敷衍简介）-> **优先淘汰！**（尤其当存在该人物独立详细词条时绝对不选总表）
   - 如果词条字数极少、几乎没有实质身份/背景干货 -> **淘汰！**
   - 如果同一人物在世界书里拆成了“基础人设 + 独立身世背景/人物关系”多条且都货真价实 -> **全部选入 valid_entry_ids（主档案排前面）！**
4. **宁缺毋滥**：如果某人物的所有候选词条都不符合上述定义，valid_entry_ids 必须返回空数组 []（程序会自动改用聊天记录自行总结该人物）。

## 输出要求
只输出唯一合法 JSON 对象，不要有任何额外说明：
{
  "results": [
    {
      "char_id": "对应输入里的 char_id",
      "valid_entry_ids": ["通过质检的 entry_id，按主次排序；无合格则填 []"],
      "canonical_name": "若合格词条里明确写了此人更完整的正式姓名（如正文叫老周、词条叫周明远）则填正式全名，否则留空字符串",
      "reason": "15字以内简述判定结果（如：命中主档案与身世词条 / 仅心理分析与总表故淘汰）"
    }
  ]
}`;

    const payload = batchItems.map(({ char, candidates }) => ({
        char_id: char.id,
        char_name: char.name,
        char_aliases: char.aliases || [],
        story_context_hint: char.baseSummary || char.dynamic?.identity || '',
        candidates: candidates.map((c) => ({
            entry_id: c.id,
            book: c.bookName,
            title: c.comment || c.name,
            source: c.source,
            char_count: c.charCount || c.content.length,
            content_preview: truncateText(sanitizeLoreForDisplay(c.content, userName), 900),
        })),
    }));

    const userPrompt = `请审阅以下 ${payload.length} 位人物的世界书候选词条并输出质检 JSON：\n${JSON.stringify(payload, null, 2)}`;

    return [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
    ];
}

/**
 * Run Stage 2 AI Worldbook Quality-Check for a list of character IDs in one batched Secondary API call.
 * Characters with 0 broad candidates are resolved immediately with zero API cost.
 *
 * @returns {Promise<Map<string, { validIds: string[], canonicalName: string, reason: string }>>}
 */
export async function runStage2LoreVerification({
    context,
    settings,
    snapshot,
    charIds,
    loreIndex,
    ignoredIds = [],
    signal,
}) {
    const decisionMap = new Map();
    const batchItems = [];

    for (const charId of charIds || []) {
        const char = snapshot?.characters?.[charId];
        if (!char) continue;

        const candidates = searchWorldbookCandidatesForName(char.name, char.aliases || [], loreIndex, {
            maxCandidates: 6,
            ignoredIds,
        });

        if (!candidates.length) {
            decisionMap.set(charId, {
                validIds: [],
                canonicalName: '',
                reason: '世界书中未检索到相关词条',
            });
            continue;
        }

        batchItems.push({ char, candidates });
    }

    if (!batchItems.length) {
        return decisionMap;
    }

    // Batch in groups of up to 5 characters per call to keep prompts compact & ultra-accurate
    const chunkSize = 5;
    for (let i = 0; i < batchItems.length; i += chunkSize) {
        const chunk = batchItems.slice(i, i + chunkSize);
        const messages = buildStage2LoreCheckMessages({ context, batchItems: chunk });
        const raw = await callSecondaryApi(context, settings, messages, signal);
        const extracted = extractJsonFromLlmOutput(raw);
        if (!extracted.ok || !extracted.data || typeof extracted.data !== 'object') {
            throw new Error(extracted.error || '第2阶段世界书质检未返回有效 JSON');
        }

        const results = Array.isArray(extracted.data.results) ? extracted.data.results : [];
        const allowedByChar = new Map(
            chunk.map(({ char, candidates }) => [
                char.id,
                new Set(candidates.map((c) => c.id)),
            ]),
        );

        for (const r of results) {
            if (!r || typeof r !== 'object') continue;
            const cid = String(r.char_id || '').trim();
            const allowedSet = allowedByChar.get(cid);
            if (!allowedSet) continue;

            const validIds = Array.isArray(r.valid_entry_ids)
                ? Array.from(
                      new Set(
                          r.valid_entry_ids
                              .map((x) => String(x || '').trim())
                              .filter((id) => allowedSet.has(id)),
                      ),
                  )
                : [];

            decisionMap.set(cid, {
                validIds,
                canonicalName: typeof r.canonical_name === 'string' ? r.canonical_name.trim() : '',
                reason: typeof r.reason === 'string' ? r.reason.trim() : '',
            });
        }

        // Fill default empty decision for any char omitted by model
        for (const { char } of chunk) {
            if (!decisionMap.has(char.id)) {
                decisionMap.set(char.id, {
                    validIds: [],
                    canonicalName: '',
                    reason: '未通过世界书人物定义质检',
                });
            }
        }
    }

    return decisionMap;
}

/**
 * Apply Stage 2 AI verification decisions cleanly onto snapshot.
 * - Approved worldbook entries -> copied verbatim via verifiedLoreIds & marked source:'worldbook'/'card'
 * - No approved entry -> stays source:'dynamic' (chat-derived profile), or removed if allowAutoCreateNpc is false
 */
export function applyLoreVerificationDecisions({
    snapshot,
    decisionMap,
    loreIndex,
    allowAutoCreateNpc = true,
}) {
    const snap = deepClone(snapshot);
    let matchedWorldbookCount = 0;

    for (const [charId, decision] of decisionMap.entries()) {
        const rec = snap.characters?.[charId];
        if (!rec) continue;

        const validIds = (decision.validIds || []).filter((id) => Boolean(loreIndex?.byId?.[id]));
        rec.loreVerified = true;
        rec.verifiedLoreIds = validIds;
        rec.loreCheckReason = decision.reason || '';
        delete rec.allowFallbackIfNoLore;

        if (validIds.length > 0) {
            const primaryEntry = loreIndex.byId[validIds[0]];
            rec.source = primaryEntry.source === 'card' ? 'card' : 'worldbook';
            rec.sourceMeta = {
                bookName: primaryEntry.bookName,
                uid: primaryEntry.uid,
                comment: primaryEntry.comment,
            };

            // Adopt canonical full name if AI confirmed one from the worldbook
            const canonical = decision.canonicalName;
            if (canonical && canonical.length >= 2 && normalizeName(canonical) !== normalizeName(rec.name)) {
                const oldName = rec.name;
                rec.name = canonical;
                rec.aliases = Array.from(new Set([oldName, ...(rec.aliases || [])])).filter(
                    (a) => normalizeName(a) !== normalizeName(canonical),
                );
            }
            matchedWorldbookCount++;
        } else {
            // Worldbook had no valid entry -> keep as chat-derived dynamic profile (unless auto-create disabled & new)
            if (!allowAutoCreateNpc && rec.seenCount <= 1 && rec.source === 'dynamic') {
                delete snap.characters[charId];
                if (Array.isArray(snap.presentIds)) {
                    snap.presentIds = snap.presentIds.filter((id) => id !== charId);
                }
            } else {
                rec.source = 'dynamic';
                rec.sourceMeta = {
                    bookName: '聊天记录自动总结',
                    uid: charId,
                    comment: '',
                };
            }
        }
    }

    // Deduplicate if two characters ended up resolving to the exact same primary worldbook entry or canonical name
    const primaryOwnerByLoreId = new Map();
    for (const rec of Object.values(snap.characters || {})) {
        const primaryLoreId = rec.verifiedLoreIds?.[0];
        if (!primaryLoreId) continue;
        if (primaryOwnerByLoreId.has(primaryLoreId)) {
            const keeperId = primaryOwnerByLoreId.get(primaryLoreId);
            if (keeperId !== rec.id) {
                mergeCharacterRecords(snap, rec.id, keeperId);
            }
        } else {
            primaryOwnerByLoreId.set(primaryLoreId, rec.id);
        }
    }

    return { snapshot: snap, matchedWorldbookCount };
}

/* ==========================================================================
   Optional: 5-Section Structured Profile Synthesizer (user-triggered)
   ========================================================================== */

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
        sourceSections.push(
            `【现有聊天记录简介】\n${sanitizeLoreForDisplay(character.baseSummary, userName)}`,
        );
    }

    const combinedSource = truncateText(sourceSections.join('\n\n---\n\n'), 6500);
    if (!combinedSource.trim()) {
        throw new Error(`未找到「${character?.name || '该角色'}」的可整理资料`);
    }

    const systemPrompt = `你是互动小说角色档案整理助手。请根据给定的原始世界书资料，把角色「${character.name}」的设定整理成**排版清爽、分栏明确、绝对忠于原文**的 JSON 档案。

严格要求：
1. 只能输出唯一合法 JSON 对象，不要输出任何额外文字。
2. 严禁编造原文中不存在的设定；某栏位原文未提及则返回空字符串 ""。
3. 严禁把所有字挤成一大段！每一栏用清晰的短句或 "- 项：说明" 换行分行书写。
4. 若原文包含多个人物信息，只提取与「${character.name}」直接相关的内容。
5. 若原文标注了 [原文隐藏设定段] 或明确写了隐藏秘密/剧透，请单独归入 secrets 栏。

输出 JSON 格式：
{
  "identity": "年龄、身份、职业、阵营、居所或核心定位",
  "appearance": "外貌、体型、穿着与标志性特征",
  "personality": "性格内核、行为风格、习惯或喜好",
  "background": "身世、家庭背景、过往重要经历与核心动机",
  "relationships": "与 ${userName} 及其他重要角色的关系（每人一行）",
  "secrets": "仅填原文明确标注的隐藏设定/秘密，无则空字符串"
}`;

    const raw = await callSecondaryApi(
        context,
        settings,
        [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: `请整理角色「${character.name}」的档案：\n\n${combinedSource}` },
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

export function buildScheduleInjectionText(snapshot, userName = 'User') {
    const active = (snapshot?.schedules || []).filter(
        (s) => s.status === SCHEDULE_STATUS.CONFIRMED || s.status === SCHEDULE_STATUS.TENTATIVE,
    );
    if (active.length === 0) return '';

    const lines = [
        `[${userName}当前未完成日程备忘${snapshot?.storyTime ? `（当前时间：${snapshot.storyTime}）` : ''}]`,
    ];
    for (const s of active.slice(0, 12)) {
        const tag = s.status === SCHEDULE_STATUS.TENTATIVE ? '待确认邀约' : '已约定';
        const time = s.resolved_time || s.time_text || '待定时间';
        const who = s.participants?.length ? `（对象：${s.participants.join('、')}）` : '';
        const loc = s.location ? ` @${s.location}` : '';
        lines.push(`- [${tag}] ${time}：${s.title}${who}${loc}`);
    }
    return lines.join('\n');
}
