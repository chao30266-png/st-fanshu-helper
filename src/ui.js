import {
    CHAR_SOURCE_LABELS,
    DYNAMIC_FIELD_LABELS,
    PROFILE_SECTION_LABELS,
    SCHEDULE_STATUS,
    SCHEDULE_STATUS_LABELS,
    SCHEDULE_TYPE_LABELS,
} from './constants.js';
import {
    buildLorePreviewText,
    escapeHtml,
    formatCharacterForExport,
    formatLoreToHtml,
    generateId,
    normalizeName,
    splitSpoilerContent,
} from './utils.js';
import { getVerifiedLoreEntriesForCharacter } from './lorebook.js';

/**
 * Clean Floating Trigger Ball + Centered Floating Window UI (小悬浮窗).
 * Zero edge-docking complexity, native CSS Grid scrolling for iOS Safari & Desktop.
 */
export class CompanionUI {
    constructor(callbacks) {
        this.cb = callbacks;
        this.root = null;
        this.isOpen = false;
        this.openedAt = 0;

        this.activeTab = 'characters'; // 'characters' | 'schedules'
        this.charFilter = 'default'; // 'default' | 'evolved' | 'all_lore' | 'ignored'
        this.scheduleFilter = 'active'; // 'active' | 'done' | 'cancelled' | 'all'
        this.searchQuery = '';
        this.expandedChars = new Set();
        this.expandedHistories = new Set();
        this.expandedSpoilers = new Set();
        this.charViewOverrides = new Map(); // charId -> 'structured' | 'raw'
        this.refreshingCharIds = new Set();
        this.highlightedCharId = null;

        this.hasUnread = false;
        this.isAnalyzing = false;
        this.statusText = '就绪';
        this.statusKind = 'idle';
        this.banner = null;
        this.modalState = null;

        this.snapshot = null;
        this.loreIndex = null;
        this.settings = null;
        this.ignoredIds = [];
        this.userName = '';
        this.charScopeKey = '__global__';

        this.toastTimer = null;
        this.onResizeBound = () => {
            this.positionFab();
            if (this.isOpen) this.positionWindow();
        };
    }

    mount(settings) {
        this.settings = settings;
        document.getElementById('stsc-root')?.remove();

        const root = document.createElement('div');
        root.id = 'stsc-root';
        root.style.setProperty('--stsc-win-width', `${settings.windowWidth || 410}px`);
        if (!settings.enabled) root.classList.add('stsc-hidden');

        root.innerHTML = `
            <button type="button" class="stsc-fab" aria-label="打开番薯小助手" title="点击打开番薯小助手（可拖动位置）">
                <span class="stsc-fab-icon">🍠</span>
                <span class="stsc-fab-badge is-empty">0</span>
                <span class="stsc-fab-dot"></span>
            </button>
            <div class="stsc-win-overlay" data-role="overlay"></div>
            <div class="stsc-win" role="dialog" aria-label="番薯小助手悬浮窗">
                <div class="stsc-header">
                    <div class="stsc-header-left">
                        <span class="stsc-title">🍠 番薯小助手</span>
                        <span class="stsc-status-pill" data-role="status-pill">就绪</span>
                    </div>
                    <div class="stsc-header-actions">
                        <button type="button" class="stsc-icon-btn" data-action="reanalyze" title="重新扫描并调用副API分析本楼">
                            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                                <polyline points="23 4 23 10 17 10"></polyline>
                                <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path>
                            </svg>
                        </button>
                        <button type="button" class="stsc-icon-btn" data-action="open-settings" title="打开插件设置">
                            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">
                                <circle cx="12" cy="12" r="3"></circle>
                                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
                            </svg>
                        </button>
                        <button type="button" class="stsc-icon-btn" data-action="close-window" title="关闭">
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
                                <line x1="18" y1="6" x2="6" y2="18"></line>
                                <line x1="6" y1="6" x2="18" y2="18"></line>
                            </svg>
                        </button>
                    </div>
                </div>
                <div class="stsc-switch-bar" data-role="switch-bar">
                    <button type="button" class="stsc-switch-chip is-on" data-action="toggle-global-pause" data-role="global-switch">
                        <span class="stsc-switch-dot"></span>
                        <span>自动运行：开</span>
                    </button>
                    <button type="button" class="stsc-switch-chip is-on" data-action="toggle-char-pause" data-role="char-switch">
                        <span>本卡：开</span>
                    </button>
                </div>
                <div class="stsc-tabs">
                    <button type="button" class="stsc-tab-btn is-active" data-tab="characters">
                        <span>人物速查</span>
                        <span class="stsc-tab-count" data-role="char-count">0</span>
                    </button>
                    <button type="button" class="stsc-tab-btn" data-tab="schedules">
                        <span>User 日程</span>
                        <span class="stsc-tab-count" data-role="sch-count">0</span>
                    </button>
                </div>
                <div class="stsc-banner-slot" data-role="banner-slot"></div>
                <div class="stsc-toolbar" data-role="toolbar"></div>
                <div class="stsc-win-body" data-role="body"></div>
                <div class="stsc-footer" data-role="footer"></div>
                <div data-role="modal-slot"></div>
            </div>
        `;

        document.body.appendChild(root);
        this.root = root;

        this.positionFab();
        this.positionWindow();
        window.addEventListener('resize', this.onResizeBound);
        window.visualViewport?.addEventListener?.('resize', this.onResizeBound);
        window.visualViewport?.addEventListener?.('scroll', this.onResizeBound);

        const fab = root.querySelector('.stsc-fab');
        this.bindFab(fab);
        this.bindWindowEvents();
        this.updateSwitchBar();
        this.updateFabIndicators();
    }

    positionFab() {
        const fab = this.root?.querySelector('.stsc-fab');
        if (!fab) return;
        const size = 44;
        const vw = Math.max(200, window.innerWidth || 390);
        const vh = Math.max(300, window.innerHeight || 700);
        const xPct = Number.isFinite(Number(this.settings?.fabXPercent))
            ? Number(this.settings.fabXPercent)
            : 90;
        const yPct = Number.isFinite(Number(this.settings?.fabYPercent))
            ? Number(this.settings.fabYPercent)
            : 78;

        const left = Math.max(8, Math.min(vw - size - 8, (xPct / 100) * (vw - size)));
        const top = Math.max(54, Math.min(vh - size - 16, (yPct / 100) * (vh - size)));
        fab.style.left = `${Math.round(left)}px`;
        fab.style.top = `${Math.round(top)}px`;
    }

    positionWindow() {
        const overlay = this.root?.querySelector('[data-role="overlay"]');
        const win = this.root?.querySelector('.stsc-win');
        if (!overlay || !win) return;

        const vv = window.visualViewport;
        const vw = Math.max(240, Math.round(vv?.width || window.innerWidth || 390));
        const vh = Math.max(360, Math.round(vv?.height || window.innerHeight || 740));
        const offX = Math.round(vv?.offsetLeft || 0);
        const offY = Math.round(vv?.offsetTop || 0);

        // Explicit pixel overlay covers entire live viewport (never collapses on bottom:0 themes)
        overlay.style.left = `${offX}px`;
        overlay.style.top = `${offY}px`;
        overlay.style.width = `${vw}px`;
        overlay.style.height = `${vh}px`;

        const maxW = Number(this.settings?.windowWidth) || 410;
        const winW = Math.max(280, Math.min(maxW, Math.floor(vw * 0.92)));
        let winH = Math.max(300, Math.min(620, Math.floor(vh * 0.76)));
        const left = offX + Math.floor((vw - winW) / 2);
        const top = offY + Math.max(48, Math.floor((vh - winH) / 2));
        const maxBottom = offY + vh - 12;
        if (top + winH > maxBottom) {
            winH = Math.max(240, maxBottom - top);
        }

        win.style.left = `${left}px`;
        win.style.top = `${top}px`;
        win.style.width = `${winW}px`;
        win.style.height = `${winH}px`;
    }

    bindFab(fab) {
        let dragging = false;
        let moved = false;
        let startX = 0;
        let startY = 0;
        let startLeft = 0;
        let startTop = 0;
        let suppressClickUntil = 0;

        fab.addEventListener('pointerdown', (e) => {
            if (e.button !== 0 && e.pointerType === 'mouse') return;
            dragging = true;
            moved = false;
            startX = e.clientX;
            startY = e.clientY;
            const rect = fab.getBoundingClientRect();
            startLeft = rect.left;
            startTop = rect.top;
            fab.setPointerCapture?.(e.pointerId);
        });

        fab.addEventListener('pointermove', (e) => {
            if (!dragging) return;
            const dx = e.clientX - startX;
            const dy = e.clientY - startY;
            if (!moved && Math.hypot(dx, dy) < 10) return;
            moved = true;
            const size = 44;
            const vw = window.innerWidth;
            const vh = window.innerHeight;
            const nextLeft = Math.max(8, Math.min(vw - size - 8, startLeft + dx));
            const nextTop = Math.max(54, Math.min(vh - size - 16, startTop + dy));
            fab.style.left = `${Math.round(nextLeft)}px`;
            fab.style.top = `${Math.round(nextTop)}px`;
        });

        fab.addEventListener('pointerup', (e) => {
            if (!dragging) return;
            dragging = false;
            try {
                fab.releasePointerCapture?.(e.pointerId);
            } catch {
                // ignore
            }
            if (moved) {
                suppressClickUntil = Date.now() + 350;
                const size = 44;
                const rect = fab.getBoundingClientRect();
                const xPct = Math.round(
                    (rect.left / Math.max(1, window.innerWidth - size)) * 100,
                );
                const yPct = Math.round(
                    (rect.top / Math.max(1, window.innerHeight - size)) * 100,
                );
                this.cb.onFabMoved?.(
                    Math.max(0, Math.min(100, xPct)),
                    Math.max(0, Math.min(100, yPct)),
                );
            }
        });

        fab.addEventListener('pointercancel', (e) => {
            dragging = false;
            moved = false;
            try {
                fab.releasePointerCapture?.(e.pointerId);
            } catch {
                // ignore
            }
        });

        fab.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (Date.now() < suppressClickUntil) return;
            this.toggleOpen();
        });
    }

    bindWindowEvents() {
        const overlay = this.root.querySelector('[data-role="overlay"]');
        overlay?.addEventListener('click', (e) => {
            if (e.target === overlay && Date.now() - this.openedAt >= 260) {
                this.setOpen(false);
            }
        });

        this.root.addEventListener('click', (e) => {
            const target = e.target.closest(
                '[data-action], [data-tab], [data-char-filter], [data-sch-filter]',
            );
            if (!target) return;

            if (target.dataset.tab) {
                this.activeTab = target.dataset.tab;
                this.render();
                return;
            }
            if (target.dataset.charFilter) {
                this.charFilter = target.dataset.charFilter;
                this.render();
                return;
            }
            if (target.dataset.schFilter) {
                this.scheduleFilter = target.dataset.schFilter;
                this.render();
                return;
            }

            const action = target.dataset.action;
            const id = target.dataset.id || '';

            switch (action) {
                case 'close-window':
                    this.setOpen(false);
                    break;
                case 'toggle-global-pause':
                    this.cb.onToggleGlobalPause?.();
                    break;
                case 'toggle-char-pause':
                    this.cb.onToggleCharPause?.();
                    break;
                case 'reanalyze':
                    this.cb.onReanalyze?.();
                    break;
                case 'open-settings':
                    this.cb.onOpenSettings?.();
                    break;
                case 'dismiss-banner':
                    this.banner = null;
                    this.renderBanner();
                    break;
                case 'clear-search':
                    this.searchQuery = '';
                    this.render();
                    break;
                case 'toggle-char-card':
                    if (this.expandedChars.has(id)) this.expandedChars.delete(id);
                    else this.expandedChars.add(id);
                    this.renderBody();
                    break;
                case 'toggle-history':
                    if (this.expandedHistories.has(id)) this.expandedHistories.delete(id);
                    else this.expandedHistories.add(id);
                    this.renderBody();
                    break;
                case 'toggle-spoiler':
                    if (this.expandedSpoilers.has(id)) this.expandedSpoilers.delete(id);
                    else this.expandedSpoilers.add(id);
                    this.renderBody();
                    break;
                case 'switch-char-view': {
                    const mode = target.dataset.mode === 'structured' ? 'structured' : 'raw';
                    this.charViewOverrides.set(id, mode);
                    this.renderBody();
                    break;
                }
                case 'reverify-char-lore':
                    this.cb.onReverifyCharacterLore?.(id);
                    break;
                case 'structurize-char':
                    this.charViewOverrides.set(id, 'structured');
                    this.cb.onStructurizeCharacter?.(id);
                    break;
                case 'refresh-all-profiles':
                    this.cb.onRefreshAllProfiles?.();
                    break;
                case 'ignore-char':
                    this.cb.onIgnoreCharacter?.(id, true);
                    break;
                case 'unignore-char':
                    this.cb.onIgnoreCharacter?.(id, false);
                    break;
                case 'delete-char':
                    this.cb.onDeleteCharacter?.(id);
                    break;
                case 'copy-char-lore':
                    this.handleCopyCharLore(id);
                    break;
                case 'open-edit-char':
                    this.openEditCharModal(id);
                    break;
                case 'open-add-char':
                    this.modalState = { type: 'add_char', data: {} };
                    this.renderModal();
                    break;
                case 'open-merge-char':
                    this.modalState = { type: 'merge_char', data: { fromId: id } };
                    this.renderModal();
                    break;
                case 'jump-to-char':
                    this.jumpToCharacterByName(target.dataset.name || '');
                    break;
                case 'sch-status':
                    this.cb.onUpdateScheduleStatus?.(id, target.dataset.status);
                    break;
                case 'sch-delete':
                    this.cb.onDeleteSchedule?.(id);
                    break;
                case 'open-edit-sch':
                    this.openEditScheduleModal(id);
                    break;
                case 'open-add-sch':
                    this.modalState = { type: 'add_schedule', data: {} };
                    this.renderModal();
                    break;
                case 'open-edit-time':
                    this.modalState = {
                        type: 'edit_time',
                        data: { storyTime: this.snapshot?.storyTime || '' },
                    };
                    this.renderModal();
                    break;
                case 'open-full-settings':
                    this.modalState = null;
                    this.renderModal();
                    this.cb.onOpenFullSettings?.();
                    break;
                case 'modal-fetch-models':
                    this.handleModalFetchModels();
                    break;
                case 'modal-test-api':
                    this.handleModalTestApi();
                    break;
                case 'modal-pick-model': {
                    const picked = (target.dataset.model || '').trim();
                    if (picked && this.modalState?.type === 'api_config') {
                        this.modalState.data.model = picked;
                        this.modalState.data.showPicker = false;
                        const inputEl = this.root.querySelector('#stsc-ma-model');
                        if (inputEl) inputEl.value = picked;
                        this.renderModal();
                        this.showToast(`已选中：${picked}`);
                    }
                    break;
                }
                case 'modal-toggle-picker':
                    if (this.modalState?.type === 'api_config') {
                        this.syncApiModalDraftFromDom();
                        this.modalState.data.showPicker = !this.modalState.data.showPicker;
                        this.renderModal();
                    }
                    break;
                case 'close-modal':
                    this.modalState = null;
                    this.renderModal();
                    break;
                case 'submit-modal':
                    this.handleModalSubmit();
                    break;
                default:
                    break;
            }
        });

        this.root.addEventListener('input', (e) => {
            if (e.target.matches('[data-role="search-input"]')) {
                this.searchQuery = e.target.value || '';
                const clearBtn = this.root.querySelector('[data-action="clear-search"]');
                if (clearBtn) {
                    clearBtn.style.display = this.searchQuery ? '' : 'none';
                }
                this.renderBody();
            } else if (e.target.matches('#stsc-ma-filter') && this.modalState?.type === 'api_config') {
                this.modalState.data.modelFilter = e.target.value || '';
                this.renderApiModalListOnly();
            }
        });

        this.root.addEventListener('change', (e) => {
            if (e.target.matches('#stsc-ma-mode') && this.modalState?.type === 'api_config') {
                this.syncApiModalDraftFromDom();
                this.modalState.data.apiMode = e.target.value === 'profile' ? 'profile' : 'custom';
                this.renderModal();
            }
        });
    }

    setOpen(open) {
        this.isOpen = Boolean(open);
        if (!this.root) return;
        if (this.isOpen) {
            this.openedAt = Date.now();
            this.hasUnread = false;
            this.positionWindow();
        }
        this.root.classList.toggle('stsc-open', this.isOpen);
        this.updateFabIndicators();
        if (this.isOpen) {
            this.render();
        }
    }

    toggleOpen() {
        this.setOpen(!this.isOpen);
    }

    applySettings(settings) {
        this.settings = settings;
        if (!this.root) return;
        this.root.classList.toggle('stsc-hidden', !settings.enabled);
        this.root.style.setProperty('--stsc-win-width', `${settings.windowWidth || 410}px`);
        this.positionFab();
        if (this.isOpen) this.positionWindow();
        this.updateSwitchBar();
        this.updateFabIndicators();
        if (this.isOpen) this.render();
    }

    setData({
        snapshot,
        loreIndex,
        ignoredIds,
        userName = '',
        charScopeKey = '',
        markUnread = false,
    }) {
        this.snapshot = snapshot;
        this.loreIndex = loreIndex;
        this.ignoredIds = ignoredIds || [];
        if (userName) this.userName = userName;
        if (charScopeKey) this.charScopeKey = charScopeKey;
        if (markUnread && !this.isOpen) {
            this.hasUnread = true;
        }
        this.updateSwitchBar();
        this.updateFabIndicators();
        if (this.isOpen) {
            this.render();
        }
    }

    isEffectivelyPaused() {
        if (!this.settings) return false;
        if (this.settings.paused) return true;
        if (this.charScopeKey && this.settings.disabledChars?.[this.charScopeKey]) return true;
        return false;
    }

    updateSwitchBar() {
        if (!this.root) return;
        const globalBtn = this.root.querySelector('[data-role="global-switch"]');
        const charBtn = this.root.querySelector('[data-role="char-switch"]');
        const isGlobalPaused = Boolean(this.settings?.paused);
        const isCharDisabled = Boolean(
            this.charScopeKey && this.settings?.disabledChars?.[this.charScopeKey],
        );

        if (globalBtn) {
            globalBtn.classList.toggle('is-on', !isGlobalPaused);
            globalBtn.classList.toggle('is-off', isGlobalPaused);
            globalBtn.innerHTML = isGlobalPaused
                ? '<span class="stsc-switch-dot"></span><span>总开关：已暂停</span>'
                : '<span class="stsc-switch-dot"></span><span>总开关：运行中</span>';
            globalBtn.title = isGlobalPaused
                ? '点击恢复全局自动扫描与副API调用'
                : '点击暂停全局自动扫描与副API调用';
        }

        if (charBtn) {
            charBtn.classList.toggle('is-on', !isCharDisabled);
            charBtn.classList.toggle('is-off', isCharDisabled);
            charBtn.textContent = isCharDisabled ? '本卡：已关闭' : '本卡：已开启';
            charBtn.title = isCharDisabled
                ? '点击为当前角色卡重新开启自动运行'
                : '点击仅关闭当前角色卡的自动扫描与副API调用（不影响其他卡）';
        }
    }

    setStatus(kind, text, banner = null) {
        this.statusKind = kind;
        this.statusText = text;
        this.isAnalyzing = kind === 'loading';
        if (banner !== undefined) {
            this.banner = banner;
        }
        if (!this.root) return;

        const pill = this.root.querySelector('[data-role="status-pill"]');
        if (pill) {
            pill.textContent = text;
            pill.className = `stsc-status-pill ${kind === 'loading' ? 'is-loading' : kind === 'error' ? 'is-error' : kind === 'ok' ? 'is-ok' : ''}`;
            pill.title = banner?.text || text;
        }
        const reBtn = this.root.querySelector('[data-action="reanalyze"]');
        if (reBtn) reBtn.classList.toggle('is-spinning', this.isAnalyzing);

        this.updateFabIndicators();
        this.renderBanner();
    }

    updateFabIndicators() {
        if (!this.root) return;
        const fab = this.root.querySelector('.stsc-fab');
        const badge = this.root.querySelector('.stsc-fab-badge');
        if (!fab || !badge) return;

        fab.classList.toggle('is-analyzing', this.isAnalyzing);
        fab.classList.toggle('has-unread', this.hasUnread);
        fab.classList.toggle('is-paused', this.isEffectivelyPaused());

        const activeSchCount = this.getActiveScheduleCount();
        const presentCount = this.getPresentCharCount();
        const displayCount = activeSchCount || presentCount;

        if (this.settings?.showBadgeCount && displayCount > 0) {
            badge.textContent = displayCount > 99 ? '99+' : String(displayCount);
            badge.classList.remove('is-empty');
        } else {
            badge.classList.add('is-empty');
        }
    }

    getActiveScheduleCount() {
        return (this.snapshot?.schedules || []).filter(
            (s) => s.status === SCHEDULE_STATUS.CONFIRMED || s.status === SCHEDULE_STATUS.TENTATIVE,
        ).length;
    }

    getPresentCharCount() {
        const ignoredSet = new Set(this.ignoredIds || []);
        return (this.snapshot?.presentIds || []).filter((id) => !ignoredSet.has(id)).length;
    }

    setCharRefreshing(charId, loading) {
        if (loading) this.refreshingCharIds.add(charId);
        else this.refreshingCharIds.delete(charId);
        if (this.isOpen && this.activeTab === 'characters') {
            this.renderBody();
        }
    }

    showToast(msg) {
        const win = this.root?.querySelector('.stsc-win');
        if (!win) return;
        win.querySelector('.stsc-toast')?.remove();
        const el = document.createElement('div');
        el.className = 'stsc-toast';
        el.textContent = msg;
        win.appendChild(el);
        clearTimeout(this.toastTimer);
        this.toastTimer = setTimeout(() => el.remove(), 2200);
    }

    getVisibleTrackedCharacters() {
        const snap = this.snapshot;
        const ignoredSet = new Set(this.ignoredIds || []);
        const rejectedSet = new Set(snap?.rejectedIds || []);

        return Object.values(snap?.characters || {}).filter((c) => {
            if (ignoredSet.has(c.id) || rejectedSet.has(c.id)) return false;
            return true;
        });
    }

    render() {
        if (!this.root) return;
        const charCountEl = this.root.querySelector('[data-role="char-count"]');
        const schCountEl = this.root.querySelector('[data-role="sch-count"]');
        const trackedVisible = this.getVisibleTrackedCharacters().length;

        if (charCountEl) charCountEl.textContent = String(trackedVisible);
        if (schCountEl) schCountEl.textContent = String(this.getActiveScheduleCount());

        for (const btn of this.root.querySelectorAll('.stsc-tab-btn')) {
            btn.classList.toggle('is-active', btn.dataset.tab === this.activeTab);
        }

        this.updateSwitchBar();
        this.renderBanner();
        this.renderToolbar();
        this.renderBody();
        this.renderFooter();
        this.renderModal();
    }

    renderBanner() {
        const slot = this.root?.querySelector('[data-role="banner-slot"]');
        if (!slot) return;
        if (!this.banner) {
            slot.innerHTML = '';
            return;
        }
        const cls = this.banner.kind === 'error' ? 'is-error' : 'is-warn';
        slot.innerHTML = `
            <div class="stsc-banner ${cls}">
                <span>${escapeHtml(this.banner.text)}</span>
                <button type="button" class="stsc-banner-close" data-action="dismiss-banner" title="关闭提示">×</button>
            </div>
        `;
    }

    renderToolbar() {
        const tb = this.root?.querySelector('[data-role="toolbar"]');
        if (!tb) return;

        if (this.activeTab === 'characters') {
            const ignoredCount = (this.ignoredIds || []).length;
            tb.innerHTML = `
                <div class="stsc-search-wrap">
                    <input type="text" class="stsc-search-input" data-role="search-input"
                        placeholder="搜索名字、别名、身份或世界书内容..."
                        value="${escapeHtml(this.searchQuery)}" />
                    <button type="button" class="stsc-search-clear" data-action="clear-search" style="${this.searchQuery ? '' : 'display:none;'}">×</button>
                </div>
                <div class="stsc-filter-row">
                    <button type="button" class="stsc-pill ${this.charFilter === 'default' ? 'is-active' : ''}" data-char-filter="default">本楼 & 已遇</button>
                    <button type="button" class="stsc-pill ${this.charFilter === 'evolved' ? 'is-active' : ''}" data-char-filter="evolved">有剧情变化</button>
                    <button type="button" class="stsc-pill ${this.charFilter === 'all_lore' ? 'is-active' : ''}" data-char-filter="all_lore">全部世界书</button>
                    ${ignoredCount ? `<button type="button" class="stsc-pill ${this.charFilter === 'ignored' ? 'is-active' : ''}" data-char-filter="ignored">已忽略 (${ignoredCount})</button>` : ''}
                </div>
            `;
        } else {
            const storyTime = this.snapshot?.storyTime || '';
            tb.innerHTML = `
                <div class="stsc-time-bar">
                    <div>
                        <span>🕒 当前时间：</span>
                        ${
                            storyTime
                                ? `<span class="stsc-time-value">${escapeHtml(storyTime)}</span>`
                                : `<span class="stsc-time-empty">尚未锚定</span>`
                        }
                    </div>
                    <button type="button" class="stsc-mini-btn" data-action="open-edit-time">修改</button>
                </div>
                <div class="stsc-filter-row">
                    <button type="button" class="stsc-pill ${this.scheduleFilter === 'active' ? 'is-active' : ''}" data-sch-filter="active">待办 & 待确认</button>
                    <button type="button" class="stsc-pill ${this.scheduleFilter === 'done' ? 'is-active' : ''}" data-sch-filter="done">已完成</button>
                    <button type="button" class="stsc-pill ${this.scheduleFilter === 'cancelled' ? 'is-active' : ''}" data-sch-filter="cancelled">已取消</button>
                    <button type="button" class="stsc-pill ${this.scheduleFilter === 'all' ? 'is-active' : ''}" data-sch-filter="all">全部</button>
                </div>
            `;
        }
    }

    renderBody() {
        const body = this.root?.querySelector('[data-role="body"]');
        if (!body) return;
        if (this.activeTab === 'characters') {
            this.renderCharactersBody(body);
        } else {
            this.renderSchedulesBody(body);
        }
    }

    hasDynamicContent(rec) {
        if (!rec) return false;
        const dyn = rec.dynamic || {};
        const hasFields = Object.values(dyn).some((v) => typeof v === 'string' && v.trim());
        const hasHistory = Array.isArray(rec.history) && rec.history.length > 0;
        return hasFields || hasHistory;
    }

    matchesSearch(item, loreEntry, q) {
        if (!q) return true;
        const lq = q.toLowerCase();
        const hay = [
            item.name,
            ...(item.aliases || []),
            item.baseSummary,
            ...Object.values(item.dynamic || {}),
            loreEntry?.comment,
            loreEntry?.bookName,
            loreEntry?.content,
        ]
            .filter(Boolean)
            .join('\n')
            .toLowerCase();
        return hay.includes(lq);
    }

    renderCharactersBody(body) {
        const snap = this.snapshot;
        const loreIndex = this.loreIndex;
        const ignoredSet = new Set(this.ignoredIds || []);
        const presentSet = new Set(snap?.presentIds || []);
        const q = this.searchQuery.trim();

        if (this.charFilter === 'ignored') {
            const ignoredItems = Array.from(ignoredSet)
                .map((id) => {
                    const entry = loreIndex?.byId?.[id];
                    const rec = snap?.characters?.[id];
                    if (!entry && !rec) return null;
                    return {
                        id,
                        name: rec?.name || entry?.name || id,
                        source: rec?.source || entry?.source || 'worldbook',
                        bookName: entry?.bookName || rec?.sourceMeta?.bookName || '',
                        comment: entry?.comment || '',
                    };
                })
                .filter(Boolean);

            if (!ignoredItems.length) {
                body.innerHTML = `<div class="stsc-empty">暂无已忽略词条。</div>`;
                return;
            }
            body.innerHTML = ignoredItems
                .map(
                    (it) => `
                <div class="stsc-card">
                    <div class="stsc-card-head" style="cursor:default">
                        <div class="stsc-card-head-main">
                            <div class="stsc-card-title-row">
                                <span class="stsc-char-name">${escapeHtml(it.name)}</span>
                                <span class="stsc-tag stsc-tag-${escapeHtml(it.source)}">${escapeHtml(CHAR_SOURCE_LABELS[it.source] || it.source)}</span>
                            </div>
                            ${it.bookName || it.comment ? `<div class="stsc-card-preview">${escapeHtml([it.bookName, it.comment].filter(Boolean).join(' · '))}</div>` : ''}
                        </div>
                        <button type="button" class="stsc-mini-btn is-primary" data-action="unignore-char" data-id="${escapeHtml(it.id)}">恢复</button>
                    </div>
                </div>`,
                )
                .join('');
            return;
        }

        if (this.charFilter === 'all_lore') {
            const entries = (loreIndex?.entries || []).filter((e) => !ignoredSet.has(e.id));
            const filtered = entries.filter((e) => {
                const rec = snap?.characters?.[e.id] || {
                    id: e.id,
                    name: e.name,
                    aliases: e.keys,
                    source: e.source,
                };
                return this.matchesSearch(rec, e, q);
            });
            if (!filtered.length) {
                body.innerHTML = `<div class="stsc-empty">${q ? '没有匹配的世界书词条。' : '当前角色卡未加载到世界书或卡面词条。'}</div>`;
                return;
            }
            body.innerHTML =
                `<div class="stsc-section-label"><span>当前全部生效世界书与卡面（${filtered.length}）</span></div>` +
                filtered
                    .map((e) => {
                        const rec = snap?.characters?.[e.id] || {
                            id: e.id,
                            name: e.name,
                            aliases: (e.keys || []).filter(
                                (k) => normalizeName(k) !== normalizeName(e.name),
                            ),
                            source: e.source,
                            sourceMeta: { bookName: e.bookName, uid: e.uid, comment: e.comment },
                            dynamic: {},
                            history: [],
                        };
                        return this.renderCharCardHtml(rec, e, presentSet.has(e.id));
                    })
                    .join('');
            return;
        }

        const trackedAll = this.getVisibleTrackedCharacters();

        if (this.charFilter === 'evolved') {
            const evolved = trackedAll
                .filter((c) => this.hasDynamicContent(c))
                .filter((c) => this.matchesSearch(c, loreIndex?.byId?.[c.id], q))
                .sort((a, b) => (b.lastSeenFloor ?? -1) - (a.lastSeenFloor ?? -1));

            if (!evolved.length) {
                body.innerHTML = `<div class="stsc-empty">还没有记录到角色外貌/身份/关系等剧情演化。<br>剧情推进后，副 API 会自动捕捉角色变化并汇总于此。</div>`;
                return;
            }
            body.innerHTML =
                `<div class="stsc-section-label"><span>已发生剧情演化的角色（${evolved.length}）</span></div>` +
                evolved
                    .map((c) =>
                        this.renderCharCardHtml(c, loreIndex?.byId?.[c.id], presentSet.has(c.id)),
                    )
                    .join('');
            return;
        }

        const presentList = trackedAll
            .filter((c) => presentSet.has(c.id))
            .filter((c) => this.matchesSearch(c, loreIndex?.byId?.[c.id], q))
            .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));

        const historyList = trackedAll
            .filter((c) => !presentSet.has(c.id))
            .filter((c) => this.matchesSearch(c, loreIndex?.byId?.[c.id], q))
            .sort((a, b) => (b.lastSeenFloor ?? -1) - (a.lastSeenFloor ?? -1));

        if (!presentList.length && !historyList.length) {
            body.innerHTML = `
                <div class="stsc-empty">
                    ${
                        q
                            ? '当前已遇人物中未找到匹配项。<br>可切换到「全部世界书」搜索未出场角色。'
                            : '当前还没有扫描到出场人物。<br>发送一条消息或点击右上角 <b>刷新按钮</b>，插件会自动扫描本楼人物与世界书设定。'
                    }
                </div>
            `;
            return;
        }

        let html = '';
        if (presentList.length) {
            html += `<div class="stsc-section-label"><span>✦ 本楼出场 / 提及（${presentList.length}）</span></div>`;
            html += presentList
                .map((c) => this.renderCharCardHtml(c, loreIndex?.byId?.[c.id], true))
                .join('');
        }
        if (historyList.length) {
            html += `<div class="stsc-section-label"><span>已遇人物图鉴（${historyList.length}）</span><span>按最近出场排序</span></div>`;
            html += historyList
                .map((c) => this.renderCharCardHtml(c, loreIndex?.byId?.[c.id], false))
                .join('');
        }
        body.innerHTML = html;
    }

    renderCharCardHtml(rec, loreEntry, isPresent) {
        const isExpanded = this.expandedChars.has(rec.id);
        const isHighlighted = this.highlightedCharId === rec.id;
        const source = rec.source || loreEntry?.source || 'worldbook';
        const dyn = rec.dynamic || {};
        const hasDyn = this.hasDynamicContent(rec);
        const initial = (rec.name || '?').slice(0, 1);

        const verifiedEntries = getVerifiedLoreEntriesForCharacter(rec, this.loreIndex);
        const primaryEntry = verifiedEntries[0] || loreEntry || null;
        const structured = rec.structuredProfile || null;

        const previewParts = [];
        if (dyn.identity) previewParts.push(dyn.identity);
        if (dyn.relationship) previewParts.push(`关系：${dyn.relationship}`);
        if (!previewParts.length && structured?.identity) {
            previewParts.push(structured.identity.replace(/\s+/g, ' ').slice(0, 88));
        }
        if (!previewParts.length && primaryEntry?.content) {
            const { publicText } = splitSpoilerContent(
                primaryEntry.content,
                this.settings?.spoilerPatterns || '',
            );
            const cleanPrev = buildLorePreviewText(publicText, this.userName, 88);
            if (cleanPrev) previewParts.push(cleanPrev);
        }
        if (!previewParts.length && rec.baseSummary) {
            previewParts.push(buildLorePreviewText(rec.baseSummary, this.userName, 88));
        }

        let detailHtml = '';
        if (isExpanded) {
            const aliasHtml = rec.aliases?.length
                ? `<div class="stsc-alias-row">${rec.aliases
                      .map((a) => `<span class="stsc-alias-chip">${escapeHtml(a)}</span>`)
                      .join('')}</div>`
                : '';

            let dynLayerHtml = '';
            if (hasDyn) {
                const kvRows = Object.entries(DYNAMIC_FIELD_LABELS)
                    .filter(([k]) => dyn[k] && String(dyn[k]).trim())
                    .map(
                        ([k, label]) =>
                            `<div class="stsc-kv-item"><span class="stsc-kv-key">${escapeHtml(label)}：</span>${escapeHtml(dyn[k])}</div>`,
                    )
                    .join('');

                let historyHtml = '';
                if (Array.isArray(rec.history) && rec.history.length) {
                    const showHist = this.expandedHistories.has(rec.id);
                    historyHtml = `
                        <button type="button" class="stsc-history-toggle" data-action="toggle-history" data-id="${escapeHtml(rec.id)}">
                            ${showHist ? '▾' : '▸'} 剧情变化时间线（${rec.history.length}）
                        </button>
                        ${
                            showHist
                                ? `<div class="stsc-history-list">${rec.history
                                      .slice()
                                      .reverse()
                                      .map(
                                          (h) => `
                                    <div class="stsc-history-item">
                                        <div><span class="stsc-history-floor">[第${(h.floor ?? 0) + 1}楼]</span>${escapeHtml(h.summary)}</div>
                                        ${h.evidence ? `<div class="stsc-evidence">「${escapeHtml(h.evidence)}」</div>` : ''}
                                    </div>`,
                                      )
                                      .join('')}</div>`
                                : ''
                        }
                    `;
                }

                dynLayerHtml = `
                    <div class="stsc-layer stsc-layer-dynamic">
                        <div class="stsc-layer-title">⚡ 当前现状与剧情演化</div>
                        ${kvRows ? `<div class="stsc-kv-list">${kvRows}</div>` : ''}
                        ${historyHtml}
                    </div>
                `;
            }

            // Layer 2: AI-Verified Verbatim Worldbook Entries OR Chat-Derived Fallback Profile
            let staticLayerHtml = '';
            const defaultView = this.settings?.charProfileView === 'structured' ? 'structured' : 'raw';
            const activeView = this.charViewOverrides.get(rec.id) || defaultView;
            const isRefreshing = this.refreshingCharIds.has(rec.id);

            const renderVerbatimEntriesHtml = () => {
                if (verifiedEntries.length > 0) {
                    const showSpoiler = this.expandedSpoilers.has(rec.id);
                    const allHiddenBlocks = [];
                    const reasonBanner = rec.loreCheckReason
                        ? `<div class="stsc-lore-meta">✓ AI 质检：${escapeHtml(rec.loreCheckReason)}</div>`
                        : '';
                    const entryBlocks = verifiedEntries
                        .map((entry, idx) => {
                            const { publicText, hiddenBlocks } = splitSpoilerContent(
                                entry.content,
                                this.settings?.spoilerPatterns || '',
                            );
                            for (const hb of hiddenBlocks) allHiddenBlocks.push(hb);
                            const metaLabel = [
                                entry.bookName,
                                entry.comment || entry.name,
                                `${entry.charCount || entry.content.length}字`,
                            ]
                                .filter(Boolean)
                                .join(' · ');
                            return `
                                <div class="stsc-entry-block ${idx > 0 ? 'has-sep' : ''}">
                                    <div class="stsc-lore-meta">来源 ${idx + 1}：${escapeHtml(metaLabel)}</div>
                                    <div class="stsc-lore-content">${
                                        publicText
                                            ? formatLoreToHtml(publicText, this.userName)
                                            : '<p class="stsc-lore-p">（此条目全部内容已被隐藏规则折叠）</p>'
                                    }</div>
                                </div>
                            `;
                        })
                        .join('');

                    const spoilerHtml = allHiddenBlocks.length
                        ? `<button type="button" class="stsc-spoiler-btn" data-action="toggle-spoiler" data-id="${escapeHtml(rec.id)}">
                               ${showSpoiler ? '🔓 收起隐藏设定' : `🔒 展开隐藏设定（防剧透，共 ${allHiddenBlocks.length} 处）`}
                           </button>
                           ${
                               showSpoiler
                                   ? `<div class="stsc-spoiler-box">${formatLoreToHtml(allHiddenBlocks.join('\n\n---\n\n'), this.userName)}</div>`
                                   : ''
                           }`
                        : '';

                    return `${reasonBanner}${entryBlocks}${spoilerHtml}`;
                }

                // Worldbook verified as having NO valid entry -> show chat-derived summary clearly
                const reasonLine = rec.loreCheckReason
                    ? `世界书质检：${rec.loreCheckReason}（已根据聊天记录自行记录）`
                    : '世界书中未找到此角色的有效设定，以下为根据聊天记录自动整理的档案：';
                return `
                    <div class="stsc-lore-meta">${escapeHtml(reasonLine)}</div>
                    <div class="stsc-lore-content">${
                        rec.baseSummary
                            ? formatLoreToHtml(rec.baseSummary, this.userName)
                            : '<p class="stsc-lore-p">（目前仅在聊天中简短登场，后续剧情将自动补充其信息）</p>'
                    }</div>
                `;
            };

            const renderStructuredHtml = () => {
                if (structured) {
                    const sectionsHtml = Object.entries(PROFILE_SECTION_LABELS)
                        .filter(([k]) => structured[k] && String(structured[k]).trim())
                        .map(
                            ([k, label]) => `
                                <div class="stsc-profile-sec">
                                    <div class="stsc-profile-sec-title">${escapeHtml(label)}</div>
                                    <div class="stsc-lore-content">${formatLoreToHtml(structured[k], this.userName)}</div>
                                </div>
                            `,
                        )
                        .join('');

                    const showSpoiler = this.expandedSpoilers.has(`sp:${rec.id}`);
                    const secretHtml = structured.secrets
                        ? `<button type="button" class="stsc-spoiler-btn" data-action="toggle-spoiler" data-id="sp:${escapeHtml(rec.id)}">
                               ${showSpoiler ? '🔓 收起隐藏设定' : '🔒 展开隐藏设定（防剧透）'}
                           </button>
                           ${
                               showSpoiler
                                   ? `<div class="stsc-spoiler-box">${formatLoreToHtml(structured.secrets, this.userName)}</div>`
                                   : ''
                           }`
                        : '';

                    return `${sectionsHtml || '<p class="stsc-lore-p">（暂无分栏信息）</p>'}${secretHtml}`;
                }

                return `
                    <div class="stsc-struct-callout">
                        <span>按【身份 / 外貌 / 性格 / 身世背景 / 关系】提炼摘要</span>
                        <button type="button" class="stsc-mini-btn is-primary" data-action="structurize-char" data-id="${escapeHtml(rec.id)}" ${isRefreshing ? 'disabled' : ''}>
                            ${isRefreshing ? '⏳ 整理中...' : '✨ 生成整理版'}
                        </button>
                    </div>
                    ${renderVerbatimEntriesHtml()}
                `;
            };

            const layerTitle =
                verifiedEntries.length > 0
                    ? `📖 世界书原文（匹配 ${verifiedEntries.length} 条）`
                    : '📝 聊天记录档案';

            staticLayerHtml = `
                <div class="stsc-layer">
                    <div class="stsc-layer-head">
                        <span class="stsc-layer-title" style="margin-bottom:0;">${escapeHtml(layerTitle)}</span>
                        <div class="stsc-view-switch">
                            <button type="button" class="stsc-switch-btn ${activeView === 'raw' ? 'is-active' : ''}" data-action="switch-char-view" data-id="${escapeHtml(rec.id)}" data-mode="raw">📄 原文</button>
                            <button type="button" class="stsc-switch-btn ${activeView === 'structured' ? 'is-active' : ''}" data-action="switch-char-view" data-id="${escapeHtml(rec.id)}" data-mode="structured">✨ 整理版</button>
                        </div>
                    </div>
                    ${activeView === 'structured' ? renderStructuredHtml() : renderVerbatimEntriesHtml()}
                </div>
            `;

            const isDynamicChar = source === 'dynamic' || source === 'note';
            const actionsHtml = `
                <div class="stsc-card-actions">
                    <button type="button" class="stsc-mini-btn is-primary" data-action="reverify-char-lore" data-id="${escapeHtml(rec.id)}" ${isRefreshing ? 'disabled' : ''}>
                        ${isRefreshing ? '⏳ 质检中...' : '🔄 重检世界书'}
                    </button>
                    <button type="button" class="stsc-mini-btn" data-action="structurize-char" data-id="${escapeHtml(rec.id)}" ${isRefreshing ? 'disabled' : ''}>✨ 整理分栏</button>
                    <button type="button" class="stsc-mini-btn" data-action="open-edit-char" data-id="${escapeHtml(rec.id)}">编辑现状</button>
                    <button type="button" class="stsc-mini-btn" data-action="open-merge-char" data-id="${escapeHtml(rec.id)}">合并档案</button>
                    <button type="button" class="stsc-mini-btn" data-action="copy-char-lore" data-id="${escapeHtml(rec.id)}">复制档案</button>
                    ${
                        isDynamicChar
                            ? `<button type="button" class="stsc-mini-btn is-danger" data-action="delete-char" data-id="${escapeHtml(rec.id)}">删除</button>`
                            : `<button type="button" class="stsc-mini-btn is-danger" data-action="ignore-char" data-id="${escapeHtml(rec.id)}">忽略</button>`
                    }
                </div>
            `;

            detailHtml = `<div class="stsc-card-detail">${aliasHtml}${dynLayerHtml}${staticLayerHtml}${actionsHtml}</div>`;
        }

        return `
            <div class="stsc-card ${isPresent ? 'is-present' : ''} ${isExpanded ? 'is-expanded' : ''} ${isHighlighted ? 'is-highlighted' : ''}" data-char-card="${escapeHtml(rec.id)}">
                <div class="stsc-card-head" data-action="toggle-char-card" data-id="${escapeHtml(rec.id)}">
                    <div class="stsc-avatar">${escapeHtml(initial)}</div>
                    <div class="stsc-card-head-main">
                        <div class="stsc-card-title-row">
                            <span class="stsc-char-name">${escapeHtml(rec.name)}</span>
                            <span class="stsc-tag stsc-tag-${escapeHtml(source)}">${escapeHtml(CHAR_SOURCE_LABELS[source] || source)}</span>
                            ${isPresent ? '<span class="stsc-tag stsc-tag-present">本楼</span>' : ''}
                            ${dyn.status ? `<span class="stsc-tag stsc-tag-status">${escapeHtml(dyn.status)}</span>` : ''}
                            ${hasDyn && !dyn.status ? '<span class="stsc-tag stsc-tag-evolved">已演化</span>' : ''}
                        </div>
                        ${previewParts.length ? `<div class="stsc-card-preview">${escapeHtml(previewParts.join(' · '))}</div>` : ''}
                    </div>
                    <span class="stsc-card-chevron">▸</span>
                </div>
                ${detailHtml}
            </div>
        `;
    }

    renderSchedulesBody(body) {
        const all = this.snapshot?.schedules || [];
        let list = all;
        if (this.scheduleFilter === 'active') {
            list = all.filter(
                (s) =>
                    s.status === SCHEDULE_STATUS.TENTATIVE ||
                    s.status === SCHEDULE_STATUS.CONFIRMED,
            );
        } else if (this.scheduleFilter === 'done') {
            list = all.filter((s) => s.status === SCHEDULE_STATUS.DONE);
        } else if (this.scheduleFilter === 'cancelled') {
            list = all.filter((s) => s.status === SCHEDULE_STATUS.CANCELLED);
        }

        const statusOrder = {
            [SCHEDULE_STATUS.CONFIRMED]: 0,
            [SCHEDULE_STATUS.TENTATIVE]: 1,
            [SCHEDULE_STATUS.DONE]: 2,
            [SCHEDULE_STATUS.CANCELLED]: 3,
        };
        list = list.slice().sort((a, b) => {
            const so = (statusOrder[a.status] ?? 9) - (statusOrder[b.status] ?? 9);
            if (so !== 0) return so;
            return (b.updatedFloor ?? 0) - (a.updatedFloor ?? 0);
        });

        if (!list.length) {
            body.innerHTML = `
                <div class="stsc-empty">
                    ${
                        this.scheduleFilter === 'active'
                            ? '当前没有待办或待确认的 User 日程。<br>剧情里出现约定、计划或他人邀约时，副 API 会自动提取记录。'
                            : '该分类下暂无日程记录。'
                    }
                </div>
            `;
            return;
        }

        body.innerHTML = list.map((s) => this.renderScheduleCardHtml(s)).join('');
    }

    renderScheduleCardHtml(s) {
        const statusLabel = SCHEDULE_STATUS_LABELS[s.status] || s.status;
        const typeLabel = SCHEDULE_TYPE_LABELS[s.type] || '事项';
        const timeDisplay =
            s.resolved_time && s.time_text && s.resolved_time !== s.time_text
                ? `${s.resolved_time}（${s.time_text}）`
                : s.resolved_time || s.time_text || '时间待定';

        const participantsHtml = s.participants?.length
            ? `<div class="stsc-participants">
                   ${s.participants
                       .map(
                           (p) =>
                               `<button type="button" class="stsc-participant-chip" data-action="jump-to-char" data-name="${escapeHtml(p)}">👤 ${escapeHtml(p)}</button>`,
                       )
                       .join('')}
               </div>`
            : '';

        let statusBtns = '';
        if (s.status === SCHEDULE_STATUS.TENTATIVE) {
            statusBtns = `
                <button type="button" class="stsc-mini-btn is-success" data-action="sch-status" data-id="${escapeHtml(s.id)}" data-status="confirmed">✓ 确认约定</button>
                <button type="button" class="stsc-mini-btn is-danger" data-action="sch-status" data-id="${escapeHtml(s.id)}" data-status="cancelled">拒绝/取消</button>
            `;
        } else if (s.status === SCHEDULE_STATUS.CONFIRMED) {
            statusBtns = `
                <button type="button" class="stsc-mini-btn is-success" data-action="sch-status" data-id="${escapeHtml(s.id)}" data-status="done">✓ 完成</button>
                <button type="button" class="stsc-mini-btn" data-action="sch-status" data-id="${escapeHtml(s.id)}" data-status="cancelled">取消</button>
            `;
        } else {
            statusBtns = `
                <button type="button" class="stsc-mini-btn is-primary" data-action="sch-status" data-id="${escapeHtml(s.id)}" data-status="confirmed">↺ 恢复待办</button>
            `;
        }

        return `
            <div class="stsc-sch-card status-${escapeHtml(s.status)}">
                <div class="stsc-sch-top">
                    <div class="stsc-sch-title">${escapeHtml(s.title)}</div>
                    <div class="stsc-sch-badges">
                        <span class="stsc-tag stsc-tag-worldbook">${escapeHtml(typeLabel)}</span>
                        <span class="stsc-tag stsc-status-${escapeHtml(s.status)}">${escapeHtml(statusLabel)}</span>
                    </div>
                </div>
                <div class="stsc-sch-meta">
                    <span>⏰ ${escapeHtml(timeDisplay)}</span>
                    ${s.location ? `<span>📍 ${escapeHtml(s.location)}</span>` : ''}
                    ${Number.isFinite(s.createdFloor) ? `<span>#${s.createdFloor + 1}楼</span>` : ''}
                </div>
                ${participantsHtml}
                ${s.notes ? `<div class="stsc-sch-notes">${escapeHtml(s.notes)}</div>` : ''}
                ${s.evidence ? `<div class="stsc-evidence">依据：「${escapeHtml(s.evidence)}」</div>` : ''}
                <div class="stsc-card-actions">
                    ${statusBtns}
                    <button type="button" class="stsc-mini-btn" data-action="open-edit-sch" data-id="${escapeHtml(s.id)}">编辑</button>
                    <button type="button" class="stsc-mini-btn is-danger" data-action="sch-delete" data-id="${escapeHtml(s.id)}">删除</button>
                </div>
            </div>
        `;
    }

    renderFooter() {
        const footer = this.root?.querySelector('[data-role="footer"]');
        if (!footer) return;

        if (this.activeTab === 'characters') {
            const bookCount = this.loreIndex?.booksLoaded?.length || 0;
            const entryCount = this.loreIndex?.allEntries?.length || this.loreIndex?.entries?.length || 0;
            footer.innerHTML = `
                <span class="stsc-footer-info" title="${escapeHtml((this.loreIndex?.booksLoaded || []).join('、'))}">
                    ${bookCount} 本世界书 · ${entryCount} 条
                </span>
                <div style="display:flex;gap:6px;flex-shrink:0;">
                    <button type="button" class="stsc-mini-btn" data-action="refresh-all-profiles" title="用 AI 重新质检全部已遇人物的世界书词条">🔄 重检世界书</button>
                    <button type="button" class="stsc-primary-btn" data-action="open-add-char">+ 新建人物</button>
                </div>
            `;
        } else {
            const total = (this.snapshot?.schedules || []).length;
            footer.innerHTML = `
                <span class="stsc-footer-info">共 ${total} 条记录 · 按楼层自动快照</span>
                <button type="button" class="stsc-primary-btn" data-action="open-add-sch">+ 添加日程</button>
            `;
        }
    }

    jumpToCharacterByName(name) {
        if (!name) return;
        const norm = normalizeName(name);
        let foundId = null;

        for (const [id, rec] of Object.entries(this.snapshot?.characters || {})) {
            if (
                normalizeName(rec.name) === norm ||
                (rec.aliases || []).some((a) => normalizeName(a) === norm)
            ) {
                foundId = id;
                break;
            }
        }

        let foundInAllLoreOnly = false;
        if (!foundId) {
            for (const entry of this.loreIndex?.entries || []) {
                if (
                    normalizeName(entry.name) === norm ||
                    (entry.matchKeywords || []).some((k) => normalizeName(k) === norm)
                ) {
                    foundId = entry.id;
                    foundInAllLoreOnly = true;
                    break;
                }
            }
        }

        this.activeTab = 'characters';
        this.searchQuery = foundId ? '' : name;
        this.charFilter = foundInAllLoreOnly ? 'all_lore' : 'default';
        if (foundId) {
            this.expandedChars.add(foundId);
            this.highlightedCharId = foundId;
        }
        this.render();

        if (foundId) {
            requestAnimationFrame(() => {
                const card = this.root?.querySelector(
                    `[data-char-card="${CSS.escape(foundId)}"]`,
                );
                card?.scrollIntoView({ behavior: 'smooth', block: 'center' });
            });
            setTimeout(() => {
                if (this.highlightedCharId === foundId) {
                    this.highlightedCharId = null;
                    this.renderBody();
                }
            }, 2200);
        } else {
            this.showToast(`未找到「${name}」的档案，已为你搜索关键词`);
        }
    }

    async handleCopyCharLore(id) {
        const rec = this.snapshot?.characters?.[id];
        const loreEntry = this.loreIndex?.byId?.[id];
        const recordObj = rec || {
            id,
            name: loreEntry?.name || id,
            aliases: loreEntry?.nameAliases || [],
            dynamic: {},
            history: [],
        };
        const verifiedEntries = getVerifiedLoreEntriesForCharacter(recordObj, this.loreIndex);
        const staticCombined = verifiedEntries
            .map((e) => `【${e.comment || e.name}】\n${e.content}`)
            .join('\n\n---\n\n');
        const text = formatCharacterForExport(recordObj, staticCombined || loreEntry?.content || '');
        try {
            await navigator.clipboard.writeText(text);
            this.showToast(`已复制「${recordObj.name}」档案到剪贴板`);
        } catch {
            this.showToast('剪贴板写入失败，请检查浏览器权限');
        }
    }

    openEditScheduleModal(id) {
        const sch = (this.snapshot?.schedules || []).find((s) => s.id === id);
        if (!sch) return;
        this.modalState = { type: 'edit_schedule', data: { ...sch } };
        this.renderModal();
    }

    openEditCharModal(id) {
        const existing = this.snapshot?.characters?.[id];
        const loreEntry = this.loreIndex?.byId?.[id];
        const data = existing
            ? { ...existing, dynamic: { ...(existing.dynamic || {}) } }
            : loreEntry
              ? {
                    id: loreEntry.id,
                    name: loreEntry.name,
                    aliases: loreEntry.keys || [],
                    source: loreEntry.source,
                    baseSummary: '',
                    dynamic: {},
                }
              : null;
        if (!data) return;
        this.modalState = { type: 'edit_char', data };
        this.renderModal();
    }

    openApiConfigModal({ settings, profiles }) {
        this.modalState = {
            type: 'api_config',
            data: {
                apiMode: settings?.apiMode || 'custom',
                baseUrl: settings?.customApi?.baseUrl || '',
                apiKey: settings?.customApi?.apiKey || '',
                model: settings?.customApi?.model || '',
                cachedModels: Array.isArray(settings?.customApi?.cachedModels)
                    ? settings.customApi.cachedModels.slice()
                    : [],
                profileId: settings?.profileId || '',
                profiles: Array.isArray(profiles) ? profiles : [],
                showPicker: false,
                modelFilter: '',
                statusMsg: '',
                statusOk: true,
            },
        };
        this.renderModal();
    }

    syncApiModalDraftFromDom() {
        if (this.modalState?.type !== 'api_config') return;
        const d = this.modalState.data;
        const getVal = (id) => this.root.querySelector(`#${id}`)?.value;
        if (getVal('stsc-ma-mode') !== undefined) d.apiMode = getVal('stsc-ma-mode');
        if (getVal('stsc-ma-url') !== undefined) d.baseUrl = getVal('stsc-ma-url').trim();
        if (getVal('stsc-ma-key') !== undefined) d.apiKey = getVal('stsc-ma-key').trim();
        if (getVal('stsc-ma-model') !== undefined) d.model = getVal('stsc-ma-model').trim();
        if (getVal('stsc-ma-profile') !== undefined) d.profileId = getVal('stsc-ma-profile');
    }

    renderApiModalListOnly() {
        if (this.modalState?.type !== 'api_config') return;
        const listEl = this.root?.querySelector('#stsc-ma-list');
        if (!listEl) return;
        const d = this.modalState.data;
        const q = (d.modelFilter || '').trim().toLowerCase();
        const filtered = q
            ? d.cachedModels.filter((m) => m.toLowerCase().includes(q))
            : d.cachedModels;
        if (!filtered.length) {
            listEl.innerHTML = `<div class="stsc-empty" style="padding:12px;">没有匹配的模型</div>`;
            return;
        }
        listEl.innerHTML = filtered
            .map(
                (m) =>
                    `<button type="button" class="stsc-mini-btn ${m === d.model ? 'is-primary' : ''}" data-action="modal-pick-model" data-model="${escapeHtml(m)}" style="width:100%;text-align:left;word-break:break-all;margin:2px 0;">${m === d.model ? '✓ ' : ''}${escapeHtml(m)}</button>`,
            )
            .join('');
    }

    async handleModalFetchModels() {
        if (this.modalState?.type !== 'api_config') return;
        this.syncApiModalDraftFromDom();
        const d = this.modalState.data;
        d.statusOk = true;
        d.statusMsg = '正在拉取模型列表...';
        this.renderModal();
        try {
            const models = await this.cb.onFetchModelsFromModal?.({
                baseUrl: d.baseUrl,
                apiKey: d.apiKey,
            });
            d.cachedModels = Array.isArray(models) ? models : [];
            d.modelFilter = '';
            d.showPicker = d.cachedModels.length > 0;
            d.statusOk = true;
            d.statusMsg = d.cachedModels.length
                ? `拉取成功，共 ${d.cachedModels.length} 个模型，直接点下方列表选择：`
                : '接口返回成功，但模型列表为空，请手动输入模型名';
        } catch (err) {
            d.statusOk = false;
            d.statusMsg = err?.message || '拉取模型失败';
        }
        this.renderModal();
    }

    async handleModalTestApi() {
        if (this.modalState?.type !== 'api_config') return;
        this.syncApiModalDraftFromDom();
        const d = this.modalState.data;
        d.statusOk = true;
        d.statusMsg = '正在测试副 API 连接...';
        this.renderModal();
        try {
            const reply = await this.cb.onTestApiFromModal?.({
                apiMode: d.apiMode,
                baseUrl: d.baseUrl,
                apiKey: d.apiKey,
                model: d.model,
                profileId: d.profileId,
            });
            d.statusOk = true;
            d.statusMsg = `连接成功！响应：${reply}`;
        } catch (err) {
            d.statusOk = false;
            d.statusMsg = `连接失败：${err?.message || err}`;
        }
        this.renderModal();
    }

    renderModal() {
        const slot = this.root?.querySelector('[data-role="modal-slot"]');
        if (!slot) return;
        if (!this.modalState) {
            slot.innerHTML = '';
            return;
        }

        const { type, data } = this.modalState;
        let inner = '';

        if (type === 'add_schedule' || type === 'edit_schedule') {
            const isEdit = type === 'edit_schedule';
            inner = `
                <div class="stsc-modal-title">
                    <span>${isEdit ? '编辑 User 日程' : '手动添加 User 日程'}</span>
                    <button type="button" class="stsc-icon-btn" data-action="close-modal">✕</button>
                </div>
                <div class="stsc-field">
                    <label>事件标题 *</label>
                    <input type="text" id="stsc-m-title" value="${escapeHtml(data.title || '')}" placeholder="例如：与橘栞去海边祭典" />
                </div>
                <div class="stsc-field-row">
                    <div class="stsc-field">
                        <label>类型</label>
                        <select id="stsc-m-type">
                            ${Object.entries(SCHEDULE_TYPE_LABELS)
                                .map(
                                    ([k, v]) =>
                                        `<option value="${k}" ${(data.type || 'appointment') === k ? 'selected' : ''}>${v}</option>`,
                                )
                                .join('')}
                        </select>
                    </div>
                    <div class="stsc-field">
                        <label>状态</label>
                        <select id="stsc-m-status">
                            ${Object.entries(SCHEDULE_STATUS_LABELS)
                                .map(
                                    ([k, v]) =>
                                        `<option value="${k}" ${(data.status || 'confirmed') === k ? 'selected' : ''}>${v}</option>`,
                                )
                                .join('')}
                        </select>
                    </div>
                </div>
                <div class="stsc-field-row">
                    <div class="stsc-field">
                        <label>时间说法</label>
                        <input type="text" id="stsc-m-timetext" value="${escapeHtml(data.time_text || '')}" placeholder="例如：明晚 19:00" />
                    </div>
                    <div class="stsc-field">
                        <label>换算时间锚点</label>
                        <input type="text" id="stsc-m-resolved" value="${escapeHtml(data.resolved_time || '')}" placeholder="例如：第4天 晚" />
                    </div>
                </div>
                <div class="stsc-field-row">
                    <div class="stsc-field">
                        <label>地点</label>
                        <input type="text" id="stsc-m-location" value="${escapeHtml(data.location || '')}" placeholder="例如：汐见站前" />
                    </div>
                    <div class="stsc-field">
                        <label>约定对象（逗号分隔）</label>
                        <input type="text" id="stsc-m-participants" value="${escapeHtml((data.participants || []).join('，'))}" placeholder="例如：橘栞，雾岛静" />
                    </div>
                </div>
                <div class="stsc-field">
                    <label>备注</label>
                    <textarea id="stsc-m-notes" rows="2" placeholder="可选补充细节">${escapeHtml(data.notes || '')}</textarea>
                </div>
                <div class="stsc-modal-actions">
                    <button type="button" class="stsc-mini-btn" data-action="close-modal">取消</button>
                    <button type="button" class="stsc-primary-btn" data-action="submit-modal">保存</button>
                </div>
            `;
        } else if (type === 'edit_char' || type === 'add_char') {
            const isEdit = type === 'edit_char';
            const dyn = data.dynamic || {};
            inner = `
                <div class="stsc-modal-title">
                    <span>${isEdit ? `编辑「${escapeHtml(data.name)}」现状` : '手动新建人物档案'}</span>
                    <button type="button" class="stsc-icon-btn" data-action="close-modal">✕</button>
                </div>
                <div class="stsc-field-row">
                    <div class="stsc-field">
                        <label>人物名称 *</label>
                        <input type="text" id="stsc-mc-name" value="${escapeHtml(data.name || '')}" placeholder="人物名字" />
                    </div>
                    <div class="stsc-field">
                        <label>别名/称呼（逗号分隔）</label>
                        <input type="text" id="stsc-mc-aliases" value="${escapeHtml((data.aliases || []).join('，'))}" placeholder="昵称、头衔" />
                    </div>
                </div>
                ${
                    !isEdit || data.source === 'dynamic' || data.source === 'note'
                        ? `<div class="stsc-field">
                               <label>基础设定简介</label>
                               <textarea id="stsc-mc-summary" rows="2" placeholder="未在世界书里的基础人物背景">${escapeHtml(data.baseSummary || '')}</textarea>
                           </div>`
                        : ''
                }
                <div class="stsc-field-row">
                    <div class="stsc-field">
                        <label>当前身份</label>
                        <input type="text" id="stsc-mc-identity" value="${escapeHtml(dyn.identity || '')}" />
                    </div>
                    <div class="stsc-field">
                        <label>当前年龄</label>
                        <input type="text" id="stsc-mc-age" value="${escapeHtml(dyn.age || '')}" />
                    </div>
                </div>
                <div class="stsc-field">
                    <label>当前外貌特征变化</label>
                    <input type="text" id="stsc-mc-appearance" value="${escapeHtml(dyn.appearance || '')}" placeholder="如：剪短发、左肩留疤等" />
                </div>
                <div class="stsc-field-row">
                    <div class="stsc-field">
                        <label>与 User 关系</label>
                        <input type="text" id="stsc-mc-relationship" value="${escapeHtml(dyn.relationship || '')}" />
                    </div>
                    <div class="stsc-field">
                        <label>当前状态</label>
                        <input type="text" id="stsc-mc-status" value="${escapeHtml(dyn.status || '')}" placeholder="如：重伤、失踪、热恋" />
                    </div>
                </div>
                <div class="stsc-field">
                    <label>当前去向 / 备注</label>
                    <input type="text" id="stsc-mc-location" value="${escapeHtml(dyn.location || '')}" placeholder="位置或当前动向" />
                </div>
                <div class="stsc-field">
                    <label>追加一条剧情变化记录（可选）</label>
                    <input type="text" id="stsc-mc-milestone" value="" placeholder="留空则不追加时间线" />
                </div>
                <div class="stsc-modal-actions">
                    <button type="button" class="stsc-mini-btn" data-action="close-modal">取消</button>
                    <button type="button" class="stsc-primary-btn" data-action="submit-modal">保存</button>
                </div>
            `;
        } else if (type === 'merge_char') {
            const fromRec = this.snapshot?.characters?.[data.fromId];
            const candidates = [];
            const seen = new Set([data.fromId]);
            for (const c of Object.values(this.snapshot?.characters || {})) {
                if (seen.has(c.id)) continue;
                seen.add(c.id);
                candidates.push({
                    id: c.id,
                    label: `${c.name}（${CHAR_SOURCE_LABELS[c.source] || c.source}）`,
                });
            }
            for (const e of this.loreIndex?.entries || []) {
                if (seen.has(e.id)) continue;
                seen.add(e.id);
                candidates.push({ id: e.id, label: `${e.name}（未出场·世界书）` });
            }

            inner = `
                <div class="stsc-modal-title">
                    <span>合并「${escapeHtml(fromRec?.name || data.fromId)}」到已有角色</span>
                    <button type="button" class="stsc-icon-btn" data-action="close-modal">✕</button>
                </div>
                <div class="stsc-field">
                    <label>将此档案的别名、剧情变化与日程关联并入：</label>
                    <select id="stsc-mm-target">
                        ${candidates
                            .map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.label)}</option>`)
                            .join('')}
                    </select>
                </div>
                <div class="stsc-modal-actions">
                    <button type="button" class="stsc-mini-btn" data-action="close-modal">取消</button>
                    <button type="button" class="stsc-primary-btn" data-action="submit-modal" ${candidates.length ? '' : 'disabled'}>确认合并</button>
                </div>
            `;
        } else if (type === 'api_config') {
            const isProfile = data.apiMode === 'profile';
            const models = data.cachedModels || [];
            const q = (data.modelFilter || '').trim().toLowerCase();
            const filtered = q ? models.filter((m) => m.toLowerCase().includes(q)) : models;
            inner = `
                <div class="stsc-modal-title">
                    <span>⚙️ 副 API 快捷配置</span>
                    <button type="button" class="stsc-icon-btn" data-action="close-modal">✕</button>
                </div>
                <div class="stsc-field">
                    <label>副 API 接入方式</label>
                    <select id="stsc-ma-mode">
                        <option value="custom" ${!isProfile ? 'selected' : ''}>独立 OpenAI 兼容接口（URL + Key + 模型）</option>
                        <option value="profile" ${isProfile ? 'selected' : ''}>酒馆 Connection Profile（免跨域）</option>
                    </select>
                </div>
                ${
                    !isProfile
                        ? `
                    <div class="stsc-field">
                        <label>接口地址（Base URL）</label>
                        <input type="text" id="stsc-ma-url" value="${escapeHtml(data.baseUrl || '')}" placeholder="例如：https://api.deepseek.com/v1" />
                    </div>
                    <div class="stsc-field">
                        <label>API Key</label>
                        <input type="password" id="stsc-ma-key" value="${escapeHtml(data.apiKey || '')}" placeholder="sk-..." />
                    </div>
                    <div class="stsc-field">
                        <label>副模型名称（Model）</label>
                        <input type="text" id="stsc-ma-model" value="${escapeHtml(data.model || '')}" placeholder="手动输入或点击下方拉取模型" />
                        <div style="display:flex;gap:6px;margin-top:4px;flex-wrap:wrap;">
                            <button type="button" class="stsc-mini-btn is-primary" data-action="modal-fetch-models">拉取模型</button>
                            ${models.length ? `<button type="button" class="stsc-mini-btn" data-action="modal-toggle-picker">${data.showPicker ? '收起模型列表' : `展开模型列表 (${models.length})`}</button>` : ''}
                        </div>
                    </div>
                    ${
                        data.showPicker && models.length
                            ? `<div style="border:1px solid rgba(110,168,254,0.4);border-radius:8px;padding:7px;background:#0e121b;">
                                   <input type="text" id="stsc-ma-filter" value="${escapeHtml(data.modelFilter || '')}" placeholder="输入关键词筛选（如 flash / deepseek）..." style="width:100%;padding:6px 8px;border-radius:6px;border:1px solid rgba(255,255,255,0.16);background:#171c28;color:#eef1f7;font-size:12.5px;margin-bottom:6px;" />
                                   <div id="stsc-ma-list" style="max-height:170px;overflow-y:auto;-webkit-overflow-scrolling:touch;touch-action:pan-y;">
                                       ${
                                           filtered.length
                                               ? filtered
                                                     .map(
                                                         (m) =>
                                                             `<button type="button" class="stsc-mini-btn ${m === data.model ? 'is-primary' : ''}" data-action="modal-pick-model" data-model="${escapeHtml(m)}" style="width:100%;text-align:left;word-break:break-all;margin:2px 0;">${m === data.model ? '✓ ' : ''}${escapeHtml(m)}</button>`,
                                                     )
                                                     .join('')
                                               : '<div class="stsc-empty" style="padding:12px;">没有匹配的模型</div>'
                                       }
                                   </div>
                               </div>`
                            : ''
                    }
                `
                        : `
                    <div class="stsc-field">
                        <label>选择酒馆 Connection Profile</label>
                        <select id="stsc-ma-profile">
                            <option value="">— 请选择连接配置 —</option>
                            ${(data.profiles || [])
                                .map(
                                    (p) =>
                                        `<option value="${escapeHtml(p.id)}" ${p.id === data.profileId ? 'selected' : ''}>${escapeHtml(p.model ? `${p.name} (${p.model})` : p.name)}</option>`,
                                )
                                .join('')}
                        </select>
                    </div>
                `
                }
                ${
                    data.statusMsg
                        ? `<div class="stsc-banner ${data.statusOk ? 'is-warn' : 'is-error'}" style="margin:0;"><span>${escapeHtml(data.statusMsg)}</span></div>`
                        : ''
                }
                <div class="stsc-modal-actions" style="justify-content:space-between;flex-wrap:wrap;">
                    <div style="display:flex;gap:6px;">
                        <button type="button" class="stsc-mini-btn" data-action="modal-test-api">测试连接</button>
                        <button type="button" class="stsc-mini-btn" data-action="open-full-settings">全部设置</button>
                    </div>
                    <div style="display:flex;gap:6px;">
                        <button type="button" class="stsc-mini-btn" data-action="close-modal">取消</button>
                        <button type="button" class="stsc-primary-btn" data-action="submit-modal">保存</button>
                    </div>
                </div>
            `;
        } else if (type === 'edit_time') {
            inner = `
                <div class="stsc-modal-title">
                    <span>修改当前剧情时间锚点</span>
                    <button type="button" class="stsc-icon-btn" data-action="close-modal">✕</button>
                </div>
                <div class="stsc-field">
                    <label>当前剧情日期 / 时间</label>
                    <input type="text" id="stsc-mt-time" value="${escapeHtml(data.storyTime || '')}" placeholder="例如：第3天 周五 20:30" />
                </div>
                <div class="stsc-modal-actions">
                    <button type="button" class="stsc-mini-btn" data-action="close-modal">取消</button>
                    <button type="button" class="stsc-primary-btn" data-action="submit-modal">保存</button>
                </div>
            `;
        }

        slot.innerHTML = `<div class="stsc-modal-overlay"><div class="stsc-modal">${inner}</div></div>`;
    }

    handleModalSubmit() {
        if (!this.modalState) return;
        const { type, data } = this.modalState;
        const val = (id) => (this.root.querySelector(`#${id}`)?.value || '').trim();

        if (type === 'add_schedule' || type === 'edit_schedule') {
            const title = val('stsc-m-title');
            if (!title) {
                this.showToast('请填写日程标题');
                return;
            }
            const participants = val('stsc-m-participants')
                .split(/[,，、;；]/)
                .map((s) => s.trim())
                .filter(Boolean);
            const payload = {
                id: type === 'edit_schedule' ? data.id : generateId('sch'),
                title,
                type: val('stsc-m-type') || 'appointment',
                status: val('stsc-m-status') || SCHEDULE_STATUS.CONFIRMED,
                time_text: val('stsc-m-timetext'),
                resolved_time: val('stsc-m-resolved'),
                location: val('stsc-m-location'),
                participants,
                notes: val('stsc-m-notes'),
                evidence: data.evidence || '',
            };
            this.modalState = null;
            this.renderModal();
            this.cb.onSaveSchedule?.(payload, type === 'edit_schedule');
        } else if (type === 'edit_char' || type === 'add_char') {
            const name = val('stsc-mc-name');
            if (!name) {
                this.showToast('请填写人物名称');
                return;
            }
            const aliases = val('stsc-mc-aliases')
                .split(/[,，、;；]/)
                .map((s) => s.trim())
                .filter((a) => a && normalizeName(a) !== normalizeName(name));
            const payload = {
                id: type === 'edit_char' ? data.id : generateId('dyn'),
                name,
                aliases,
                baseSummary: this.root.querySelector('#stsc-mc-summary')
                    ? val('stsc-mc-summary')
                    : data.baseSummary || '',
                dynamic: {
                    identity: val('stsc-mc-identity'),
                    age: val('stsc-mc-age'),
                    appearance: val('stsc-mc-appearance'),
                    relationship: val('stsc-mc-relationship'),
                    status: val('stsc-mc-status'),
                    location: val('stsc-mc-location'),
                    notes: data.dynamic?.notes || '',
                },
                newMilestone: val('stsc-mc-milestone'),
            };
            this.modalState = null;
            this.renderModal();
            this.cb.onSaveCharacter?.(payload, type === 'edit_char');
        } else if (type === 'merge_char') {
            const intoId = val('stsc-mm-target');
            if (!intoId) return;
            this.modalState = null;
            this.renderModal();
            this.cb.onMergeCharacter?.(data.fromId, intoId);
        } else if (type === 'api_config') {
            this.syncApiModalDraftFromDom();
            const d = this.modalState.data;
            this.modalState = null;
            this.renderModal();
            this.cb.onSaveApiConfig?.({
                apiMode: d.apiMode,
                baseUrl: d.baseUrl,
                apiKey: d.apiKey,
                model: d.model,
                profileId: d.profileId,
            });
        } else if (type === 'edit_time') {
            const storyTime = val('stsc-mt-time');
            this.modalState = null;
            this.renderModal();
            this.cb.onSaveStoryTime?.(storyTime);
        }
    }
}
