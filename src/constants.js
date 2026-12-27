export const MODULE_NAME = 'st_fanshu_helper';
export const EXTENSION_PROMPT_KEY = 'st_fanshu_helper_schedule';

export const SCHEDULE_STATUS = Object.freeze({
    TENTATIVE: 'tentative',
    CONFIRMED: 'confirmed',
    DONE: 'done',
    CANCELLED: 'cancelled',
});

export const SCHEDULE_STATUS_LABELS = Object.freeze({
    tentative: '待确认',
    confirmed: '已约定',
    done: '已完成',
    cancelled: '已取消',
});

export const SCHEDULE_TYPE_LABELS = Object.freeze({
    appointment: '约定',
    task: '计划',
    deadline: '截止',
    invitation: '邀约',
});

export const CHAR_SOURCE_LABELS = Object.freeze({
    worldbook: '世界书',
    card: '角色卡',
    note: '注释/设定',
    dynamic: '剧情记录',
});

export const DYNAMIC_FIELD_LABELS = Object.freeze({
    identity: '当前身份',
    appearance: '外貌特征',
    age: '当前年龄',
    relationship: '与User关系',
    status: '当前状态',
    location: '当前去向',
    notes: '补充备注',
});

export const PROFILE_SECTION_LABELS = Object.freeze({
    identity: '📌 身份与基础',
    appearance: '👤 外貌特征',
    personality: '💫 性格特点',
    background: '📜 身世与背景',
    relationships: '🕸️ 人物关系',
});

// Previous built-in default exclude filters (auto-migrated to the surgical default so existing users get the fix)
const LEGACY_EXCLUDE_FILTERS = new Set([
    '(?:规则|系统|文风|语言规范|格式|状态栏|提示词|模板|变量|指令|写作|输出要求|System|Rule|Style|Prompt|MVU|Format|Template)',
    '(?:心理分析|心理描写|内心独白|内心活动|思维方式|思维链|行为模式|行为逻辑|行为锁|好感|阶段|攻略|事件|剧情|支线|触发|结局|台词|语录|对话示例|说话方式|口癖|日记|回忆|规则|系统|文风|语言规范|格式|状态栏|提示词|模板|变量|指令|写作|输出要求|指南|手册|注意事项|世界观|地图|地点|建筑|场景|总表|百科|物品|道具|技能|立绘|生图|画风|CG|NSFW|R18|System|Rule|Style|Prompt|MVU|Format|Template|Analysis|Psychology|Guide|Stage|Event)',
    '(?:重要角色表?|角色总?表|角色总览|角色列表|人物总?表|人物总览|人物列表|登场人物|关系总?表|心理分析|心理描写|内心独白|内心活动|思维方式|思维链|行为模式|行为逻辑|行为锁|好感|阶段|攻略|事件|剧情|支线|触发|结局|台词|语录|对话示例|说话方式|口癖|日记|回忆|规则|系统|文风|语言规范|格式|状态栏|提示词|模板|变量|指令|写作|输出要求|指南|手册|注意事项|世界观|地图|地点|建筑|场景|总表|百科|物品|道具|技能|立绘|生图|画风|CG|NSFW|R18|System|Rule|Style|Prompt|MVU|Format|Template|Analysis|Psychology|Guide|Stage|Event|Roster)',
]);

export const DEFAULT_LORE_EXCLUDE_FILTER =
    '(?:心理分析|心理描写|内心独白|行为逻辑|行为模式|思维链|性格分析|角色分析|人物分析|好感阶段|行为锁|状态栏|变量|模板|系统提示|系统指令|提示词|文风|语言规范|写作规范|输出要求|输出格式|重要角色表|角色总表|角色表|人物总表|人物表|人物总览|人物列表|登场人物列表|关系总表|时间建筑总表|世界观总表|生图|画风|立绘提示词|NSFW|R18|MVU|COT|System Prompt|Writing Rule|Status Bar)';

export const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    paused: false,
    disabledChars: {},
    autoAnalyze: true,
    autoLocalScan: true,
    skipFailedOutput: true,
    minValidOutputChars: 15,

    // Secondary API mode: 'custom' (OpenAI-compatible endpoint) | 'profile' (ST Connection Manager)
    apiMode: 'custom',
    customApi: {
        baseUrl: '',
        apiKey: '',
        model: '',
        temperature: 0.2,
        maxTokens: 2000,
        timeoutMs: 45000,
    },
    profileId: '',

    // Floating button & window UI
    fabXPercent: 90,
    fabYPercent: 78,
    windowWidth: 410,
    showBadgeCount: true,

    // Extraction & filtering behavior
    contextTurns: 2,
    maxMessageChars: 4200,
    allowAutoCreateNpc: true,
    trackCharacterChanges: true,
    smartFilterNonChar: true,
    charProfileView: 'raw',
    autoStructurizeLore: false,
    stripTagsRegex:
        '<think>[\\s\\S]*?<\\/think>|<thinking>[\\s\\S]*?<\\/thinking>|<details[\\s\\S]*?<\\/details>|<style[\\s\\S]*?<\\/style>|<script[\\s\\S]*?<\\/script>|<UpdateVariable>[\\s\\S]*?<\\/UpdateVariable>',
    spoilerPatterns:
        '(?:<secret>[\\s\\S]*?<\\/secret>|<hidden>[\\s\\S]*?<\\/hidden>|(?:\\[隐藏[^\\]]*\\]|【隐藏[^】]*】)[^\\n]*(?:\\n(?!(?:\\[|【|#)).*)*)',
    loreIncludeFilter: '',
    loreExcludeFilter: DEFAULT_LORE_EXCLUDE_FILTER,

    // Optional main prompt injection (OFF by default -> 0 main API tokens)
    injectScheduleToMain: false,
    injectDepth: 2,

    // Per-character ignored worldbook entries: { [charScopeKey]: string[] }
    ignoredLoreByChar: {},
});

/**
 * Deep merge defaults with saved settings safely (auto-migrating legacy overly-broad defaults).
 * @param {object} saved
 * @returns {object}
 */
export function mergeSettings(saved) {
    const src = saved && typeof saved === 'object' ? saved : {};
    const merged = {
        ...DEFAULT_SETTINGS,
        ...src,
        customApi: {
            ...DEFAULT_SETTINGS.customApi,
            ...(src.customApi && typeof src.customApi === 'object' ? src.customApi : {}),
        },
        ignoredLoreByChar: {
            ...(src.ignoredLoreByChar && typeof src.ignoredLoreByChar === 'object'
                ? src.ignoredLoreByChar
                : {}),
        },
        disabledChars: {
            ...(src.disabledChars && typeof src.disabledChars === 'object'
                ? src.disabledChars
                : {}),
        },
    };
    if (typeof merged.loreExcludeFilter === 'string' && LEGACY_EXCLUDE_FILTERS.has(merged.loreExcludeFilter)) {
        merged.loreExcludeFilter = DEFAULT_LORE_EXCLUDE_FILTER;
    }
    return merged;
}
