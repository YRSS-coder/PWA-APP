// 开屏兜底：无论后续初始化是否出错，4 秒后强制隐藏开屏层，防卡死
    let splashRafId = null;
    let splashTimerId = null;
    let splashDismissTimerId = null;
    let splashFallbackTimerId = setTimeout(() => {
      splashFallbackTimerId = null;
      stopSplashLoop();
      const ov = document.getElementById('app-splash');
      if (ov && !ov.classList.contains('hidden')) { ov.classList.add('hidden'); ov.classList.remove('splash-exit'); ov.style.display = 'none'; }
    }, 4000);
// =========================================================================
    // 1. 常量与 Asia/Shanghai 时区工具
    // =========================================================================
    const STORAGE_KEY = 'standalone_ledger_v1_data';
    const THEME_KEY = 'standalone_ledger_v1_theme';
    const PRIVACY_KEY = 'standalone_ledger_v1_privacy';
    const LAST_EXPORT_KEY = 'standalone_ledger_v1_last_export_at';
    const CORRUPT_KEY = 'standalone_ledger_v1_corrupt_bak';
    const CLIP_CONSUMED_KEY = 'standalone_ledger_v1_clip_consumed';
    const CLIP_CONSUMED_MAX = 200;
    let activeClipDraftId = null;
    const SCHEMA_VERSION = 1;
    const XLSX_SRI = 'sha384-EnyY0/GSHQGSxSgMwaIPzSESbqoOLSexfnSMN2AP+39Ckmn92stwABZynq1JyzdT';
    let lastPersistedRaw = null;
    let storageLocked = false;
    let storageLockReason = '';
    const PRIVACY_MUTED_CLS = 'text-slate-500 dark:text-slate-400';

    function guardStorageWrite() {
      if (!storageLocked) return true;
      showToast(storageLockReason === 'schema-too-new'
        ? '本地数据版本较新，当前为只读保护模式（请更新应用或恢复兼容备份）'
        : '本地数据损坏已开启只读保护，请导出隔离备份或用 JSON 备份恢复', 'error');
      return false;
    }

    // ---- 安全与金额工具层（Carbon 深审补强）----
    function safeStr(v, max = 200) {
      if (v === null || v === undefined) return '';
      const t = typeof v === 'string' ? v : String(v);
      return t.slice(0, max);
    }
    function safeAmount(v) {
      if (typeof v === 'string' && v.trim() === '') return null;
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0 || n > 1e11) return null;
      return Math.round(n * 100) / 100;
    }
    function safeSignedAmount(v) {
      if (typeof v === 'string' && v.trim() === '') return null;
      const n = Number(v);
      if (!Number.isFinite(n) || Math.abs(n) > 1e11) return null;
      const r = Math.round(n * 100) / 100;
      return r === 0 ? 0 : r;
    }
    function centsOf(v) { const a = safeAmount(v); return a === null ? 0 : Math.round(a * 100); }
    function signedCentsOf(v) { const a = safeSignedAmount(v); return a === null ? 0 : Math.round(a * 100); }
    function fromCents(c) { const v = Math.round(c) / 100; return v === 0 ? 0 : v; }
    function isValidCalendarDate(y, m, d) {
      if (y < 1970 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return false;
      const dt = new Date(Date.UTC(y, m - 1, d));
      return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
    }
    function validDateISO(v) {
      if (typeof v !== 'string' || !v) return null;
      const d = new Date(v);
      if (Number.isNaN(d.getTime())) return null;
      const y = d.getUTCFullYear();
      if (y < 1969 || y > 2101) return null;
      // 拦截 2026-02-31 这类被引擎溢出/NaN 的日期：字符串里的年月日必须真实存在
      const m = v.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
      if (m && !isValidCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]))) return null;
      return v;
    }
    function cleanId(v) {
      const t = safeStr(v, 80).replace(/[^A-Za-z0-9_\-]/g, '');
      return t || uid();
    }
    function cleanExpense(e) {
      if (!e || typeof e !== 'object' || Array.isArray(e)) return null;
      const type = ['expense', 'income', 'transfer'].includes(e.type) ? e.type : null;
      if (!type) return null;
      const amount = safeAmount(e.amount);
      const occurred_at = validDateISO(safeStr(e.occurred_at, 40));
      if (amount === null || !occurred_at) return null;
      return {
        id: cleanId(e.id),
        occurred_at,
        type,
        category: safeStr(e.category, 40).trim() || (type === 'income' ? '收入' : type === 'transfer' ? '转账' : '其他'),
        amount,
        account: safeStr(e.account, 60).trim() || '微信',
        transfer_to: type === 'transfer' ? safeStr(e.transfer_to, 60).trim() : '',
        trip: safeStr(e.trip, 60).trim(),
        reimbursed: e.reimbursed === true,
        note: safeStr(e.note, 500),
        raw_text: safeStr(e.raw_text, 120)
      };
    }
    function sanitizeState(parsed) {
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid');
      if (Number(parsed.schemaVersion) > SCHEMA_VERSION) throw new Error('schema-too-new');
      if (!Array.isArray(parsed.expenses)) throw new Error('invalid');
      const cleanList = (arr, fn) => (Array.isArray(arr) ? arr.map(fn).filter(Boolean) : []);
      const out = {
        expenses: cleanList(parsed.expenses, cleanExpense),
        budgets: cleanList(parsed.budgets, b => {
          if (!b || typeof b !== 'object') return null;
          const limit = safeAmount(b.monthly_limit);
          const category = safeStr(b.category, 40).trim();
          return category && limit !== null ? { category, monthly_limit: limit } : null;
        }),
        recurring: cleanList(parsed.recurring, r => {
          if (!r || typeof r !== 'object') return null;
          const amount = safeAmount(r.amount);
          const day = Math.trunc(Number(r.day_of_month));
          if (amount === null || amount <= 0 || !(day >= 1 && day <= 31)) return null;
          const type = r.type === 'income' ? 'income' : 'expense';
          const lem = safeStr(r.last_executed_month, 7);
          return {
            id: cleanId(r.id),
            name: safeStr(r.name, 60).trim() || '周期账单',
            type,
            category: type === 'income' ? '收入' : (safeStr(r.category, 40).trim() || '其他'),
            amount,
            account: safeStr(r.account, 60).trim() || '微信',
            day_of_month: day,
            note: safeStr(r.note, 300),
            enabled: r.enabled !== false,
            last_executed_month: /^\d{4}-\d{2}$/.test(lem) ? lem : ''
          };
        }),
        balances: cleanList(parsed.balances, b => {
          if (!b || typeof b !== 'object') return null;
          const initial = safeSignedAmount(b.initial_balance);
          const asOf = validDateISO(safeStr(b.as_of, 40));
          const account = safeStr(b.account, 60).trim();
          return account && initial !== null && asOf ? { account, initial_balance: initial, as_of: asOf } : null;
        }),
        backups: cleanList(parsed.backups, b => {
          if (!b || typeof b !== 'object') return null;
          const created = validDateISO(safeStr(b.created_at, 40));
          if (!created) return null;
          return {
            created_at: created,
            count: Math.max(0, Math.trunc(Number(b.count) || 0)),
            note: safeStr(b.note, 80)
          };
        }).slice(0, 30)
      };
      const dropped = parsed.expenses.length - out.expenses.length;
      const seenExpenseIds = new Set();
      out.expenses.forEach(e => {
        if (seenExpenseIds.has(e.id)) {
          let nextId = uid();
          while (seenExpenseIds.has(nextId)) nextId = uid();
          e.id = nextId;
        }
        seenExpenseIds.add(e.id);
      });
      // P2-2 去重：budgets/balances 按键保留最后一条（后写入配置覆盖前者）；recurring 按 id 保留第一条（保持首条规则身份）
      const budgetMap = new Map();
      out.budgets.forEach(b => budgetMap.set(b.category, b));
      out.budgets = Array.from(budgetMap.values());
      const balanceMap = new Map();
      out.balances.forEach(b => balanceMap.set(b.account, b));
      out.balances = Array.from(balanceMap.values());
      const seenRecIds = new Set();
      out.recurring = out.recurring.filter(r => {
        if (seenRecIds.has(r.id)) return false;
        seenRecIds.add(r.id);
        return true;
      });
      return { state: out, dropped };
    }
    function tryWriteState(next) {
      try {
        const raw = JSON.stringify(next);
        localStorage.setItem(STORAGE_KEY, raw);
        lastPersistedRaw = raw;
        return true;
      } catch (e) { return false; }
    }
    let stateVersion = 0;
    let lastSyncedVersion = -1;

    function commitState(next, opts = {}) {
      if (storageLocked && !opts.allowUnlock) {
        if (!opts.silentError) guardStorageWrite();
        return false;
      }
      if (!tryWriteState(next)) {
        if (!opts.silentError) {
          showToast('保存失败：本地存储可能已满，未改动现有数据', 'error');
          let snapshot = '';
          try { snapshot = JSON.stringify({ schemaVersion: SCHEMA_VERSION, exportedAt: new Date().toISOString(), ...next }, null, 2); } catch (e) {}
          if (snapshot) {
            openConfirm('本地存储写入失败（可能空间已满）。点「确定」立即导出待保存数据的 JSON 备份。', () => {
              forceDownloadTextFile('ledger_emergency_backup.json', snapshot, 'application/json;charset=utf-8');
            });
          }
        }
        return false;
      }
      if (opts.allowUnlock) {
        storageLocked = false;
        storageLockReason = '';
      }
      state = next;
      stateVersion++;
      return true;
    }
    function storageUsage() {
      let bytes = 0;
      try {
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          const v = localStorage.getItem(k) || '';
          bytes += (k.length + v.length) * 2;
        }
      } catch (e) {}
      return { bytes, pct: Math.min(100, bytes / (5 * 1024 * 1024) * 100) };
    }
    function recordExport(note, count) {
      try { localStorage.setItem(LAST_EXPORT_KEY, new Date().toISOString()); } catch (e) {}
      if (storageLocked) return;
      const nextBackups = [{ created_at: new Date().toISOString(), count: Math.max(0, Math.trunc(count || 0)), note }, ...state.backups].slice(0, 30);
      const next = { ...state, backups: nextBackups };
      if (!commitState(next, { silentError: true })) {
        showToast('备份已导出，但历史记录写入失败（本地存储可能已满）', 'info');
      }
    }
    function exportJsonPayload() {
      return JSON.stringify({ schemaVersion: SCHEMA_VERSION, exportedAt: new Date().toISOString(), ...state }, null, 2);
    }

    const EXPENSE_CATEGORIES = ['餐饮', '交通', '住宿', '日用', '居住', '医疗', '娱乐', '学习', '出差', '其他'];
    const DEFAULT_ACCOUNTS = ['微信', '支付宝', '银行卡', '现金'];
    // 淡雅蓝青图表色板
    const CHART_COLORS = ['#3B82F6', '#0EA5E9', '#06B6D4', '#14B8A6', '#60A5FA', '#F59E0B', '#F43F5E', '#38BDF8', '#2DD4BF', '#94A3B8'];

    const CATEGORY_META = Object.freeze(Object.assign(Object.create(null), {
      '餐饮': { bg: 'bg-orange-500/12 text-orange-600 dark:text-orange-400', svg: '<path d="M7 4v7a2.5 2.5 0 0 0 5 0V4M9.5 4v16M16.5 4v16M16.5 4c2 0 3 2 3 5s-1 4-3 4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>' },
      '交通': { bg: 'bg-sky-500/12 text-sky-600 dark:text-sky-400', svg: '<rect x="5" y="4.5" width="14" height="12" rx="3.5" fill="currentColor" fill-opacity="0.14" stroke="currentColor" stroke-width="1.8"/><path d="M5.5 11.5h13M8 19.5l1.5-3M16 19.5l-1.5-3" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><circle cx="8.5" cy="14" r="0.9" fill="currentColor"/><circle cx="15.5" cy="14" r="0.9" fill="currentColor"/>' },
      '住宿': { bg: 'bg-cyan-500/12 text-cyan-600 dark:text-cyan-400', svg: '<path d="M3.5 18v-7.5A1.5 1.5 0 0 1 5 9h14a1.5 1.5 0 0 1 1.5 1.5V18M3.5 15h17M6.5 9V7.5A1.5 1.5 0 0 1 8 6h3a1.5 1.5 0 0 1 1.5 1.5V9" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>' },
      '日用': { bg: 'bg-teal-500/12 text-teal-600 dark:text-teal-400', svg: '<path d="M6 8h12l-1 11.5a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 7 19.5L6 8Z" fill="currentColor" fill-opacity="0.14" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M9 8V6.5a3 3 0 0 1 6 0V8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>' },
      '居住': { bg: 'bg-blue-500/12 text-blue-600 dark:text-blue-400', svg: '<path d="M4 10.5L12 4l8 6.5V19a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 19v-8.5Z" fill="currentColor" fill-opacity="0.14" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M9.5 20.5v-5.5h5v5.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>' },
      '医疗': { bg: 'bg-rose-500/12 text-rose-600 dark:text-rose-400', svg: '<rect x="4" y="4" width="16" height="16" rx="4.5" fill="currentColor" fill-opacity="0.14" stroke="currentColor" stroke-width="1.8"/><path d="M12 8.2v7.6M8.2 12h7.6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>' },
      '娱乐': { bg: 'bg-amber-500/14 text-amber-600 dark:text-amber-400', svg: '<path d="M12 3.8l2.2 4.5 5 .7-3.6 3.5.9 5-4.5-2.4-4.5 2.4.9-5L4.8 9l5-.7L12 3.8Z" fill="currentColor" fill-opacity="0.16" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>' },
      '学习': { bg: 'bg-sky-600/12 text-sky-700 dark:text-sky-300', svg: '<path d="M4.5 6.5A2.5 2.5 0 0 1 7 4h11.5v15.5H7a2.5 2.5 0 0 0-2.5 2V6.5Z" fill="currentColor" fill-opacity="0.14" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M8.5 8.5h6M8.5 12h4.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>' },
      '出差': { bg: 'bg-blue-500/12 text-blue-600 dark:text-sky-400', svg: '<rect x="5" y="7" width="14" height="12" rx="3.5" fill="currentColor" fill-opacity="0.14" stroke="currentColor" stroke-width="1.8"/><path d="M9.5 7V5.5A1.5 1.5 0 0 1 11 4h2a1.5 1.5 0 0 1 1.5 1.5V7M9.5 11v4M14.5 11v4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>' },
      '收入': { bg: 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400', svg: '<circle cx="12" cy="12" r="8.5" fill="currentColor" fill-opacity="0.14" stroke="currentColor" stroke-width="1.8"/><path d="M12 8v8M9.5 10.5L12 8l2.5 2.5" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>' },
      '转账': { bg: 'bg-slate-500/12 text-slate-600 dark:text-slate-300', svg: '<path d="M7 16l-3-3 3-3M4 13h11M17 8l3 3-3 3M20 11H9" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"/>' },
      '其他': { bg: 'bg-slate-500/12 text-slate-600 dark:text-slate-300', svg: '<circle cx="7" cy="12" r="1.5" fill="currentColor"/><circle cx="12" cy="12" r="1.5" fill="currentColor"/><circle cx="17" cy="12" r="1.5" fill="currentColor"/>' }
    }));

    function getCategoryMeta(cat) {
      return Object.hasOwn(CATEGORY_META, cat) ? CATEGORY_META[cat] : CATEGORY_META['其他'];
    }

    const shanghaiFormatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    });

    const shanghaiPartsCache = new Map();
    const PENDING_ACC = '待核对账户';

    function toShanghaiParts(input) {
      const d = input instanceof Date ? input : new Date(input);
      const ms = d.getTime();
      if (Number.isNaN(ms)) return null;
      const hit = shanghaiPartsCache.get(ms);
      if (hit) return hit;
      const parts = {};
      shanghaiFormatter.formatToParts(d).forEach(p => { if (p.type !== 'literal') parts[p.type] = p.value; });
      const hour = parts.hour === '24' ? '00' : parts.hour;
      const res = {
        year: parts.year,
        month: parts.month,
        day: parts.day,
        hour,
        minute: parts.minute,
        second: parts.second,
        ym: `${parts.year}-${parts.month}`,
        ymd: `${parts.year}-${parts.month}-${parts.day}`,
        display: `${parts.year}-${parts.month}-${parts.day} ${hour}:${parts.minute}`,
        inputLocal: `${parts.year}-${parts.month}-${parts.day}T${hour}:${parts.minute}`
      };
      if (shanghaiPartsCache.size >= 5000) shanghaiPartsCache.clear();
      shanghaiPartsCache.set(ms, res);
      return res;
    }

    function shanghaiLocalToISO(localStr) {
      if (!localStr) return new Date().toISOString();
      const base = localStr.length === 16 ? `${localStr}:00` : localStr;
      return `${base}+08:00`;
    }

    function sortByTimeDesc(arr) {
      return arr
        .map((item, idx) => {
          const t = Date.parse(item.occurred_at);
          return { item, idx, ts: Number.isNaN(t) ? -Infinity : t };
        })
        .sort((a, b) => (b.ts - a.ts) || (a.idx - b.idx))
        .map(x => x.item);
    }

    function nowShanghaiParts() {
      return toShanghaiParts(new Date());
    }

    function formatMoney(num) {
      if (ui.privacyMode) return '¥****';
      let n = Number(num);
      if (!Number.isFinite(n)) n = 0;
      n = Math.round(n * 100) / 100;
      if (n === 0) n = 0;
      return `¥${n.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    }

    function formatSignedMoney(num, prefix = null) {
      if (ui.privacyMode) return '¥****';
      const n = Number(num);
      const p = prefix !== null ? prefix : (n >= 0 ? '+' : '-');
      return `${p}${formatMoney(Math.abs(n))}`;
    }

    function uid() {
      return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    }

    // =========================================================================
    // 2. 应用状态与本地存储（localStorage）
    // =========================================================================
    let state = {
      expenses: [],
      budgets: [],
      recurring: [],
      balances: [],
      backups: []
    };

    const ui = {
      activeTab: 'overview',
      ovRange: 'month',
      ovMonth: nowShanghaiParts().ym,
      ovYear: nowShanghaiParts().year,
      ovCategory: '',
      ovAccount: '',
      dfType: '',
      dfCategory: '',
      dfAccount: '',
      dfReimbursed: '',
      dfKeyword: '',
      showAllRecords: false,
      calMonth: nowShanghaiParts().ym,
      calSelectedDay: nowShanghaiParts().ymd,
      tripFilterName: '',
      tripFilterStatus: '',
      balLedgerAccount: '',
      calAsOfDirty: false,
      drawer: null,
      modalType: 'expense',
      privacyMode: false,
      confirmCallback: null
    };

    let categoryChart = null;
    let donutRetryTimer = null;
    let donutLastSignature = '';
    let modalAmountTouched = false;
    let modalEditOrigAmount = null;
    let drawerIgnoringNextPop = 0;

    function loadState() {
      let raw = null;
      storageLocked = false;
      storageLockReason = '';
      try {
        raw = localStorage.getItem(STORAGE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          state = sanitizeState(parsed).state;
          lastPersistedRaw = raw;
          stateVersion++;
        }
      } catch (e) {
        if (e && e.message === 'schema-too-new') {
          storageLocked = true;
          storageLockReason = 'schema-too-new';
          state = { expenses: [], budgets: [], recurring: [], balances: [], backups: [] };
          stateVersion++;
          setTimeout(() => showToast('本地数据版本较新，已开启只读保护，请刷新/升级应用后再打开', 'error'), 600);
          return;
        }
        if (raw) { try { localStorage.setItem(CORRUPT_KEY, raw); } catch (e2) {} }
        storageLocked = true;
        storageLockReason = 'corrupt';
        state = { expenses: [], budgets: [], recurring: [], balances: [], backups: [] };
        stateVersion++;
        setTimeout(() => showToast('本地数据损坏，已隔离备份原始数据并开启只读保护，请用 JSON 备份恢复', 'error'), 600);
      }
    }

    // =========================================================================
    // 3. Toast & 确认弹窗 & 主题
    // =========================================================================
    function showToast(msg, type = 'success') {
      const container = document.getElementById('toast-container');
      const div = document.createElement('div');
      const color = type === 'error'
        ? 'bg-rose-600 text-white'
        : type === 'info'
          ? 'bg-slate-800 text-white dark:bg-slate-700'
          : 'bg-slate-900/90 text-white dark:bg-sky-500/90 backdrop-blur-md';
      div.className = `toast-enter pointer-events-none px-4 py-2.5 rounded-full shadow-lg text-xs font-medium flex items-center gap-2 ${color}`;
      div.textContent = (type === 'error' ? '⚠️ ' : type === 'info' ? 'ℹ️ ' : '✓ ') + msg;
      while (container.children.length >= 3) container.firstChild.remove();
      container.appendChild(div);
      setTimeout(() => {
        div.style.opacity = '0';
        div.style.transition = 'opacity 0.25s';
        setTimeout(() => div.remove(), 250);
      }, 2800);
    }

    let confirmTriggerEl = null;
    let modalTriggerEl = null;

    function openConfirm(message, onOk) {
      confirmTriggerEl = document.activeElement;
      document.getElementById('confirm-message').textContent = message;
      ui.confirmCallback = onOk;
      document.getElementById('confirm-modal').classList.remove('hidden');
      const okBtn = document.getElementById('confirm-ok-btn');
      if (okBtn) okBtn.focus({ preventScroll: true });
    }

    function closeConfirm(restoreFocus = true) {
      document.getElementById('confirm-modal').classList.add('hidden');
      ui.confirmCallback = null;
      if (restoreFocus && confirmTriggerEl && document.contains(confirmTriggerEl) && typeof confirmTriggerEl.focus === 'function') {
        confirmTriggerEl.focus({ preventScroll: true });
      }
      confirmTriggerEl = null;
    }

    function initTheme() {
      let theme = 'light';
      try {
        theme = localStorage.getItem(THEME_KEY) || (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
      } catch (e) {}
      applyTheme(theme);
    }

    function applyTheme(theme) {
      const isDark = theme === 'dark';
      document.documentElement.classList.toggle('dark', isDark);
      document.documentElement.style.colorScheme = isDark ? 'dark' : 'light';
      document.getElementById('theme-toggle-btn').innerHTML = isDark
        ? '<svg class="w-4 h-4 text-amber-400" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="4.2" fill="currentColor" fill-opacity="0.25" stroke="currentColor" stroke-width="1.9"/><path d="M12 3V5M12 19V21M4.9 4.9L6.3 6.3M17.7 17.7L19.1 19.1M3 12H5M19 12H21M4.9 19.1L6.3 17.7M17.7 6.3L19.1 4.9" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>'
        : '<svg class="w-4 h-4 text-[#0284C7]" viewBox="0 0 24 24" fill="none"><path d="M19.5 14.2A7.5 7.5 0 0 1 9.8 4.5A7.5 7.5 0 1 0 19.5 14.2Z" fill="currentColor" fill-opacity="0.18" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/><path d="M16.5 5.2V7.2M15.5 6.2H17.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute('content', isDark ? '#070B12' : '#F2F7FB');
      try { localStorage.setItem(THEME_KEY, theme); } catch (e) {}
    }

    function initPrivacy() {
      try {
        ui.privacyMode = localStorage.getItem(PRIVACY_KEY) === '1';
      } catch (e) { ui.privacyMode = false; }
      updatePrivacyBtn();
    }

    function updatePrivacyBtn() {
      const btn = document.getElementById('privacy-toggle-btn');
      if (!btn) return;
      btn.innerHTML = ui.privacyMode
        ? '<svg class="w-4 h-4 text-[#0284C7] dark:text-sky-400" viewBox="0 0 24 24" fill="none"><path d="M3.5 3.5L20.5 20.5" stroke="currentColor" stroke-width="1.85" stroke-linecap="round"/><path d="M10.4 5.7A9.6 9.6 0 0 1 12 5.5C16 5.5 19.5 7.8 21.5 12A13 13 0 0 1 18.2 16M6.3 7.7A13.5 13.5 0 0 0 2.5 12C4.5 16.2 8 18.5 12 18.5A9.4 9.4 0 0 0 15.2 17.9" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"/></svg>'
        : '<svg class="w-4 h-4" viewBox="0 0 24 24" fill="none"><path d="M2.5 12C4.5 7.8 8 5.5 12 5.5C16 5.5 19.5 7.8 21.5 12C19.5 16.2 16 18.5 12 18.5C8 18.5 4.5 16.2 2.5 12Z" stroke="currentColor" stroke-width="1.85" stroke-linejoin="round"/><circle cx="12" cy="12" r="2.8" fill="currentColor" fill-opacity="0.18" stroke="currentColor" stroke-width="1.85"/></svg>';
      btn.title = ui.privacyMode ? '已开启隐私模式（点击显示金额）' : '切换隐私模式（隐藏/显示金额）';
      btn.setAttribute('aria-label', btn.title);
      btn.setAttribute('aria-pressed', ui.privacyMode ? 'true' : 'false');
    }

    // =========================================================================
    // 4. 核心计算逻辑
    // =========================================================================
    function getAllAccounts() {
      const set = new Set(DEFAULT_ACCOUNTS);
      state.expenses.forEach(e => {
        if (typeof e.account === 'string' && e.account) set.add(e.account);
        if (typeof e.transfer_to === 'string' && e.transfer_to) set.add(e.transfer_to);
      });
      state.balances.forEach(b => { if (typeof b.account === 'string' && b.account) set.add(b.account); });
      return Array.from(set);
    }

    function getAllTrips() {
      const set = new Set();
      state.expenses.forEach(e => { if (typeof e.trip === 'string' && e.trip.trim()) set.add(e.trip.trim()); });
      return Array.from(set).sort();
    }

    function getAllYears() {
      const set = new Set([nowShanghaiParts().year]);
      state.expenses.forEach(e => {
        const p = toShanghaiParts(e.occurred_at);
        if (p) set.add(p.year);
      });
      return Array.from(set).sort().reverse();
    }

    function computeAccountBalances() {
      const accounts = getAllAccounts();
      const balMap = new Map();
      state.balances.forEach(b => { if (typeof b.account === 'string') balMap.set(b.account, b); });
      return accounts.map(acc => {
        const anchor = balMap.get(acc) || null;
        const anchorTime = anchor ? new Date(anchor.as_of).getTime() : -Infinity;
        const initialCents = anchor ? signedCentsOf(anchor.initial_balance) : 0;
        let deltaCents = 0;
        state.expenses.forEach(e => {
          const t = new Date(e.occurred_at).getTime();
          if (Number.isNaN(t) || t < anchorTime) return;
          const c = centsOf(e.amount);
          if (e.type === 'income' && e.account === acc) deltaCents += c;
          else if (e.type === 'expense' && e.account === acc) deltaCents -= c;
          else if (e.type === 'transfer') {
            if (e.account === acc) deltaCents -= c;
            if (e.transfer_to === acc) deltaCents += c;
          }
        });
        return {
          account: acc,
          initial_balance: fromCents(initialCents),
          as_of: anchor ? anchor.as_of : null,
          delta: fromCents(deltaCents),
          current: fromCents(initialCents + deltaCents)
        };
      });
    }

    function monthAdd(ym, n) {
      const [y, m] = ym.split('-').map(Number);
      const idx = y * 12 + (m - 1) + n;
      return `${Math.floor(idx / 12)}-${String(idx % 12 + 1).padStart(2, '0')}`;
    }
    function executeRecurring(forceAll = false, silent = false) {
      if (storageLocked) {
        if (!silent) guardStorageWrite();
        return 0;
      }
      const now = nowShanghaiParts();
      const currentMonth = now.ym;
      const currentDay = Number(now.day);
      let count = 0;
      const nextExpenses = state.expenses.slice();
      const nextRecurring = state.recurring.map(rule => {
        if (!rule.enabled) return rule;
        const amount = safeAmount(rule.amount);
        if (amount === null || amount <= 0) return rule;
        let months = [];
        if (/^\d{4}-\d{2}$/.test(rule.last_executed_month || '')) {
          let cursor = monthAdd(rule.last_executed_month, 1);
          while (cursor <= currentMonth && months.length < 12) { months.push(cursor); cursor = monthAdd(cursor, 1); }
          if (months.length === 0 && forceAll) {
            const prefix = `[周期] ${rule.name}`;
            const exists = nextExpenses.some(e => typeof e.note === 'string' && (e.note === prefix || e.note.startsWith(`${prefix} - `)) && toShanghaiParts(e.occurred_at)?.ym === currentMonth);
            if (!exists) months = [currentMonth];
          }
        } else if (forceAll || currentDay >= Math.min(Number(rule.day_of_month) || 1, new Date(Number(now.year), Number(now.month), 0).getDate())) {
          months = [currentMonth];
        }
        let lastExecutedMonth = rule.last_executed_month;
        let changed = false;
        months.forEach(ym => {
          if (ym === currentMonth && !forceAll) {
            const [yy, mm] = ym.split('-').map(Number);
            const dim = new Date(yy, mm, 0).getDate();
            if (currentDay < Math.min(Number(rule.day_of_month) || 1, dim)) return;
          }
          const [yy, mm] = ym.split('-').map(Number);
          const dim = new Date(yy, mm, 0).getDate();
          const day = Math.min(Math.max(1, Number(rule.day_of_month) || 1), dim);
          nextExpenses.push({
            id: uid(),
            occurred_at: `${ym}-${String(day).padStart(2, '0')}T09:00:00+08:00`,
            type: rule.type,
            category: rule.type === 'income' ? '收入' : (rule.category || '其他'),
            amount,
            account: rule.account || '微信',
            transfer_to: '',
            trip: '',
            reimbursed: false,
            note: rule.note ? `[周期] ${rule.name} - ${rule.note}` : `[周期] ${rule.name}`,
            raw_text: ''
          });
          lastExecutedMonth = ym;
          changed = true;
          count++;
        });
        return changed ? { ...rule, last_executed_month: lastExecutedMonth } : rule;
      });
      if (count > 0) {
        const next = { ...state, expenses: nextExpenses, recurring: nextRecurring };
        if (!commitState(next)) { showToast('周期账单入账保存失败，已回滚', 'error'); return 0; }
        showToast(`周期账单已自动入账 ${count} 笔`);
      } else if (!silent) {
        showToast('暂无到期未执行的周期账单', 'info');
      }
      return count;
    }

    // =========================================================================
    // 5. 数据同步下拉选项
    // =========================================================================
    function syncDatalistsAndSelects() {
      if (stateVersion === lastSyncedVersion) {
        const ovCat = document.getElementById('ov-category-filter');
        if (ovCat) ovCat.value = ui.ovCategory;
        const ovAcc = document.getElementById('ov-account-filter');
        if (ovAcc) ovAcc.value = ui.ovAccount;
        const dfAcc = document.getElementById('df-account');
        if (dfAcc) dfAcc.value = ui.dfAccount;
        const dfCat = document.getElementById('df-category');
        if (dfCat) dfCat.value = ui.dfCategory;
        const tripName = document.getElementById('trip-filter-name');
        if (tripName) tripName.value = ui.tripFilterName;
        const balAcc = document.getElementById('bal-ledger-account');
        if (balAcc) balAcc.value = ui.balLedgerAccount;
        const ovYear = document.getElementById('ov-year-picker');
        if (ovYear && Array.from(ovYear.options).some(o => o.value === ui.ovYear)) ovYear.value = ui.ovYear;
        return;
      }
      lastSyncedVersion = stateVersion;
      const accounts = getAllAccounts();
      const trips = getAllTrips();
      const years = getAllYears();

      document.getElementById('account-datalist').innerHTML = accounts.map(a => `<option value="${escapeHtml(a)}"></option>`).join('');
      document.getElementById('trip-datalist').innerHTML = trips.map(t => `<option value="${escapeHtml(t)}"></option>`).join('');

      if (!years.includes(ui.ovYear)) ui.ovYear = years[0];
      if (!trips.includes(ui.tripFilterName)) ui.tripFilterName = '';
      if (!accounts.includes(ui.ovAccount)) ui.ovAccount = '';
      if (!accounts.includes(ui.dfAccount)) ui.dfAccount = '';
      if (!accounts.includes(ui.balLedgerAccount)) ui.balLedgerAccount = '';
      const catSet = new Set([...EXPENSE_CATEGORIES, '收入', '转账']);
      state.expenses.forEach(e => { if (typeof e.category === 'string' && e.category.trim()) catSet.add(e.category.trim()); });
      const allCats = Array.from(catSet);
      if (ui.ovCategory && !allCats.includes(ui.ovCategory)) ui.ovCategory = '';
      const fillYearSelect = (id, current) => {
        const el = document.getElementById(id);
        el.innerHTML = years.map(y => `<option value="${y}">${y} 年</option>`).join('');
        el.value = years.includes(current) ? current : years[0];
      };
      fillYearSelect('ov-year-picker', ui.ovYear);
      fillYearSelect('export-year', nowShanghaiParts().year);

      const ovCat = document.getElementById('ov-category-filter');
      if (ovCat) {
        ovCat.innerHTML = `<option value="">全部分类</option>` + allCats.map(c => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
        ovCat.value = ui.ovCategory;
      }

      const fillTripSelect = (id, current, allLabel) => {
        const el = document.getElementById(id);
        el.innerHTML = `<option value="">${allLabel}</option>` + trips.map(t => `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`).join('');
        el.value = trips.includes(current) ? current : '';
      };
      fillTripSelect('trip-filter-name', ui.tripFilterName, '全部出差');
      fillTripSelect('export-trip', '', '选择出差标签');

      const fillAccSelect = (id, current) => {
        const el = document.getElementById(id);
        el.innerHTML = `<option value="">全部账户</option>` + accounts.map(a => `<option value="${escapeHtml(a)}">${escapeHtml(a)}</option>`).join('');
        el.value = accounts.includes(current) ? current : '';
      };
      fillAccSelect('ov-account-filter', ui.ovAccount);
      fillAccSelect('df-account', ui.dfAccount);
      fillAccSelect('bal-ledger-account', ui.balLedgerAccount);

      const dfCat = document.getElementById('df-category');
      dfCat.innerHTML = `<option value="">全部分类</option>` + allCats.map(c => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
      dfCat.value = ui.dfCategory;

      const bCat = document.getElementById('budget-category');
      if (!bCat.options.length) {
        bCat.innerHTML = `<option value="__TOTAL__">📌 月度总预算</option>` + EXPENSE_CATEGORIES.map(c => `<option value="${c}">${c}</option>`).join('');
      }
      syncRecurringCategorySelect();
    }

    function syncRecurringCategorySelect() {
      const type = document.getElementById('rec-type').value;
      const sel = document.getElementById('rec-category');
      if (type === 'income') {
        sel.innerHTML = `<option value="收入">收入</option>`;
      } else {
        sel.innerHTML = EXPENSE_CATEGORIES.map(c => `<option value="${c}">${c}</option>`).join('');
      }
    }

    function escapeHtml(str) {
      return String(str ?? '').replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
    }

    // =========================================================================
    // 6. TAB 1 渲染：总览与图表
    // =========================================================================
    function getPreviousPeriod(range, monthStr, yearStr) {
      if (range === 'month') {
        if (!/^\d{4}-\d{2}$/.test(monthStr || '')) return null;
        return monthAdd(monthStr, -1);
      }
      if (range === 'year') return String(Number(yearStr) - 1);
      return null;
    }

    function matchTopFilter(e, range, monthStr, yearStr) {
      const p = toShanghaiParts(e.occurred_at);
      if (!p) {
        if (range !== 'all') return false;
        if (ui.ovCategory && e.category !== ui.ovCategory) return false;
        if (ui.ovAccount && e.account !== ui.ovAccount && e.transfer_to !== ui.ovAccount) return false;
        return true;
      }
      if (range === 'month' && p.ym !== monthStr) return false;
      if (range === 'year' && p.year !== yearStr) return false;
      if (ui.ovCategory && e.category !== ui.ovCategory) return false;
      if (ui.ovAccount && e.account !== ui.ovAccount && e.transfer_to !== ui.ovAccount) return false;
      return true;
    }

    function renderOverview() {
      document.querySelectorAll('.ov-range-btn').forEach(btn => {
        const active = btn.dataset.range === ui.ovRange;
        btn.className = `ov-range-btn px-3 py-1.5 rounded-full text-xs whitespace-nowrap transition-all cursor-pointer ${
          active
            ? 'lg-btn font-semibold text-[#0284C7] dark:text-sky-300'
            : 'font-medium text-slate-500 hover:text-slate-800 dark:hover:text-slate-200'
        }`;
      });
      document.getElementById('ov-month-picker').classList.toggle('hidden', ui.ovRange !== 'month');
      document.getElementById('ov-year-picker').classList.toggle('hidden', ui.ovRange !== 'year');
      document.getElementById('ov-month-picker').value = ui.ovMonth;

      const now = nowShanghaiParts();
      const filtered = sortByTimeDesc(state.expenses
        .filter(e => matchTopFilter(e, ui.ovRange, ui.ovMonth, ui.ovYear)));

      const todayExpense = fromCents(state.expenses
        .filter(e => e.type === 'expense' && toShanghaiParts(e.occurred_at)?.ymd === now.ymd)
        .reduce((s, e) => s + centsOf(e.amount), 0));

      let expC = 0, incC = 0, trC = 0;
      filtered.forEach(e => {
        const c = centsOf(e.amount);
        if (e.type === 'expense') expC += c;
        else if (e.type === 'income') incC += c;
        else if (e.type === 'transfer') trC += c;
      });
      const periodExpense = fromCents(expC), periodIncome = fromCents(incC), periodTransfer = fromCents(trC);
      const net = fromCents(incC - expC);

      let momText = '—';
      let momClass = 'text-slate-400';
      const prevKey = getPreviousPeriod(ui.ovRange, ui.ovMonth, ui.ovYear);
      if (prevKey) {
        const prevExpense = fromCents(state.expenses
          .filter(e => e.type === 'expense' && matchTopFilter(e, ui.ovRange, prevKey, prevKey))
          .reduce((s, e) => s + centsOf(e.amount), 0));
        if (prevExpense > 0) {
          const pct = ((periodExpense - prevExpense) / prevExpense) * 100;
          momText = `${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%`;
          momClass = pct > 0 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400';
        }
      }

      const totalAssets = fromCents(computeAccountBalances().filter(b => b.account !== PENDING_ACC).reduce((s, b) => s + signedCentsOf(b.current), 0));

      const kpiTodayEl = document.getElementById('kpi-today');
      kpiTodayEl.textContent = formatMoney(todayExpense);
      kpiTodayEl.className = `text-base sm:text-lg font-bold tracking-[-0.02em] tabular-nums mt-0.5 truncate ${ui.privacyMode ? PRIVACY_MUTED_CLS : 'text-rose-600 dark:text-rose-400'}`;
      const kpiExpEl = document.getElementById('kpi-expense');
      kpiExpEl.textContent = formatMoney(periodExpense);
      kpiExpEl.className = `text-base sm:text-xl font-bold tracking-[-0.025em] tabular-nums mt-1.5 truncate ${ui.privacyMode ? PRIVACY_MUTED_CLS : 'text-rose-600 dark:text-rose-400'}`;
      const kpiIncEl = document.getElementById('kpi-income');
      kpiIncEl.textContent = formatMoney(periodIncome);
      kpiIncEl.className = `text-base sm:text-xl font-bold tracking-[-0.025em] tabular-nums mt-1.5 truncate ${ui.privacyMode ? PRIVACY_MUTED_CLS : 'text-emerald-600 dark:text-emerald-400'}`;
      const netEl = document.getElementById('kpi-net');
      netEl.textContent = ui.privacyMode ? '¥****' : `${net >= 0 ? '+' : '-'}${formatMoney(Math.abs(net))}`;
      netEl.className = `text-base sm:text-lg font-bold tracking-[-0.02em] tabular-nums mt-0.5 ${ui.privacyMode ? PRIVACY_MUTED_CLS : (net >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400')}`;
      document.getElementById('kpi-transfer').textContent = formatMoney(periodTransfer);
      document.getElementById('kpi-count').textContent = `${filtered.length} 笔`;
      const momEl = document.getElementById('kpi-mom');
      momEl.textContent = ui.privacyMode ? '***' : momText;
      momEl.className = `text-base sm:text-lg font-bold tracking-[-0.02em] tabular-nums mt-0.5 truncate ${ui.privacyMode ? PRIVACY_MUTED_CLS : momClass}`;
      document.getElementById('kpi-assets').textContent = formatMoney(totalAssets);

      renderOverviewBudgets(now);

      const catMap = new Map();
      filtered.filter(e => e.type === 'expense').forEach(e => {
        const c = typeof e.category === 'string' && e.category ? e.category : '其他';
        if (!catMap.has(c)) catMap.set(c, { category: c, cents: 0, count: 0 });
        const item = catMap.get(c);
        item.cents += centsOf(e.amount);
        item.count += 1;
      });
      const catList = Array.from(catMap.values()).map(x => ({ category: x.category, amount: fromCents(x.cents), count: x.count })).sort((a, b) => b.amount - a.amount);

      renderDonutChart(catList);
      renderCategoryRank(catList, periodExpense);
      renderTop5(filtered);
      renderAccountSummary(filtered);
      renderDetailTable(filtered);
    }

    function renderOverviewBudgets(now) {
      const heading = document.getElementById('ov-budget-list')?.closest('.apple-card')?.querySelector('h2');
      if (heading) heading.textContent = `本月预算执行（${now.ym}）`;
      const thisMonthExpenses = state.expenses.filter(e => e.type === 'expense' && toShanghaiParts(e.occurred_at)?.ym === now.ym);
      const totalUsedCents = thisMonthExpenses.reduce((s, e) => s + centsOf(e.amount), 0);
      const totalUsed = fromCents(totalUsedCents);

      const totalBudget = state.budgets.find(b => b.category === '__TOTAL__');
      const banner = document.getElementById('daily-allowance-banner');
      if (totalBudget && Number(totalBudget.monthly_limit) > 0) {
        const daysInMonth = new Date(Number(now.year), Number(now.month), 0).getDate();
        const remainDays = Math.max(1, daysInMonth - Number(now.day) + 1);
        const remainBudget = fromCents(centsOf(totalBudget.monthly_limit) - totalUsedCents);
        const daily = Math.max(0, remainBudget / remainDays);
        document.getElementById('daily-allowance-value').textContent = formatMoney(daily);
        document.getElementById('daily-allowance-meta').textContent = `本月剩余 ${remainDays} 天 · 预算剩余 ${formatMoney(remainBudget)}`;
        banner.classList.remove('hidden');
      } else {
        banner.classList.add('hidden');
      }

      const container = document.getElementById('ov-budget-list');
      if (state.budgets.length === 0) {
        container.innerHTML = `<p class="text-xs text-slate-400">暂未设置月度预算，可点击右上角「管理预算」配置。</p>`;
        return;
      }

      const sorted = [...state.budgets].sort((a, b) => (a.category === '__TOTAL__' ? -1 : b.category === '__TOTAL__' ? 1 : 0));
      container.innerHTML = sorted.map(b => {
        const usedCents = b.category === '__TOTAL__'
          ? totalUsedCents
          : thisMonthExpenses.filter(e => e.category === b.category).reduce((s, e) => s + centsOf(e.amount), 0);
        const limitCents = centsOf(b.monthly_limit);
        const used = fromCents(usedCents);
        const limit = fromCents(limitCents);
        const remain = fromCents(limitCents - usedCents);
        const pct = limitCents > 0 ? (usedCents / limitCents) * 100 : (usedCents > 0 ? 100 : 0);
        const over = usedCents > limitCents;
        const label = b.category === '__TOTAL__' ? '📌 月度总预算' : escapeHtml(b.category);
        const barColor = ui.privacyMode
          ? 'from-slate-400 to-slate-600'
          : (over ? 'from-rose-500 to-rose-600' : pct > 80 ? 'from-amber-400 to-amber-500' : 'from-[#3B82F6] via-[#0EA5E9] to-[#14B8A6]');
        const badgeCls = ui.privacyMode
          ? 'bg-slate-200/70 text-slate-500 dark:bg-white/[0.08] dark:text-slate-400'
          : (over ? 'bg-rose-500/10 text-rose-600' : 'bg-sky-500/12 text-sky-700 dark:text-sky-300');
        const statusText = ui.privacyMode ? '已隐藏' : (over ? `超支 ${formatMoney(Math.abs(remain))}` : `剩余 ${formatMoney(remain)}`);

        return `
          <div data-drawer-budget="${escapeHtml(b.category)}" role="button" tabindex="0" class="drawer-trigger rounded-2xl p-2 -mx-2 hover:bg-slate-100/60 dark:hover:bg-white/[0.05] space-y-1.5">
            <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span class="font-semibold inline-flex items-center gap-1">${label}<span class="drawer-chevron text-[11px] text-slate-400">›</span></span>
              <span class="tabular-nums ${!ui.privacyMode && over ? 'text-rose-600 dark:text-rose-400 font-semibold' : 'text-slate-500 dark:text-slate-400'}">
                ${formatMoney(used)} / ${formatMoney(limit)}
                <span class="ml-1 px-2 py-0.5 rounded-full text-[11px] font-semibold ${badgeCls}">${ui.privacyMode ? '***' : pct.toFixed(0) + '%'}</span>
                · ${statusText}
              </span>
            </div>
            <div class="h-2 rounded-full bg-slate-200/70 dark:bg-white/[0.07] overflow-hidden">
              <div class="h-full rounded-full bg-gradient-to-r ${barColor} transition-all duration-500" style="width:${ui.privacyMode ? 0 : Math.min(100, pct)}%"></div>
            </div>
          </div>`;
      }).join('');
    }

    function renderDonutChart(catList) {
      const emptyEl = document.getElementById('donut-empty');
      const canvas = document.getElementById('category-donut-chart');
      if (donutRetryTimer) { clearTimeout(donutRetryTimer); donutRetryTimer = null; }

      if (catList.length === 0) {
        if (categoryChart) { categoryChart.destroy(); categoryChart = null; }
        donutLastSignature = '';
        emptyEl.classList.remove('hidden');
        return;
      }
      if (typeof Chart === 'undefined') {
        if (categoryChart) { categoryChart.destroy(); categoryChart = null; }
        donutLastSignature = '';
        emptyEl.classList.remove('hidden');
        donutRetryTimer = setTimeout(() => {
          donutRetryTimer = null;
          if (typeof Chart !== 'undefined') renderDonutChart(catList);
        }, 300);
        return;
      }
      emptyEl.classList.add('hidden');

      const isDark = document.documentElement.classList.contains('dark');
      const sig = `${isDark ? 1 : 0}|${ui.privacyMode ? 1 : 0}|${catList.map(c => `${c.category}:${ui.privacyMode ? 1 : c.amount.toFixed(2)}`).join(',')}`;
      if (categoryChart && sig === donutLastSignature) return;
      if (categoryChart) { categoryChart.destroy(); categoryChart = null; }
      donutLastSignature = sig;

      categoryChart = new Chart(canvas, {
        type: 'doughnut',
        data: {
          labels: catList.map(c => c.category),
          datasets: [{
            data: ui.privacyMode ? catList.map(() => 1) : catList.map(c => Number(c.amount.toFixed(2))),
            backgroundColor: catList.map((_, i) => CHART_COLORS[i % CHART_COLORS.length]),
            borderWidth: 3,
            borderRadius: 6,
            borderColor: isDark ? '#161A24' : '#ffffff'
          }]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          cutout: '66%',
          plugins: {
            legend: {
              position: 'right',
              labels: { color: isDark ? '#cbd5e1' : '#475569', usePointStyle: true, pointStyle: 'circle', padding: 14, font: { size: 11, weight: '500' } }
            },
            tooltip: {
              padding: 10,
              cornerRadius: 12,
              callbacks: {
                label: (ctx) => ui.privacyMode ? ` ${ctx.label}: ¥****` : ` ${ctx.label}: ${formatMoney(ctx.raw)}`
              }
            }
          },
          onClick: (_, elements) => {
            if (elements.length > 0) {
              const cat = catList[elements[0].index].category;
              openDrawer('records', { type: 'expense', category: cat }, canvas);
            }
          }
        }
      });
    }

    function renderCategoryRank(catList, totalExpense) {
      const el = document.getElementById('ov-category-rank');
      if (catList.length === 0) {
        el.innerHTML = `<div class="py-10 text-center text-xs text-slate-400">本期暂无支出记录</div>`;
        return;
      }
      if (ui.privacyMode) {
        el.innerHTML = `<div class="py-10 text-center text-xs text-slate-400">隐私模式下已隐藏分类排行</div>`;
        return;
      }
      el.innerHTML = catList.map((c, idx) => {
        const pct = totalExpense > 0 ? (c.amount / totalExpense) * 100 : 0;
        const color = CHART_COLORS[idx % CHART_COLORS.length];
        return `
          <button type="button" data-rank-cat="${escapeHtml(c.category)}" class="w-full text-left p-2.5 rounded-2xl hover:bg-slate-100/80 dark:hover:bg-white/[0.05] transition cursor-pointer">
            <div class="flex items-center justify-between text-xs mb-1.5">
              <span class="font-semibold flex items-center gap-2">
                <span class="w-2.5 h-2.5 rounded-full shrink-0" style="background:${color}"></span>
                ${escapeHtml(c.category)}
                <span class="text-slate-400 font-normal">${c.count} 笔</span>
              </span>
              <span class="font-semibold tabular-nums">${formatMoney(c.amount)} <span class="text-slate-400 font-normal ml-1">${ui.privacyMode ? '***' : pct.toFixed(1) + '%'}</span></span>
            </div>
            <div class="h-1.5 rounded-full bg-slate-200/70 dark:bg-white/[0.07] overflow-hidden">
              <div class="h-full rounded-full transition-all duration-500" style="width:${ui.privacyMode ? 0 : pct}%;background:${color}"></div>
            </div>
          </button>`;
      }).join('');

      el.querySelectorAll('[data-rank-cat]').forEach(btn => {
        btn.addEventListener('click', () => openDrawer('records', { type: 'expense', category: btn.dataset.rankCat }, btn));
      });
    }

    function renderTop5(filtered) {
      const el = document.getElementById('ov-top5-list');
      if (ui.privacyMode) {
        el.innerHTML = `<p class="text-xs text-slate-400 py-8 text-center">隐私模式下已隐藏单笔消费排行</p>`;
        return;
      }
      const top5 = filtered
        .filter(e => e.type === 'expense')
        .sort((a, b) => centsOf(b.amount) - centsOf(a.amount))
        .slice(0, 5);
      if (top5.length === 0) {
        el.innerHTML = `<p class="text-xs text-slate-400 py-8 text-center">本期暂无支出记录</p>`;
        return;
      }
      el.innerHTML = top5.map((e, i) => `
        <button type="button" data-edit-id="${escapeHtml(e.id)}" class="w-full flex items-center justify-between p-3 rounded-2xl bg-slate-100/60 dark:bg-white/[0.04] hover:bg-slate-100 dark:hover:bg-white/[0.08] transition text-left cursor-pointer">
          <div class="flex items-center gap-3 min-w-0">
            <span class="w-6 h-6 rounded-full ${i === 0 ? 'bg-rose-500 text-white' : 'bg-rose-500/10 text-rose-500'} text-xs font-semibold flex items-center justify-center shrink-0">${i + 1}</span>
            <div class="min-w-0">
              <p class="text-xs sm:text-sm font-medium truncate">${escapeHtml(e.note || e.category)}</p>
              <p class="text-[11px] text-slate-400 mt-0.5">${toShanghaiParts(e.occurred_at)?.ymd || ''} · ${escapeHtml(e.category)} · ${escapeHtml(e.account)}</p>
            </div>
          </div>
          <span class="text-xs sm:text-sm font-semibold ${ui.privacyMode ? PRIVACY_MUTED_CLS : 'text-rose-600 dark:text-rose-400'} tabular-nums shrink-0 ml-2">${formatSignedMoney(e.amount, '-')}</span>
        </button>`).join('');

      el.querySelectorAll('[data-edit-id]').forEach(btn => {
        btn.addEventListener('click', () => openExpenseModal(btn.dataset.editId));
      });
    }

    function renderAccountSummary(filtered) {
      const el = document.getElementById('ov-account-summary');
      const map = new Map();
      const ensure = (acc) => {
        if (!map.has(acc)) map.set(acc, { account: acc, expC: 0, incC: 0, tinC: 0, toutC: 0, count: 0 });
        return map.get(acc);
      };
      filtered.forEach(e => {
        const acc = typeof e.account === 'string' && e.account ? e.account : '微信';
        const c = centsOf(e.amount);
        const item = ensure(acc);
        if (e.type === 'expense') item.expC += c;
        else if (e.type === 'income') item.incC += c;
        else if (e.type === 'transfer') {
          item.toutC += c;
          if (typeof e.transfer_to === 'string' && e.transfer_to) {
            const dest = ensure(e.transfer_to);
            dest.tinC += c;
            dest.count += 1;
          }
        }
        item.count += 1;
      });
      const list = Array.from(map.values()).sort((a, b) => b.count - a.count);
      if (list.length === 0) {
        el.innerHTML = `<p class="text-xs text-slate-400 py-8 text-center">本期暂无账户流水</p>`;
        return;
      }
      el.innerHTML = list.map(a => `
        <button type="button" data-drawer-account-period="${escapeHtml(a.account)}" class="drawer-trigger w-full flex items-center justify-between p-3 rounded-2xl bg-slate-100/60 dark:bg-white/[0.04] hover:bg-slate-100 dark:hover:bg-white/[0.08] text-left">
          <div>
            <p class="text-xs sm:text-sm font-semibold inline-flex items-center gap-1">${escapeHtml(a.account)}<span class="drawer-chevron text-xs text-slate-400">›</span></p>
            <p class="text-[11px] text-slate-400 mt-0.5">${a.count} 笔流水</p>
          </div>
          <div class="text-right text-xs tabular-nums space-y-0.5">
            <p class="font-semibold ${ui.privacyMode ? PRIVACY_MUTED_CLS : 'text-rose-600 dark:text-rose-400'}">支 ${formatSignedMoney(fromCents(a.expC), '-')}</p>
            <p class="font-semibold ${ui.privacyMode ? PRIVACY_MUTED_CLS : 'text-emerald-600 dark:text-emerald-400'}">收 ${formatSignedMoney(fromCents(a.incC), '+')}</p>
            ${a.tinC || a.toutC ? `<p class="text-slate-400">转入 ${formatSignedMoney(fromCents(a.tinC), '+')} · 转出 ${formatSignedMoney(fromCents(a.toutC), '-')}</p>` : ''}
          </div>
        </button>`).join('');
    }

    function highlightLanding(el) {
      if (!el) return;
      el.classList.remove('jump-highlight');
      void el.offsetWidth;
      el.classList.add('jump-highlight');
      setTimeout(() => el.classList.remove('jump-highlight'), 860);
    }

    function renderDetailFilterChips() {
      const box = document.getElementById('df-active-chips');
      if (!box) return;
      const typeMap = { expense: '仅支出', income: '仅收入', transfer: '仅转账' };
      const reimbMap = { pending: '仅待报销', done: '仅已报销' };
      const chips = [];
      if (ui.dfType) chips.push({ key: 'type', label: typeMap[ui.dfType] || ui.dfType });
      if (ui.dfCategory) chips.push({ key: 'category', label: ui.dfCategory });
      if (ui.dfAccount) chips.push({ key: 'account', label: ui.dfAccount });
      if (ui.dfReimbursed) chips.push({ key: 'reimbursed', label: reimbMap[ui.dfReimbursed] || ui.dfReimbursed });
      if (ui.dfKeyword.trim()) chips.push({ key: 'keyword', label: `搜索：${ui.dfKeyword.trim()}` });
      box.innerHTML = chips.map(c => `<button type="button" data-clear-chip="${c.key}" class="filter-chip" aria-label="清除筛选 ${escapeHtml(c.label)}">已按「${escapeHtml(c.label)}」筛选 ×</button>`).join('');
    }

    function renderDetailOnly() {
      const filtered = sortByTimeDesc(state.expenses
        .filter(e => matchTopFilter(e, ui.ovRange, ui.ovMonth, ui.ovYear)));
      renderDetailTable(filtered);
    }

    function jumpToDetailFilter(opts = {}) {
      const { resetAll = false, showAll = false } = opts;
      if (resetAll) {
        ui.dfType = ui.dfCategory = ui.dfAccount = ui.dfReimbursed = ui.dfKeyword = '';
        document.getElementById('df-keyword').value = '';
      } else {
        if ('type' in opts) ui.dfType = opts.type;
        if ('category' in opts) ui.dfCategory = opts.category;
        if ('account' in opts) ui.dfAccount = opts.account;
        if ('reimbursed' in opts) ui.dfReimbursed = opts.reimbursed;
      }
      document.getElementById('df-type').value = ui.dfType;
      document.getElementById('df-category').value = ui.dfCategory;
      document.getElementById('df-account').value = ui.dfAccount;
      document.getElementById('df-reimbursed').value = ui.dfReimbursed;
      if (showAll) ui.showAllRecords = true;
      setOvSectionExpanded('records', true);
      renderDetailOnly();
      const sec = document.getElementById('ov-records-section');
      if (sec) {
        sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
        highlightLanding(sec);
      }
    }

    function renderDetailTable(topFiltered) {
      const kw = ui.dfKeyword.trim().toLowerCase();
      const rows = topFiltered.filter(e => {
        if (ui.dfType && e.type !== ui.dfType) return false;
        if (ui.dfCategory && e.category !== ui.dfCategory) return false;
        if (ui.dfAccount && e.account !== ui.dfAccount && e.transfer_to !== ui.dfAccount) return false;
        if (ui.dfReimbursed === 'pending' && !(e.trip && e.type === 'expense' && !e.reimbursed)) return false;
        if (ui.dfReimbursed === 'done' && !(e.trip && e.type === 'expense' && e.reimbursed)) return false;
        if (kw) {
          const hay = `${e.note || ''} ${e.category || ''} ${e.trip || ''} ${e.account || ''}`.toLowerCase();
          if (!hay.includes(kw)) return false;
        }
        return true;
      });

      const isDesktop = window.matchMedia && window.matchMedia('(min-width: 768px)').matches;
      const limit = ui.showAllRecords ? rows.length : 20;
      const visible = rows.slice(0, limit);
      const tbody = document.getElementById('ov-records-tbody');
      const mobileList = document.getElementById('ov-records-mobile');

      if (!isDesktop && mobileList) {
        if (tbody) tbody.innerHTML = '';
        if (visible.length === 0) {
          mobileList.innerHTML = `<div class="py-10 text-center text-xs text-slate-400">暂无符合条件的流水记录</div>`;
        } else {
          const todayYmd = nowShanghaiParts().ymd;
          const yestDate = new Date(Date.now() - 86400000);
          const yestYmd = toShanghaiParts(yestDate)?.ymd;
          const groups = [];
          const groupMap = new Map();
          visible.forEach(e => {
            const p = toShanghaiParts(e.occurred_at);
            const dayKey = p ? p.ymd : '未知日期';
            if (!groupMap.has(dayKey)) {
              groupMap.set(dayKey, { dayKey, items: [], exp: 0, inc: 0 });
              groups.push(groupMap.get(dayKey));
            }
            groupMap.get(dayKey).items.push(e);
            if (e.type === 'expense') groupMap.get(dayKey).exp += centsOf(e.amount);
            if (e.type === 'income') groupMap.get(dayKey).inc += centsOf(e.amount);
          });

          mobileList.innerHTML = groups.map(g => {
            const dayTag = g.dayKey === todayYmd ? '今天' : g.dayKey === yestYmd ? '昨天' : '';
            const daySummary = [
              g.exp > 0 ? `支 ${formatMoney(fromCents(g.exp))}` : '',
              g.inc > 0 ? `收 ${formatMoney(fromCents(g.inc))}` : ''
            ].filter(Boolean).join(' · ');

            const itemsHtml = g.items.map(e => {
              const p = toShanghaiParts(e.occurred_at);
              const timeHM = p ? `${p.hour}:${p.minute}` : '';
              const meta = getCategoryMeta(e.category);
              const amtClass = ui.privacyMode ? PRIVACY_MUTED_CLS : (e.type === 'expense' ? 'text-rose-600 dark:text-rose-400' : e.type === 'income' ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-500');
              const prefix = e.type === 'expense' ? '-' : e.type === 'income' ? '+' : '⇄';
              const accText = e.type === 'transfer' ? `${escapeHtml(e.account)} → ${escapeHtml(e.transfer_to || '')}` : escapeHtml(e.account);
              const tripPill = e.trip
                ? `<span class="inline-flex items-center px-1.5 py-0.5 rounded-full text-[10px] font-medium ${e.reimbursed ? 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400' : 'bg-amber-500/12 text-amber-600 dark:text-amber-400'}">${escapeHtml(e.trip)}${e.type === 'expense' ? (e.reimbursed ? '·已报' : '·待报') : ''}</span>`
                : '';

              return `
                <div data-m-row-id="${escapeHtml(e.id)}" role="button" tabindex="0" class="flex items-center justify-between gap-3 px-3.5 py-3 hover:bg-white/60 dark:hover:bg-white/[0.05] active:scale-[0.99] transition cursor-pointer">
                  <div class="flex items-center gap-3 min-w-0">
                    <span class="w-9 h-9 rounded-2xl ${meta.bg} flex items-center justify-center shrink-0">
                      <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none">${meta.svg}</svg>
                    </span>
                    <div class="min-w-0">
                      <div class="flex items-center gap-1.5">
                        <p class="text-sm font-semibold text-slate-900 dark:text-white truncate">${escapeHtml(e.note || e.category)}</p>
                        ${tripPill}
                      </div>
                      <p class="text-[11px] text-slate-400 mt-0.5 truncate">${escapeHtml(e.category)} · ${accText} · ${timeHM}</p>
                    </div>
                  </div>
                  <div class="flex items-center gap-2 shrink-0">
                    <span class="text-sm font-bold tabular-nums ${amtClass}">${ui.privacyMode ? '¥****' : `${prefix}${formatMoney(e.amount)}`}</span>
                    <button type="button" data-m-del-id="${escapeHtml(e.id)}" aria-label="删除" class="w-9 h-9 rounded-full text-slate-300 hover:text-rose-500 hover:bg-rose-500/10 flex items-center justify-center transition cursor-pointer">✕</button>
                  </div>
                </div>`;
            }).join('');

            return `
              <div class="record-day-group space-y-1.5">
                <div class="flex items-center justify-between px-1 text-[11px] text-slate-400">
                  <span class="font-semibold text-slate-500 dark:text-slate-300 tabular-nums">${g.dayKey}${dayTag ? ` · ${dayTag}` : ''}</span>
                  <span class="tabular-nums">${daySummary}</span>
                </div>
                <div class="rounded-2xl bg-white/55 dark:bg-white/[0.04] border border-white/75 dark:border-white/[0.08] divide-y divide-black/[0.04] dark:divide-white/[0.06] overflow-hidden">
                  ${itemsHtml}
                </div>
              </div>`;
          }).join('');
        }
      } else {
        if (mobileList) mobileList.innerHTML = '';
        if (visible.length === 0) {
          tbody.innerHTML = `<tr><td colspan="7" class="py-10 text-center text-xs text-slate-400">暂无符合条件的流水记录</td></tr>`;
        } else {
          tbody.innerHTML = visible.map(e => {
            const p = toShanghaiParts(e.occurred_at);
            const amtClass = ui.privacyMode ? PRIVACY_MUTED_CLS : (e.type === 'expense' ? 'text-rose-600 dark:text-rose-400' : e.type === 'income' ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-500');
            const prefix = e.type === 'expense' ? '-' : e.type === 'income' ? '+' : '⇄';
            const accText = e.type === 'transfer' ? `${escapeHtml(e.account)} → ${escapeHtml(e.transfer_to || '')}` : escapeHtml(e.account);
            const tripBadge = e.trip
              ? `<span class="inline-block px-2 py-0.5 rounded-full bg-sky-500/12 text-sky-700 dark:text-sky-300 text-[11px] font-medium">${escapeHtml(e.trip)}</span> ` +
                (e.type === 'expense'
                  ? (e.reimbursed
                      ? `<span class="inline-block px-2 py-0.5 rounded-full bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 text-[11px] font-medium">已报销</span>`
                      : `<span class="inline-block px-2 py-0.5 rounded-full bg-amber-500/10 text-amber-600 dark:text-amber-400 text-[11px] font-medium">待报销</span>`)
                  : '')
              : '<span class="text-slate-300 dark:text-slate-700">—</span>';

            return `
              <tr data-row-id="${escapeHtml(e.id)}" role="button" tabindex="0" class="hover:bg-slate-100/60 dark:hover:bg-white/[0.04] transition cursor-pointer">
                <td class="py-3 pr-3 whitespace-nowrap text-xs text-slate-500 tabular-nums">${p ? p.display : ''}</td>
                <td class="py-3 px-2 whitespace-nowrap"><span class="px-2.5 py-0.5 rounded-full bg-slate-100 dark:bg-white/[0.07] text-xs font-medium">${escapeHtml(e.category)}</span></td>
                <td class="py-3 px-2 whitespace-nowrap text-right font-semibold tabular-nums ${amtClass}">${formatSignedMoney(e.amount, prefix)}</td>
                <td class="py-3 px-2 whitespace-nowrap text-xs text-slate-600 dark:text-slate-300">${accText}</td>
                <td class="py-3 px-2 text-xs text-slate-600 dark:text-slate-300 max-w-[180px] truncate">${escapeHtml(e.note || '—')}</td>
                <td class="py-3 px-2 whitespace-nowrap">${tripBadge}</td>
                <td class="py-3 pl-2 text-right whitespace-nowrap">
                  <button type="button" data-del-id="${escapeHtml(e.id)}" class="lg-btn-danger text-[11px] font-medium px-2.5 py-1 rounded-full cursor-pointer">删除</button>
                </td>
              </tr>`;
          }).join('');
        }
      }

      renderDetailFilterChips();
      document.getElementById('ov-records-count').textContent = `显示 ${visible.length} / 共 ${rows.length} 条`;
      const toggleBtn = document.getElementById('ov-toggle-all-btn');
      if (rows.length > 20) {
        toggleBtn.classList.remove('hidden');
        toggleBtn.textContent = ui.showAllRecords ? '收起至 20 条' : `查看全部 ${rows.length} 条`;
      } else {
        toggleBtn.classList.add('hidden');
      }
    }

    // =========================================================================
    // 7. TAB 2 渲染：账户余额
    // =========================================================================
    function getAccountAccent(acc) {
      if (/微信/.test(acc)) return { bar: 'from-[#2563EB] to-[#60A5FA]', badge: 'bg-blue-500/10 text-blue-600 dark:text-sky-400' };
      if (/支付宝/.test(acc)) return { bar: 'from-[#0284C7] to-[#38BDF8]', badge: 'bg-sky-500/10 text-sky-600 dark:text-sky-400' };
      if (/银行/.test(acc)) return { bar: 'from-[#2563EB] to-[#06B6D4]', badge: 'bg-cyan-500/10 text-cyan-700 dark:text-cyan-400' };
      if (/现金/.test(acc)) return { bar: 'from-[#0D9488] to-[#2DD4BF]', badge: 'bg-teal-500/10 text-teal-600 dark:text-teal-400' };
      return { bar: 'from-slate-400 to-slate-600', badge: 'bg-slate-500/10 text-slate-600 dark:text-slate-300' };
    }

    function renderBalances() {
      const list = computeAccountBalances();
      const grid = document.getElementById('balance-cards-grid');
      grid.innerHTML = list.map(b => {
        const isPending = b.account === PENDING_ACC;
        const accent = getAccountAccent(b.account);
        const badgeText = isPending ? '待核对' : (b.as_of ? '已校准' : '从0起');
        const badgeCls = isPending
          ? 'bg-amber-500/12 text-amber-700 dark:text-amber-300'
          : (b.as_of ? accent.badge : 'bg-slate-100 dark:bg-white/[0.06] text-slate-400');
        return `
        <div data-drawer-account="${escapeHtml(b.account)}" role="button" tabindex="0" class="drawer-trigger balance-card-square apple-card relative overflow-hidden rounded-[22px] border ${isPending ? 'border-amber-400/25' : 'border-black/[0.05] dark:border-white/[0.08]'} shadow-apple hover:shadow-apple-hover p-3.5 sm:p-5 flex flex-col justify-between min-w-0">
          <div class="absolute inset-x-0 top-0 h-1 bg-gradient-to-r ${isPending ? 'from-amber-400 to-amber-500' : accent.bar}"></div>
          <div class="flex items-start justify-between gap-1.5 min-w-0">
            <span class="text-xs sm:text-sm font-semibold truncate inline-flex items-center gap-0.5 min-w-0">${escapeHtml(b.account)}<span class="drawer-chevron text-xs text-slate-400 shrink-0">›</span></span>
            <span class="text-[10px] sm:text-[11px] font-medium px-1.5 sm:px-2 py-0.5 rounded-full shrink-0 whitespace-nowrap ${badgeCls}">
              ${badgeText}
            </span>
          </div>
          <p class="text-lg sm:text-2xl font-bold tracking-[-0.025em] tabular-nums truncate ${ui.privacyMode ? PRIVACY_MUTED_CLS : (b.current >= 0 ? 'text-slate-900 dark:text-white' : 'text-rose-600 dark:text-rose-400')}">${formatMoney(b.current)}</p>
          <div class="pt-2 border-t border-black/[0.05] dark:border-white/[0.07] text-[10px] sm:text-[11px] text-slate-400 space-y-0.5 min-w-0">
            <p class="truncate">基准：${formatMoney(b.initial_balance)}</p>
            <p class="truncate">变动：<span class="font-semibold tabular-nums ${ui.privacyMode ? PRIVACY_MUTED_CLS : (b.delta >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400')}">${formatSignedMoney(b.delta)}</span></p>
          </div>
        </div>`;
      }).join('');

      const now = nowShanghaiParts();
      if (!ui.calAsOfDirty || !document.getElementById('cal-asof').value) document.getElementById('cal-asof').value = now.inputLocal;
      if (!document.getElementById('sal-date').value) document.getElementById('sal-date').value = now.ymd;

      const salaries = sortByTimeDesc(state.expenses.filter(e => e.type === 'income')).slice(0, 12);
      const salEl = document.getElementById('salary-list');
      salEl.innerHTML = salaries.length === 0
        ? `<p class="text-xs text-slate-400 py-6 text-center">暂无收入记录</p>`
        : salaries.map(s => `
          <div data-edit-id="${escapeHtml(s.id)}" role="button" tabindex="0" class="flex items-center justify-between p-3 rounded-2xl bg-slate-100/60 dark:bg-white/[0.04] hover:bg-slate-100 dark:hover:bg-white/[0.08] transition cursor-pointer">
            <div>
              <p class="text-xs font-semibold">${escapeHtml(s.note || '收入')}</p>
              <p class="text-[11px] text-slate-400 mt-0.5">${toShanghaiParts(s.occurred_at)?.ymd} · ${escapeHtml(s.account)}</p>
            </div>
            <span class="text-xs font-bold tabular-nums ${ui.privacyMode ? PRIVACY_MUTED_CLS : 'text-emerald-600 dark:text-emerald-400'}">${formatSignedMoney(s.amount, '+')}</span>
          </div>`).join('');
      salEl.querySelectorAll('[data-edit-id]').forEach(el => {
        el.addEventListener('click', () => openExpenseModal(el.dataset.editId));
        el.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); openExpenseModal(el.dataset.editId); }
        });
      });

      const filterAcc = ui.balLedgerAccount;
      const ledgerRows = [];
      const sorted = sortByTimeDesc(state.expenses);
      sorted.forEach(e => {
        if (e.type === 'transfer') {
          if (!filterAcc || e.account === filterAcc) {
            ledgerRows.push({ time: e.occurred_at, account: e.account, label: `转出→${e.transfer_to || ''}`, delta: -fromCents(centsOf(e.amount)), note: e.note, id: e.id });
          }
          if (e.transfer_to && (!filterAcc || e.transfer_to === filterAcc)) {
            ledgerRows.push({ time: e.occurred_at, account: e.transfer_to, label: `转入←${e.account}`, delta: fromCents(centsOf(e.amount)), note: e.note, id: e.id });
          }
        } else {
          if (!filterAcc || e.account === filterAcc) {
            const delta = e.type === 'income' ? fromCents(centsOf(e.amount)) : -fromCents(centsOf(e.amount));
            ledgerRows.push({ time: e.occurred_at, account: e.account, label: e.category, delta, note: e.note, id: e.id });
          }
        }
      });

      const lBody = document.getElementById('balance-ledger-tbody');
      lBody.innerHTML = ledgerRows.length === 0
        ? `<tr><td colspan="5" class="py-8 text-center text-slate-400">暂无变动明细</td></tr>`
        : ledgerRows.slice(0, 60).map(r => `
          <tr data-edit-id="${escapeHtml(r.id)}" role="button" tabindex="0" class="hover:bg-slate-100/60 dark:hover:bg-white/[0.04] transition cursor-pointer">
            <td class="py-2.5 pr-2 whitespace-nowrap text-slate-500 tabular-nums">${toShanghaiParts(r.time)?.display || ''}</td>
            <td class="py-2.5 px-2 whitespace-nowrap font-semibold">${escapeHtml(r.account)}</td>
            <td class="py-2.5 px-2 whitespace-nowrap">${escapeHtml(r.label)}</td>
            <td class="py-2.5 px-2 text-right font-semibold tabular-nums ${ui.privacyMode ? PRIVACY_MUTED_CLS : (r.delta >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400')}">
              ${formatSignedMoney(r.delta)}
            </td>
            <td class="py-2.5 pl-2 text-slate-500 truncate max-w-[160px]">${escapeHtml(r.note || '—')}</td>
          </tr>`).join('');
      lBody.querySelectorAll('[data-edit-id]').forEach(el => {
        el.addEventListener('click', () => openExpenseModal(el.dataset.editId));
        el.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); openExpenseModal(el.dataset.editId); }
        });
      });
    }

    // =========================================================================
    // 8. TAB 3 渲染：日历账单
    // =========================================================================
    function renderCalendar() {
      const [year, month] = ui.calMonth.split('-').map(Number);
      document.getElementById('cal-month-title').textContent = `${year} 年 ${month} 月`;

      const dayStats = new Map();
      state.expenses.forEach(e => {
        const p = toShanghaiParts(e.occurred_at);
        if (!p || p.ym !== ui.calMonth) return;
        if (!dayStats.has(p.ymd)) dayStats.set(p.ymd, { expense: 0, income: 0 });
        const st0 = dayStats.get(p.ymd);
        if (e.type === 'expense') st0.expense += centsOf(e.amount);
        if (e.type === 'income') st0.income += centsOf(e.amount);
      });

      const maxDayExpense = Math.max(1, ...Array.from(dayStats.values()).map(d => d.expense));
      const firstDayWeek = (new Date(year, month - 1, 1).getDay() + 6) % 7;
      const daysInMonth = new Date(year, month, 0).getDate();
      const todayYmd = nowShanghaiParts().ymd;

      const grid = document.getElementById('calendar-grid');
      let html = '';
      for (let i = 0; i < firstDayWeek; i++) {
        html += `<div class="h-14 sm:h-24 rounded-xl sm:rounded-2xl bg-slate-200/30 dark:bg-white/[0.02]"></div>`;
      }

      for (let d = 1; d <= daysInMonth; d++) {
        const ymd = `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        const st = dayStats.get(ymd);
        const exp = st ? fromCents(st.expense) : 0;
        const inc = st ? fromCents(st.income) : 0;
        const ratio = (!ui.privacyMode && st && st.expense > 0) ? st.expense / maxDayExpense : 0;

        let bgClass = 'bg-slate-100/60 dark:bg-white/[0.03]';
        if (ratio > 0.75) bgClass = 'bg-rose-200/80 dark:bg-rose-900/70';
        else if (ratio > 0.45) bgClass = 'bg-rose-100/85 dark:bg-rose-950/75';
        else if (ratio > 0.15) bgClass = 'bg-rose-50 dark:bg-rose-950/40';
        else if (exp > 0) bgClass = 'bg-sky-50/85 dark:bg-sky-950/40';

        const selectedRing = ui.calSelectedDay === ymd ? 'ring-2 ring-sky-500 shadow-sm' : 'border border-black/[0.04] dark:border-white/[0.06]';
        const isToday = ymd === todayYmd;

        html += `
          <button type="button" data-cal-day="${ymd}" class="h-14 sm:h-24 p-1 sm:p-2 min-w-0 overflow-hidden rounded-xl sm:rounded-2xl flex flex-col justify-between text-left transition-all hover:scale-[1.02] cursor-pointer ${bgClass} ${selectedRing}">
            <div class="flex items-center justify-between w-full">
              <span class="text-xs ${isToday ? 'px-2 py-0.5 rounded-full bg-gradient-to-r from-[#2563EB] to-[#0EA5E9] text-white font-semibold' : 'font-medium text-slate-600 dark:text-slate-300'}">${d}</span>
            </div>
            <div class="w-full space-y-0.5 overflow-hidden">
              ${exp > 0 ? `<p class="text-[10px] sm:text-xs font-semibold truncate tabular-nums ${ui.privacyMode ? PRIVACY_MUTED_CLS : 'text-rose-600 dark:text-rose-300'}">${ui.privacyMode ? '***' : `-${exp.toFixed(0)}`}</p>` : ''}
              ${inc > 0 ? `<p class="text-[10px] font-semibold truncate tabular-nums ${ui.privacyMode ? PRIVACY_MUTED_CLS : 'text-emerald-600 dark:text-emerald-400'}">${ui.privacyMode ? '***' : `+${inc.toFixed(0)}`}</p>` : ''}
            </div>
          </button>`;
      }
      grid.innerHTML = html;

      grid.querySelectorAll('[data-cal-day]').forEach(btn => {
        btn.addEventListener('click', () => {
          ui.calSelectedDay = btn.dataset.calDay;
          renderCalendar();
          if (window.innerWidth < 640) openDrawer('day', { ymd: btn.dataset.calDay }, btn);
        });
      });

      const titleEl = document.getElementById('cal-selected-title');
      const addDayBtn = document.getElementById('cal-add-day-btn');
      const listEl = document.getElementById('cal-day-records');

      if (!ui.calSelectedDay) {
        titleEl.textContent = '点击上方日期查看当日账单';
        addDayBtn.classList.add('hidden');
        listEl.innerHTML = '';
        return;
      }

      const dayItems = sortByTimeDesc(state.expenses
        .filter(e => toShanghaiParts(e.occurred_at)?.ymd === ui.calSelectedDay));

      titleEl.textContent = `${ui.calSelectedDay} 账单明细（共 ${dayItems.length} 笔）`;
      addDayBtn.classList.remove('hidden');

      if (dayItems.length === 0) {
        listEl.innerHTML = `<p class="text-xs text-slate-400 py-8 text-center">这一天还没有记账记录</p>`;
      } else {
        listEl.innerHTML = dayItems.map(e => {
          const amtClass = ui.privacyMode ? PRIVACY_MUTED_CLS : (e.type === 'expense' ? 'text-rose-600 dark:text-rose-400' : e.type === 'income' ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-500');
          const prefix = e.type === 'expense' ? '-' : e.type === 'income' ? '+' : '⇄';
          return `
            <div data-edit-id="${escapeHtml(e.id)}" role="button" tabindex="0" class="flex items-center justify-between p-3.5 rounded-2xl bg-slate-100/60 dark:bg-white/[0.04] hover:bg-slate-100 dark:hover:bg-white/[0.08] transition cursor-pointer">
              <div class="min-w-0 pr-3">
                <p class="text-xs sm:text-sm font-medium truncate">${escapeHtml(e.category)} · ${escapeHtml(e.note || '无备注')}</p>
                <p class="text-[11px] text-slate-400 mt-0.5">${toShanghaiParts(e.occurred_at)?.display} · ${escapeHtml(e.account)}${e.trip ? ` · 🧳 ${escapeHtml(e.trip)}` : ''}</p>
              </div>
              <div class="flex items-center gap-3 shrink-0">
                <span class="text-xs sm:text-sm font-semibold tabular-nums ${amtClass}">${formatSignedMoney(e.amount, prefix)}</span>
                <button type="button" data-del-id="${escapeHtml(e.id)}" class="lg-btn-danger text-[11px] font-medium px-2.5 py-1 rounded-full cursor-pointer">删除</button>
              </div>
            </div>`;
        }).join('');

        listEl.querySelectorAll('[data-edit-id]').forEach(el => {
          el.addEventListener('click', (ev) => {
            if (ev.target.closest('[data-del-id]')) return;
            openExpenseModal(el.dataset.editId);
          });
          el.addEventListener('keydown', (ev) => {
            if (ev.key !== 'Enter' && ev.key !== ' ') return;
            if (ev.target.closest('[data-del-id]')) return;
            ev.preventDefault();
            openExpenseModal(el.dataset.editId);
          });
        });
        listEl.querySelectorAll('[data-del-id]').forEach(btn => {
          btn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            deleteExpenseWithConfirm(btn.dataset.delId);
          });
        });
      }
    }

    // =========================================================================
    // 9. TAB 4 渲染：出差报销
    // =========================================================================
    function renderTrips() {
      const tripExpenses = sortByTimeDesc(state.expenses
        .filter(e => e.type === 'expense' && typeof e.trip === 'string' && e.trip.trim() !== ''));

      let totalC = 0, pendingC = 0, doneC = 0;
      const byTrip = new Map();
      tripExpenses.forEach(e => {
        const trip = typeof e.trip === 'string' ? e.trip.trim() : '';
        if (!trip) return;
        const c = centsOf(e.amount);
        totalC += c;
        if (e.reimbursed) doneC += c; else pendingC += c;
        if (!byTrip.has(trip)) byTrip.set(trip, { trip, totalC: 0, pendingC: 0, doneC: 0, count: 0 });
        const t = byTrip.get(trip);
        t.totalC += c;
        if (e.reimbursed) t.doneC += c; else t.pendingC += c;
        t.count += 1;
      });
      const tripKpiTotal = document.getElementById('trip-kpi-total');
      tripKpiTotal.textContent = formatMoney(fromCents(totalC));
      tripKpiTotal.className = `text-2xl font-bold tracking-[-0.025em] tabular-nums mt-2 ${ui.privacyMode ? PRIVACY_MUTED_CLS : 'text-rose-600 dark:text-rose-400'}`;
      const tripKpiPending = document.getElementById('trip-kpi-pending');
      tripKpiPending.textContent = formatMoney(fromCents(pendingC));
      tripKpiPending.className = `text-2xl font-bold tracking-[-0.025em] tabular-nums mt-2 ${ui.privacyMode ? PRIVACY_MUTED_CLS : 'text-amber-600 dark:text-amber-400'}`;
      const tripKpiDone = document.getElementById('trip-kpi-done');
      tripKpiDone.textContent = formatMoney(fromCents(doneC));
      tripKpiDone.className = `text-2xl font-bold tracking-[-0.025em] tabular-nums mt-2 ${ui.privacyMode ? PRIVACY_MUTED_CLS : 'text-emerald-600 dark:text-emerald-400'}`;
      const sumTbody = document.getElementById('trip-summary-tbody');
      const tripRows = Array.from(byTrip.values()).map(t => ({ trip: t.trip, total: fromCents(t.totalC), pending: fromCents(t.pendingC), done: fromCents(t.doneC), count: t.count })).sort((a, b) => b.pending - a.pending);
      if (tripRows.length === 0) {
        sumTbody.innerHTML = `<tr><td colspan="6" class="py-8 text-center text-xs text-slate-400">暂无带出差标签的支出，记一笔时填写「出差标签」即可归入此处</td></tr>`;
      } else {
        sumTbody.innerHTML = tripRows.map(t => `
          <tr data-drawer-trip="${escapeHtml(t.trip)}" role="button" tabindex="0" class="drawer-trigger hover:bg-slate-100/60 dark:hover:bg-white/[0.04]">
            <td class="py-3 pr-3 font-semibold">
              <span class="text-sky-600 dark:text-sky-300 inline-flex items-center gap-1">${escapeHtml(t.trip)}<span class="drawer-chevron text-xs">›</span></span>
            </td>
            <td class="py-3 px-2 text-right font-semibold tabular-nums">${formatMoney(t.total)}</td>
            <td class="py-3 px-2 text-right tabular-nums font-semibold ${ui.privacyMode ? PRIVACY_MUTED_CLS : 'text-amber-600 dark:text-amber-400'}">${formatMoney(t.pending)}</td>
            <td class="py-3 px-2 text-right tabular-nums font-semibold ${ui.privacyMode ? PRIVACY_MUTED_CLS : 'text-emerald-600 dark:text-emerald-400'}">${formatMoney(t.done)}</td>
            <td class="py-3 px-2 text-right tabular-nums">${t.count}</td>
            <td class="py-3 pl-2 text-right whitespace-nowrap space-x-1.5">
              <button type="button" data-trip-all-done="${escapeHtml(t.trip)}" class="lg-btn-sky text-xs font-semibold px-3 py-1 rounded-full whitespace-nowrap cursor-pointer">全部已报销</button>
              <button type="button" data-trip-all-undo="${escapeHtml(t.trip)}" class="lg-btn text-xs font-medium px-3 py-1 rounded-full text-slate-600 dark:text-slate-300 whitespace-nowrap cursor-pointer">取消</button>
            </td>
          </tr>`).join('');

        sumTbody.querySelectorAll('[data-trip-all-done]').forEach(btn => {
          btn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            const tripName = btn.dataset.tripAllDone;
            openConfirm(`确定将「${tripName}」下全部支出标记为已报销吗？`, () => {
              batchUpdateReimburseByTrip(tripName, true);
            });
          });
        });
        sumTbody.querySelectorAll('[data-trip-all-undo]').forEach(btn => {
          btn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            const tripName = btn.dataset.tripAllUndo;
            openConfirm(`确定将「${tripName}」下全部支出取消报销（恢复待报销）吗？`, () => {
              batchUpdateReimburseByTrip(tripName, false);
            });
          });
        });
      }

      const filtered = tripExpenses.filter(e => {
        if (ui.tripFilterName && e.trip !== ui.tripFilterName) return false;
        if (ui.tripFilterStatus === 'pending' && e.reimbursed) return false;
        if (ui.tripFilterStatus === 'done' && !e.reimbursed) return false;
        return true;
      });

      document.getElementById('trip-check-all').checked = false;
      const dTbody = document.getElementById('trip-detail-tbody');
      if (filtered.length === 0) {
        dTbody.innerHTML = `<tr><td colspan="7" class="py-8 text-center text-xs text-slate-400">暂无符合条件的出差支出</td></tr>`;
      } else {
        dTbody.innerHTML = filtered.map(e => `
          <tr data-edit-id="${escapeHtml(e.id)}" role="button" tabindex="0" class="hover:bg-slate-100/60 dark:hover:bg-white/[0.04] transition cursor-pointer">
            <td class="py-3 pr-2"><input type="checkbox" class="trip-item-chk rounded accent-sky-500" value="${escapeHtml(e.id)}" aria-label="选择此笔出差支出" /></td>
            <td class="py-3 px-2 whitespace-nowrap text-xs text-slate-500 tabular-nums">${toShanghaiParts(e.occurred_at)?.ymd}</td>
            <td class="py-3 px-2 whitespace-nowrap text-xs font-semibold">${escapeHtml(e.trip)}</td>
            <td class="py-3 px-2 whitespace-nowrap text-xs">${escapeHtml(e.category)}</td>
            <td class="py-3 px-2 text-right font-semibold tabular-nums ${ui.privacyMode ? PRIVACY_MUTED_CLS : 'text-rose-600 dark:text-rose-400'}">${formatSignedMoney(e.amount, '-')}</td>
            <td class="py-3 px-2 text-xs text-slate-500 truncate max-w-[180px]">${escapeHtml(e.note || '—')}</td>
            <td class="py-3 pl-2 text-right whitespace-nowrap">
              ${e.reimbursed
                ? `<span class="px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">已报销</span>`
                : `<span class="px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-amber-500/10 text-amber-600 dark:text-amber-400">待报销</span>`}
            </td>
          </tr>`).join('');

        dTbody.querySelectorAll('tr[data-edit-id]').forEach(tr => {
          tr.addEventListener('click', (ev) => {
            if (ev.target.tagName === 'INPUT') return;
            openExpenseModal(tr.dataset.editId);
          });
          tr.addEventListener('keydown', (ev) => {
            if (ev.key !== 'Enter' && ev.key !== ' ') return;
            if (ev.target.tagName === 'INPUT') return;
            ev.preventDefault();
            openExpenseModal(tr.dataset.editId);
          });
        });
      }
    }

    function batchUpdateReimburseByTrip(tripName, status) {
      let n = 0;
      const nextExpenses = state.expenses.map(e => {
        if (e.type === 'expense' && e.trip === tripName && e.reimbursed !== status) {
          n++;
          return { ...e, reimbursed: status };
        }
        return e;
      });
      const next = { ...state, expenses: nextExpenses };
      if (!commitState(next)) return;
      renderAll();
      showToast(`「${tripName}」已更新 ${n} 笔为${status ? '已报销' : '待报销'}`);
    }

    function batchUpdateReimburseByChecked(status) {
      const ids = Array.from(document.querySelectorAll('.trip-item-chk:checked')).map(c => c.value);
      if (ids.length === 0) {
        showToast('请先勾选至少一条出差支出', 'error');
        return;
      }
      const set = new Set(ids);
      const nextExpenses = state.expenses.map(e => (set.has(e.id) ? { ...e, reimbursed: status } : e));
      const next = { ...state, expenses: nextExpenses };
      if (!commitState(next)) return;
      renderAll();
      showToast(`已将 ${ids.length} 笔更新为${status ? '已报销' : '待报销'}`);
    }

    // =========================================================================
    // 10. TAB 5 渲染：预算 · 周期 · 导入 · 导出 · 备份
    // =========================================================================
    function renderSettings() {
      const bList = document.getElementById('settings-budget-list');
      if (state.budgets.length === 0) {
        bList.innerHTML = `<p class="text-xs text-slate-400 py-3">尚未设置任何预算</p>`;
      } else {
        const sorted = [...state.budgets].sort((a, b) => (a.category === '__TOTAL__' ? -1 : b.category === '__TOTAL__' ? 1 : 0));
        bList.innerHTML = sorted.map(b => `
          <div class="flex items-center justify-between p-3 rounded-2xl bg-slate-100/60 dark:bg-white/[0.04] text-xs">
            <span class="font-semibold">${b.category === '__TOTAL__' ? '📌 月度总预算' : escapeHtml(b.category)}</span>
            <div class="flex items-center gap-3">
              <span class="font-semibold tabular-nums">${formatMoney(b.monthly_limit)} / 月</span>
              <button type="button" data-del-budget="${escapeHtml(b.category)}" class="lg-btn-danger text-[11px] font-medium px-2.5 py-0.5 rounded-full cursor-pointer">删除</button>
            </div>
          </div>`).join('');
        bList.querySelectorAll('[data-del-budget]').forEach(btn => {
          btn.addEventListener('click', () => {
            openConfirm('确定删除这条预算吗？', () => {
              const next = { ...state, budgets: state.budgets.filter(b => b.category !== btn.dataset.delBudget) };
              if (commitState(next)) showToast('已删除预算');
              renderAll();
            });
          });
        });
      }

      const rList = document.getElementById('recurring-list');
      if (state.recurring.length === 0) {
        rList.innerHTML = `<p class="text-xs text-slate-400 py-3">暂无周期固定账单</p>`;
      } else {
        rList.innerHTML = state.recurring.map(r => `
          <div class="flex items-center justify-between p-3 rounded-2xl bg-slate-100/60 dark:bg-white/[0.04] text-xs gap-2">
            <div class="min-w-0">
              <p class="font-semibold truncate">${escapeHtml(r.name)} <span class="font-normal text-slate-400">· 每月 ${Math.trunc(Number(r.day_of_month) || 0)} 号</span></p>
              <p class="text-[11px] text-slate-400 mt-0.5">${r.type === 'income' ? '收入' : escapeHtml(r.category)} · ${escapeHtml(r.account)} · 上次执行: ${escapeHtml(r.last_executed_month || '未执行')}</p>
            </div>
            <div class="flex items-center gap-2 shrink-0">
              <span class="font-semibold tabular-nums ${ui.privacyMode ? PRIVACY_MUTED_CLS : (r.type === 'income' ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400')}">${formatSignedMoney(r.amount, r.type === 'income' ? '+' : '-')}</span>
              <button type="button" data-toggle-rec="${escapeHtml(r.id)}" class="px-2.5 py-0.5 rounded-full text-[11px] font-semibold cursor-pointer ${r.enabled ? 'lg-btn-sky' : 'lg-btn text-slate-500 dark:text-slate-400'}">${r.enabled ? '启用' : '停用'}</button>
              <button type="button" data-del-rec="${escapeHtml(r.id)}" class="lg-btn-danger text-[11px] font-medium px-2.5 py-0.5 rounded-full cursor-pointer">删除</button>
            </div>
          </div>`).join('');
        rList.querySelectorAll('[data-toggle-rec]').forEach(btn => {
          btn.addEventListener('click', () => {
            const exists = state.recurring.some(x => x.id === btn.dataset.toggleRec);
            if (!exists) return;
            const next = { ...state, recurring: state.recurring.map(x => x.id === btn.dataset.toggleRec ? { ...x, enabled: !x.enabled } : x) };
            if (commitState(next)) renderSettings();
          });
        });
        rList.querySelectorAll('[data-del-rec]').forEach(btn => {
          btn.addEventListener('click', () => {
            openConfirm('确定删除这条周期规则吗？已入账的流水不受影响。', () => {
              const next = { ...state, recurring: state.recurring.filter(x => x.id !== btn.dataset.delRec) };
              if (commitState(next)) showToast('已删除周期规则');
              renderSettings();
            });
          });
        });
      }

      const bh = document.getElementById('backup-history-list');
      bh.innerHTML = state.backups.length === 0
        ? `<p>暂无导出记录</p>`
        : state.backups.map(b => `<p>• ${escapeHtml(toShanghaiParts(b.created_at)?.display || '')} · ${Math.max(0, Math.trunc(Number(b.count) || 0))} 条 (${escapeHtml(b.note || '导出')})</p>`).join('');
      const corruptBar = document.getElementById('corrupt-backup-bar');
      if (corruptBar) {
        let hasCorrupt = false;
        try { hasCorrupt = !!localStorage.getItem(CORRUPT_KEY); } catch (e) {}
        corruptBar.classList.toggle('hidden', !hasCorrupt);
      }
      const statusEl = document.getElementById('export-status-text');
      if (statusEl) {
        const usage = storageUsage();
        let lastText = '从未导出过备份';
        let overdue = state.expenses.length > 0;
        let overdueDays = 0;
        try {
          const last = localStorage.getItem(LAST_EXPORT_KEY);
          if (last) {
            const days = Math.floor((Date.now() - new Date(last).getTime()) / 86400000);
            lastText = days <= 0 ? '今天已导出备份' : `距上次导出备份已 ${days} 天`;
            overdue = days > 30;
            overdueDays = days;
          }
        } catch (e) {}
        const overdueHint = overdueDays > 30
          ? ' · 已超过 30 天未备份，建议立即导出 JSON 存到 iCloud/文件'
          : ' · 建议导出 JSON 存到 iCloud/文件（超过 30 天未备份将红字提醒）';
        statusEl.textContent = `${lastText} · 本地存储约 ${(usage.bytes / 1024).toFixed(0)} KB / 5 MB（${usage.pct.toFixed(1)}%）${overdue ? overdueHint : ''}`;
        statusEl.className = overdue
          ? 'text-xs font-semibold text-rose-600 dark:text-rose-400 leading-relaxed'
          : 'text-xs text-slate-500 leading-relaxed';
      }

      if (!document.getElementById('export-month').value) {
        document.getElementById('export-month').value = nowShanghaiParts().ym;
      }
    }

    // =========================================================================
    // 11. 微信 / 支付宝 CSV & XLSX 智能导入
    // =========================================================================
    function guessCategory(text, type) {
      if (type === 'income') return '收入';
      if (type === 'transfer') return '转账';
      const s = String(text || '');
      if (/美团|饿了么|餐|饭|面|咖啡|奶茶|星巴克|瑞幸|麦当劳|肯德基|外卖|食堂|烧烤|火锅|面包|水果|罗森|全家|7-11/.test(s)) return '餐饮';
      if (/地铁|公交|滴滴|打车|出租|高铁|火车|铁路|12306|机票|航空|加油|停车|高速|共享单车|哈啰/.test(s)) return '交通';
      if (/酒店|宾馆|民宿|亚朵|全季|如家|汉庭|华住|万豪|希尔顿/.test(s)) return '住宿';
      if (/超市|便利店|日用|淘宝|京东|拼多多|屈臣氏|名创|纸巾|洗发|生活|快递/.test(s)) return '日用';
      if (/房租|物业|水费|电费|燃气|宽带|暖气|家政/.test(s)) return '居住';
      if (/医院|药房|药店|诊所|挂号|体检|医疗|牙科|药/.test(s)) return '医疗';
      if (/电影|游戏|Steam|腾讯视频|爱奇艺|网易云|KTV|门票|演出|酒吧|旅游/.test(s)) return '娱乐';
      if (/书|课程|培训|学费|考试|极客|得到|知乎|软件|订阅|ChatGPT|Claude/.test(s)) return '学习';
      if (/出差|差旅|报销/.test(s)) return '出差';
      return '其他';
    }

    function normalizeAccount(rawPay, isAlipayFile) {
      const s = String(rawPay || '').trim();
      if (!s || s === '/' || s === '-') return isAlipayFile ? '支付宝' : '微信';
      if (/零钱|微信/.test(s)) return '微信';
      if (/支付宝|余额宝|花呗/.test(s)) return '支付宝';
      return s;
    }

    function parseFlexibleTime(raw) {
      if (raw instanceof Date && !Number.isNaN(raw.getTime())) return raw.toISOString();
      if (typeof raw === 'number' && Number.isFinite(raw)) {
        // Excel 序列号是无时区墙上时间（北京时间），先减 8 小时再转 UTC
        const d = new Date(Math.round((raw - 25569) * 86400) * 1000 - 8 * 3600 * 1000);
        if (Number.isNaN(d.getTime())) return null;
        const p = toShanghaiParts(d);
        if (!p || Number(p.year) < 1970 || Number(p.year) > 2100) return null;
        return d.toISOString();
      }
      const str = String(raw || '').trim().replace(/\//g, '-');
      const m = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[\sT](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/);
      if (!m) return null;
      const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
      const hh = Number(m[4] || 12), mi = Number(m[5] || 0), ss = Number(m[6] || 0);
      if (!isValidCalendarDate(y, mo, d) || hh > 23 || mi > 59 || ss > 59) return null;
      const iso = `${m[1]}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}T${String(hh).padStart(2, '0')}:${String(mi).padStart(2, '0')}:${String(ss).padStart(2, '0')}+08:00`;
      const parsed = new Date(iso);
      if (Number.isNaN(parsed.getTime())) return null;
      if (toShanghaiParts(parsed)?.ymd !== iso.slice(0, 10)) return null;
      return iso;
    }

    function parseCsvText(text) {
      const rows = [];
      let row = [], cell = '', inQuotes = false;
      for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (inQuotes) {
          if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
          else if (ch === '"') inQuotes = false;
          else cell += ch;
        } else {
          if (ch === '"' && cell.trim() === '') { inQuotes = true; cell = ''; }
          else if (ch === ',') { row.push(cell.trim()); cell = ''; }
          else if (ch === '\n' || ch === '\r') {
            if (ch === '\r' && text[i + 1] === '\n') i++;
            row.push(cell.trim());
            if (row.some(c => c !== '')) rows.push(row);
            row = []; cell = '';
          } else cell += ch;
        }
      }
      if (cell.length > 0 || row.length > 0) {
        row.push(cell.trim());
        if (row.some(c => c !== '')) rows.push(row);
      }
      return rows;
    }

    let xlsxLoadPromise = null;
    function loadXlsxLib() {
      if (typeof XLSX !== 'undefined') return Promise.resolve(true);
      if (xlsxLoadPromise) return xlsxLoadPromise;
      xlsxLoadPromise = new Promise(resolve => {
        const el = document.createElement('script');
        el.src = './vendor/xlsx.full.min.js';
        el.integrity = XLSX_SRI;
        el.crossOrigin = 'anonymous';
        el.onload = () => resolve(typeof XLSX !== 'undefined');
        el.onerror = () => { xlsxLoadPromise = null; resolve(false); };
        document.head.appendChild(el);
      });
      return xlsxLoadPromise;
    }
    function importFingerprint(e) {
      const raw = typeof e.raw_text === 'string' ? e.raw_text : '';
      const order = raw.startsWith('单号:') ? raw.slice(3) : '';
      if (order) return `order|${e.type}|${order}`;
      return `fp|${e.occurred_at}|${e.type}|${centsOf(e.amount)}|${e.account}|${e.note || ''}`;
    }
    function importMinuteFingerprint(e) {
      const p = toShanghaiParts(e.occurred_at);
      if (!p) return '';
      return `fp_min|${p.display}|${e.type}|${centsOf(e.amount)}|${e.account}|${e.note || ''}`;
    }
    async function handleImportFile(file) {
      if (!file) return;
      const isXlsx = /\.xlsx?$/i.test(file.name);
      const limit = isXlsx ? 5 * 1024 * 1024 : 10 * 1024 * 1024;
      if (file.size > limit) { showToast(`文件过大（上限 ${isXlsx ? '5' : '10'} MB），已拒绝导入`, 'error'); return; }
      if (isXlsx && !(await loadXlsxLib())) { showToast('XLSX 解析库加载失败，请刷新缓存后重试或改导 CSV', 'error'); return; }
      const reader = new FileReader();
      reader.onload = (ev) => {
        try {
          let rows = [];
          if (isXlsx) {
            const wb = XLSX.read(ev.target.result, { type: 'array' });
            const sheet = wb.Sheets[wb.SheetNames[0]];
            rows = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true });
          } else {
            const buf = new Uint8Array(ev.target.result);
            if ((buf[0] === 0xFF && buf[1] === 0xFE) || (buf[0] === 0xFE && buf[1] === 0xFF)) {
              showToast('检测到 UTF-16 编码文件，请另存为 UTF-8 CSV 后再导入', 'error');
              return;
            }
            let text = new TextDecoder('utf-8').decode(buf);
            if (text.includes('\uFFFD')) {
              try { text = new TextDecoder('gb18030').decode(buf); } catch (e) {}
            }
            rows = parseCsvText(text);
          }
          if (rows.length > 20000) { showToast('行数超过 20000 上限，已拒绝导入', 'error'); return; }

          const fullSample = rows.slice(0, 25).map(r => (r || []).join(',')).join('\n');
          const isAlipayFile = /支付宝|alipay/i.test(fullSample) || /支付宝/i.test(file.name);

          let headerIdx = -1;
          for (let i = 0; i < Math.min(rows.length, 35); i++) {
            const line = (rows[i] || []).map(c => String(c ?? '').trim());
            const joined = line.join(',');
            if (/账单生成时间|起始时间|终止时间|导出时间|总金额|支出总|收入总/.test(joined)) continue;
            const short = c => c.length > 0 && c.length < 20;
            const hasTime = line.some(c => short(c) && /交易时间|创建时间|付款时间|^时间$/.test(c));
            const hasAmt = line.some(c => short(c) && /金额/.test(c));
            const hasThird = line.some(c => short(c) && /收\/支|收支|类型|商品|备注|说明|交易对方|商户|支付方式|收\/付款方式|账户|订单号|单号/.test(c));
            if (hasTime && hasAmt && hasThird) { headerIdx = i; break; }
          }
          if (headerIdx === -1) {
            showToast('未能识别账单表头（需包含时间、金额及收支/对方等列）', 'error');
            return;
          }
          const headers = (rows[headerIdx] || []).map(c => String(c ?? '').trim());
          const findCol = (re) => headers.findIndex(h => re.test(h));
          const isNativeBackup = headers.includes('转入账户') && headers.includes('已报销');
          const stripFormulaPrefix = (s) => String(s ?? '').replace(/^'([\s\uFEFF]*[=+\-@|])/, '$1');
          const colTime = findCol(/交易时间|创建时间|付款时间|^时间$/);
          const colDirExact = findCol(/^收\/?支$|^收支方向$/);
          const colDir = colDirExact >= 0 ? colDirExact : findCol(/^类型$/);
          const colStatus = findCol(/当前状态|交易状态|资金状态/);
          const colAmt = findCol(/金额/);
          const colCat = findCol(/^分类$/);
          const colGoods = findCol(/商品|备注|说明/);
          const colCounterparty = findCol(/交易对方|商户/);
          const colPay = findCol(/支付方式|收\/付款方式|账户/);
          const colTransferTo = findCol(/^转入账户$/);
          const colTrip = findCol(/^出差$/);
          const colReimbursed = findCol(/^已报销$/);
          const colOrder = findCol(/交易单号|交易订单号|订单号|^交易号$/);

          const nextExpenses = state.expenses.slice();
          const seen = new Set();
          nextExpenses.forEach(e => {
            seen.add(importFingerprint(e));
            const mfp = importMinuteFingerprint(e);
            if (mfp) seen.add(mfp);
          });
          let success = 0, skipped = 0, dup = 0, pendingTransfer = 0, partialRefund = 0;
          for (let i = headerIdx + 1; i < rows.length; i++) {
            const r = rows[i];
            if (!r || r.length < 2) continue;
            const rawTime = r[colTime];
            const occurred_at = parseFlexibleTime((typeof rawTime === 'number' || rawTime instanceof Date) ? rawTime : stripFormulaPrefix(rawTime));
            let amount = null;
            const rawAmt = r[colAmt];
            if (typeof rawAmt === 'number') amount = safeAmount(Math.abs(rawAmt));
            else {
              const t = stripFormulaPrefix(rawAmt).replace(/[¥￥,\s]/g, '');
              if (/^[+-]?\d+(?:\.\d+)?$/.test(t)) amount = safeAmount(Math.abs(Number(t)));
            }
            if (!occurred_at || amount === null || amount <= 0) { skipped++; continue; }

            let rec;
            if (isNativeBackup) {
              const rawType = stripFormulaPrefix(colDir >= 0 ? r[colDir] : '').trim();
              let type = 'expense';
              if (rawType === 'income' || /收入/.test(rawType)) type = 'income';
              else if (rawType === 'transfer' || /转账/.test(rawType)) type = 'transfer';
              else if (rawType === 'expense' || /支出/.test(rawType)) type = 'expense';
              else { skipped++; continue; }
              const rawCat = stripFormulaPrefix(colCat >= 0 ? r[colCat] : '').trim();
              const rawAcc = stripFormulaPrefix(colPay >= 0 ? r[colPay] : '').trim();
              const rawTo = stripFormulaPrefix(colTransferTo >= 0 ? r[colTransferTo] : '').trim();
              const rawTrip = stripFormulaPrefix(colTrip >= 0 ? r[colTrip] : '').trim();
              const rawReimb = stripFormulaPrefix(colReimbursed >= 0 ? r[colReimbursed] : '').trim();
              const rawNote = stripFormulaPrefix(colGoods >= 0 ? r[colGoods] : '');
              rec = {
                id: uid(),
                occurred_at,
                type,
                category: rawCat || (type === 'income' ? '收入' : type === 'transfer' ? '转账' : '其他'),
                amount,
                account: rawAcc || '微信',
                transfer_to: type === 'transfer' ? (rawTo || '待核对账户') : '',
                trip: type === 'expense' ? rawTrip : '',
                reimbursed: type === 'expense' && rawTrip !== '' && (rawReimb === '是' || rawReimb.toLowerCase() === 'true' || rawReimb === '1'),
                note: rawNote,
                raw_text: ''
              };
            } else {
              const statusText = colStatus >= 0 ? String(r[colStatus] || '').trim() : '';
              if (/全额退款/.test(statusText)) { skipped++; continue; }
              if (/交易关闭|等待付款|未付款|失败|已撤销/.test(statusText) && !/退款/.test(statusText)) { skipped++; continue; }
              const isPartialRefund = /部分退款/.test(statusText);
              const dirText = colDir >= 0 ? String(r[colDir] || '').trim() : '';
              const isNeutralDir = !dirText || dirText === '/' || /转账|不计收支|中性/.test(dirText);
              const goods = colGoods >= 0 ? String(r[colGoods] || '').trim() : '';
              const party = colCounterparty >= 0 ? String(r[colCounterparty] || '').trim() : '';
              const noteRaw = [party, goods].filter(Boolean).join(' - ').replace(/^\/$/, '');
              let type = 'expense';
              let isRefund = false;
              if (isPartialRefund) {
                if (/收入|收款/.test(dirText)) type = 'income';
                else if (isNeutralDir) type = 'transfer';
                else type = 'expense';
              } else if (/退款/.test(dirText) || /退款/.test(statusText) || (isNeutralDir && /退款/.test(goods))) {
                type = 'income';
                isRefund = true;
              } else if (/支出|付款/.test(dirText)) {
                type = 'expense';
              } else if (/收入|收款/.test(dirText)) {
                type = 'income';
              } else if (isNeutralDir) {
                type = 'transfer';
              }

              const account = normalizeAccount(colPay >= 0 ? r[colPay] : '', isAlipayFile);
              const category = isRefund ? '其他' : guessCategory(noteRaw, type);
              const orderId = colOrder >= 0 ? String(r[colOrder] || '').trim().slice(0, 80) : '';
              const notePrefix = isPartialRefund ? '[部分退款待核对] ' : (type === 'transfer' ? '[待核对转账] ' : '');
              rec = {
                id: uid(),
                occurred_at,
                type,
                category,
                amount,
                account,
                transfer_to: type === 'transfer' ? '待核对账户' : '',
                trip: '',
                reimbursed: false,
                note: notePrefix + (noteRaw || '导入账单'),
                raw_text: orderId ? `单号:${orderId}` : ''
              };
            }
            const cleaned = cleanExpense(rec);
            if (!cleaned) { skipped++; continue; }
            rec = cleaned;
            const fp = importFingerprint(rec);
            const mfp = importMinuteFingerprint(rec);
            if (seen.has(fp) || (isNativeBackup && mfp && seen.has(mfp))) { dup++; continue; }
            seen.add(fp);
            if (mfp) seen.add(mfp);
            if (rec.type === 'transfer' && rec.transfer_to === '待核对账户') pendingTransfer++;
            if (rec.note && rec.note.startsWith('[部分退款待核对] ')) partialRefund++;
            nextExpenses.push(rec);
            success++;
          }
          const next = { ...state, expenses: nextExpenses };
          if (!commitState(next, { silentError: true })) {
            showToast(storageLocked ? '本地存储已开启只读保护，未入账' : '导入保存失败（本地存储可能已满），未入账', 'error');
            return;
          }
          renderAll();
          const box = document.getElementById('import-result-box');
          box.classList.remove('hidden');
          box.textContent = `导入完成：新增 ${success} 条，跳过重复 ${dup} 条，跳过无法解析 ${skipped} 条${pendingTransfer ? `，其中 ${pendingTransfer} 条转账转入账户待核对（已标记「待核对账户」）` : ''}${partialRefund ? `，${partialRefund} 条部分退款金额待核对` : ''}。`;
          showToast(`成功导入 ${success} 条账单${dup ? `，跳过重复 ${dup} 条` : ''}`);
        } catch (err) {
          showToast('解析文件失败，请确认文件格式正确', 'error');
        }
      };
      reader.readAsArrayBuffer(file);
    }

    // =========================================================================
    // 12. 导出 CSV（防公式注入）与 JSON 备份/恢复
    // =========================================================================
    function csvEscapeCell(val) {
      let s = String(val ?? '');
      if (/^[\s\uFEFF]*[=+\-@|]/.test(s)) s = `'${s}`;
      if (/[",\n\r]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
      return s;
    }

    function buildCsv(records) {
      const header = ['时间', '类型', '分类', '金额', '账户', '转入账户', '出差', '已报销', '备注'];
      const lines = [header.join(',')];
      records.forEach(e => {
        const p = toShanghaiParts(e.occurred_at);
        lines.push([
          p ? p.display : e.occurred_at,
          e.type,
          e.category,
          fromCents(centsOf(e.amount)).toFixed(2),
          e.account,
          e.transfer_to || '',
          e.trip || '',
          e.reimbursed ? '是' : '否',
          e.note || ''
        ].map(csvEscapeCell).join(','));
      });
      return '\uFEFF' + lines.join('\r\n');
    }

    function forceDownloadTextFile(filename, content, mime) {
      const blob = new Blob([content], { type: mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      return true;
    }

    async function downloadTextFile(filename, content, mime) {
      const blob = new Blob([content], { type: mime });
      try {
        const file = new File([blob], filename, { type: mime });
        if (navigator.canShare && navigator.canShare({ files: [file] })) {
          await navigator.share({ files: [file], title: filename });
          return true;
        }
      } catch (e) {
        if (e && e.name === 'AbortError') return false;
      }
      return forceDownloadTextFile(filename, content, mime);
    }

    // =========================================================================
    // 13. 记一笔 / 编辑弹窗逻辑（紧凑三段式 + 账户 Chips + 微胶囊）
    // =========================================================================
    let modalCustomAccounts = [];
    let modalCustomAccTarget = 'from';
    let modalIncludePendingAcc = false;

    function getAccountDotColor(acc) {
      if (/微信/.test(acc)) return '#2563EB';
      if (/支付宝/.test(acc)) return '#0284C7';
      if (/银行/.test(acc)) return '#06B6D4';
      if (/现金/.test(acc)) return '#0D9488';
      return '#94A3B8';
    }

    function getModalAccountList(selectedFrom, selectedTo) {
      const list = [...DEFAULT_ACCOUNTS];
      const pushUnique = (name) => {
        const t = String(name || '').trim();
        if (!t || list.includes(t)) return;
        if (t === '待核对账户' && !modalIncludePendingAcc) return;
        list.push(t);
      };
      getAllAccounts().forEach(pushUnique);
      modalCustomAccounts.forEach(pushUnique);
      if (selectedFrom) pushUnique(selectedFrom);
      if (selectedTo) pushUnique(selectedTo);
      return list;
    }

    function renderModalAccountChips(selectedFrom, selectedTo) {
      const fromEl = document.getElementById('m-account');
      const toEl = document.getElementById('m-transfer-to');
      const fromBox = document.getElementById('m-account-chips');
      const toBox = document.getElementById('m-transfer-to-chips');
      if (!fromEl || !toEl || !fromBox || !toBox) return;

      const isTransfer = ui.modalType === 'transfer';
      const list = getModalAccountList(selectedFrom, selectedTo);
      let fromVal = String(selectedFrom || fromEl.value || '微信').trim() || '微信';
      if (!list.includes(fromVal)) fromVal = list[0] || '微信';
      let toVal = String(selectedTo !== undefined ? selectedTo : toEl.value || '').trim();

      if (isTransfer) {
        if (!toVal || toVal === fromVal || !list.includes(toVal)) {
          toVal = list.find(a => a !== fromVal) || '';
        }
      }

      fromEl.value = fromVal;
      toEl.value = isTransfer ? toVal : '';

      const buildChip = (acc, role, active, disabled) => {
        const safe = escapeHtml(acc);
        const dot = getAccountDotColor(acc);
        return `<button type="button" data-acc-role="${role}" data-acc-val="${safe}" class="acc-chip${active ? ' is-active' : ''}${disabled ? ' is-disabled' : ''}"${disabled ? ' disabled' : ''}><span class="acc-dot" style="background:${dot}"></span><span class="truncate">${safe}</span></button>`;
      };

      fromBox.className = 'acc-chips-wrap';
      fromBox.innerHTML = list.map(a => buildChip(a, 'from', a === fromVal, false)).join('')
        + `<button type="button" data-acc-add="from" class="acc-chip is-add">+ 其他</button>`;

      toBox.className = 'acc-chips-wrap';
      toBox.innerHTML = list.map(a => buildChip(a, 'to', a === toVal, a === fromVal)).join('')
        + `<button type="button" data-acc-add="to" class="acc-chip is-add">+ 其他</button>`;
    }

    function formatModalTimePill(localStr) {
      if (!localStr || localStr.length < 16) return '选择时间';
      const now = nowShanghaiParts();
      const ymd = localStr.slice(0, 10);
      const hm = localStr.slice(11, 16);
      if (ymd === now.ymd) return `今天 ${hm}`;
      const yestYmd = toShanghaiParts(new Date(Date.now() - 86400000))?.ymd;
      if (ymd === yestYmd) return `昨天 ${hm}`;
      return `${ymd.slice(5)} ${hm}`;
    }

    function syncModalMetaPills() {
      const timeVal = document.getElementById('m-time').value;
      const timePill = document.getElementById('m-time-pill');
      const now = nowShanghaiParts();
      if (timePill) {
        const isToday = timeVal && timeVal.slice(0, 10) === now.ymd;
        timePill.textContent = `🕒 ${formatModalTimePill(timeVal)}`;
        timePill.classList.toggle('is-active', !isToday);
      }

      const isExpense = ui.modalType === 'expense';
      const tripPill = document.getElementById('m-trip-pill');
      const tripPop = document.getElementById('m-trip-pop');
      const tripVal = document.getElementById('m-trip').value.trim();
      const reimbursed = document.getElementById('m-reimbursed').checked;
      const reimbBtn = document.getElementById('m-reimbursed-btn');

      if (tripPill) {
        tripPill.classList.toggle('hidden', !isExpense);
        if (tripVal) {
          tripPill.classList.add('is-active');
          tripPill.innerHTML = `<span>🧳 ${escapeHtml(tripVal)} · ${reimbursed ? '已报销' : '待报销'}</span><span data-trip-clear="1" class="meta-pill-x" aria-label="清除出差">×</span>`;
        } else {
          tripPill.classList.remove('is-active');
          tripPill.textContent = '🧳 出差';
        }
      }
      if (!isExpense && tripPop) tripPop.classList.add('hidden');
      if (reimbBtn) {
        const showReimb = isExpense && tripVal.length > 0;
        reimbBtn.classList.toggle('hidden', !showReimb);
        reimbBtn.classList.toggle('is-active', reimbursed);
        reimbBtn.textContent = reimbursed ? '✓ 已报销' : '待报销';
      }
      renderModalTripQuickList();
    }

    function renderModalTripQuickList() {
      const box = document.getElementById('m-trip-quick-list');
      if (!box) return;
      const trips = getAllTrips().slice(0, 4);
      if (trips.length === 0) {
        box.classList.add('hidden');
        box.innerHTML = '';
        return;
      }
      const cur = document.getElementById('m-trip').value.trim();
      box.classList.remove('hidden');
      box.innerHTML = trips.map(t => `<button type="button" data-quick-trip="${escapeHtml(t)}" class="meta-pill${t === cur ? ' is-active' : ''}">${escapeHtml(t)}</button>`).join('');
    }

    function setModalType(type, opts = {}) {
      ui.modalType = type;
      document.querySelectorAll('.m-type-btn').forEach(btn => {
        const active = btn.dataset.mtype === type;
        const activeStyle = type === 'expense'
          ? 'bg-rose-500 text-white shadow-pill'
          : type === 'income'
            ? 'bg-emerald-600 text-white shadow-pill'
            : 'bg-gradient-to-r from-[#2563EB] to-[#0EA5E9] text-white shadow-pill';
        btn.className = `m-type-btn py-1.5 rounded-full text-xs font-semibold transition-all cursor-pointer ${active ? activeStyle : 'text-slate-500 hover:text-slate-700'}`;
      });

      const catSel = document.getElementById('m-category');
      const catWrap = document.getElementById('m-category-wrap');
      const cats = type === 'income' ? ['收入'] : type === 'transfer' ? ['转账'] : EXPENSE_CATEGORIES;
      catSel.innerHTML = cats.map(c => `<option value="${c}">${c}</option>`).join('');
      if (catWrap) catWrap.classList.toggle('hidden', type !== 'expense');
      if (!opts.skipRenders) renderModalCategoryGrid(cats, catSel.value || cats[0]);

      document.getElementById('m-account-label').textContent = type === 'transfer' ? '转出' : '账户';
      document.getElementById('m-transfer-to-wrap').classList.toggle('hidden', type !== 'transfer');
      const swapBtn = document.getElementById('m-transfer-swap-btn');
      if (swapBtn) swapBtn.classList.toggle('hidden', type !== 'transfer');

      if (!opts.skipRenders) {
        renderModalAccountChips(document.getElementById('m-account').value, document.getElementById('m-transfer-to').value);
        syncModalMetaPills();
      }
    }

    function renderModalCategoryGrid(cats, selectedCat) {
      const grid = document.getElementById('m-category-grid');
      const catSel = document.getElementById('m-category');
      if (!grid) return;
      const activeCat = cats.includes(selectedCat) ? selectedCat : cats[0];
      if (!Array.from(catSel.options).some(o => o.value === activeCat)) {
        const opt = document.createElement('option');
        opt.value = activeCat;
        opt.textContent = activeCat;
        catSel.appendChild(opt);
      }
      catSel.value = activeCat;
      grid.className = cats.length === 1 ? 'grid grid-cols-1 gap-1.5' : 'grid grid-cols-5 gap-1.5';
      grid.innerHTML = cats.map(c => {
        const meta = getCategoryMeta(c);
        const isAct = c === activeCat;
        const safeCat = escapeHtml(c);
        return `
          <button type="button" data-pick-cat="${safeCat}" class="flex flex-col items-center justify-center gap-1 py-1.5 px-1 rounded-2xl border transition-all active:scale-95 cursor-pointer ${
            isAct
              ? 'bg-sky-500/15 dark:bg-sky-400/20 border-sky-400/70 dark:border-sky-400/50 text-sky-700 dark:text-sky-200 shadow-sm'
              : 'bg-white/55 dark:bg-white/[0.04] border-white/75 dark:border-white/[0.08] text-slate-600 dark:text-slate-300 hover:bg-white/85 dark:hover:bg-white/[0.09]'
          }">
            <span class="w-7 h-7 rounded-xl ${meta.bg} flex items-center justify-center">
              <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none">${meta.svg}</svg>
            </span>
            <span class="text-[11px] font-medium leading-none truncate max-w-full">${safeCat}</span>
          </button>`;
      }).join('');
      grid.querySelectorAll('[data-pick-cat]').forEach(btn => {
        btn.addEventListener('click', () => renderModalCategoryGrid(cats, btn.dataset.pickCat));
      });
    }

    function openExpenseModal(editId = null, presetDate = null) {
      modalTriggerEl = document.activeElement;
      const modal = document.getElementById('expense-modal');
      const delBtn = document.getElementById('m-delete-btn');
      const timePop = document.getElementById('m-time-pop');
      const tripPop = document.getElementById('m-trip-pop');
      const customAccPop = document.getElementById('m-custom-acc-pop');
      if (timePop) timePop.classList.add('hidden');
      if (tripPop) tripPop.classList.add('hidden');
      if (customAccPop) customAccPop.classList.add('hidden');
      modalCustomAccounts = [];
      modalAmountTouched = false;
      modalEditOrigAmount = null;
      const amtEl = document.getElementById('m-amount');

      if (editId) {
        const rec = state.expenses.find(e => e.id === editId);
        if (!rec) { showToast('记录不存在，可能已被删除', 'error'); return; }
        modalIncludePendingAcc = rec.account === PENDING_ACC || rec.transfer_to === PENDING_ACC;
        modalEditOrigAmount = safeAmount(rec.amount);
        document.getElementById('modal-title').textContent = '编辑流水';
        document.getElementById('m-id').value = rec.id;
        document.getElementById('m-account').value = rec.account || '微信';
        document.getElementById('m-transfer-to').value = rec.transfer_to || '';
        setModalType(rec.type, { skipRenders: true });
        if (ui.privacyMode) {
          amtEl.value = '';
          amtEl.required = false;
          amtEl.placeholder = '留空保留原额';
        } else {
          amtEl.value = modalEditOrigAmount ?? '';
          amtEl.required = true;
          amtEl.placeholder = '0.00';
        }
        const baseCats = rec.type === 'income' ? ['收入'] : rec.type === 'transfer' ? ['转账'] : EXPENSE_CATEGORIES;
        const catsForEdit = (rec.category && !baseCats.includes(rec.category)) ? [...baseCats, rec.category] : baseCats;
        renderModalCategoryGrid(catsForEdit, rec.category);
        renderModalAccountChips(rec.account || '微信', rec.transfer_to || '');
        document.getElementById('m-time').value = toShanghaiParts(rec.occurred_at)?.inputLocal || nowShanghaiParts().inputLocal;
        document.getElementById('m-trip').value = rec.trip || '';
        document.getElementById('m-reimbursed').checked = Boolean(rec.reimbursed);
        document.getElementById('m-note').value = rec.note || '';
        delBtn.classList.remove('hidden');
      } else {
        modalIncludePendingAcc = false;
        document.getElementById('modal-title').textContent = '记一笔';
        document.getElementById('m-id').value = '';
        document.getElementById('m-account').value = '微信';
        document.getElementById('m-transfer-to').value = '';
        setModalType('expense', { skipRenders: true });
        amtEl.value = '';
        amtEl.required = true;
        amtEl.placeholder = '0.00';
        renderModalCategoryGrid(EXPENSE_CATEGORIES, EXPENSE_CATEGORIES[0]);
        renderModalAccountChips('微信', '');
        const now = nowShanghaiParts();
        document.getElementById('m-time').value = presetDate ? `${presetDate}T${now.hour}:${now.minute}` : now.inputLocal;
        document.getElementById('m-trip').value = '';
        document.getElementById('m-reimbursed').checked = false;
        document.getElementById('m-note').value = '';
        delBtn.classList.add('hidden');
      }
      syncModalMetaPills();
      modal.classList.remove('hidden');
      document.body.classList.add('modal-open');
      amtEl.type = ui.privacyMode ? 'text' : 'number';
      amtEl.classList.toggle('privacy-mask', ui.privacyMode);
      if (!editId) setTimeout(() => amtEl.focus(), 50);
    }

    function closeExpenseModal() {
      document.getElementById('expense-modal').classList.add('hidden');
      document.body.classList.remove('modal-open');
      // 取消/误触关闭不作废 draftId，允许重新点击「粘贴记账」补记（仅保存成功才登记已消费）
      activeClipDraftId = null;
      if (modalTriggerEl && document.contains(modalTriggerEl) && typeof modalTriggerEl.focus === 'function') {
        modalTriggerEl.focus({ preventScroll: true });
      }
      modalTriggerEl = null;
    }

    function deleteExpenseWithConfirm(id) {
      openConfirm('确定要删除这条流水记录吗？', () => {
        const nextExpenses = state.expenses.filter(e => e.id !== id);
        if (nextExpenses.length === state.expenses.length) {
          showToast('记录不存在', 'error');
          return;
        }
        const next = { ...state, expenses: nextExpenses };
        const ok = commitState(next);
        closeExpenseModal();
        renderAll();
        if (ok) showToast('已删除记录');
      });
    }

    // =========================================================================
    // 14. （已移除演示数据功能，保留章节编号与下方保持一致）
    // =========================================================================

    // =========================================================================
    // 15. 页签切换与全局渲染
    // =========================================================================
    function switchTab(tab) {
      ui.activeTab = tab;
      if (tab === 'balances') ui.calAsOfDirty = false;
      document.querySelectorAll('.tab-panel').forEach(sec => {
        const isCurrent = sec.id === `tab-${tab}`;
        sec.classList.toggle('hidden', !isCurrent);
        sec.classList.remove('tab-enter');
        if (isCurrent) {
          void sec.offsetWidth;
          sec.classList.add('tab-enter');
        }
      });
      document.querySelectorAll('.tab-btn').forEach(btn => {
        const active = btn.dataset.tab === tab;
        btn.className = `tab-btn px-4 py-1.5 rounded-full text-xs transition-all cursor-pointer ${
          active ? 'lg-btn font-semibold text-[#0284C7] dark:text-sky-300' : 'font-medium text-slate-500 hover:text-slate-800 dark:hover:text-slate-200'
        }`;
        if (active) btn.setAttribute('aria-current', 'page');
        else btn.removeAttribute('aria-current');
      });
      let activeIdx = 0;
      document.querySelectorAll('.tab-btn-mobile').forEach((btn, idx) => {
        const active = btn.dataset.tab === tab;
        if (active) activeIdx = idx;
        btn.className = `tab-btn-mobile relative z-10 py-2 flex flex-col items-center justify-center gap-0.5 text-[10px] transition-all active:scale-95 cursor-pointer ${
          active ? 'text-[#0284C7] dark:text-sky-300 font-semibold' : 'text-slate-500/85 dark:text-slate-400 font-medium'
        }`;
        if (active) btn.setAttribute('aria-current', 'page');
        else btn.removeAttribute('aria-current');
        const svg = btn.querySelector('svg');
        if (svg) svg.style.transform = active ? 'scale(1.08) translateY(-0.5px)' : 'scale(1)';
      });
      const lens = document.getElementById('mobile-nav-lens');
      if (lens) lens.style.transform = `translateX(${activeIdx * 100}%)`;
      renderCurrentTab();
    }

    function renderCurrentTab() {
      syncDatalistsAndSelects();
      if (ui.activeTab === 'overview') renderOverview();
      else if (ui.activeTab === 'balances') renderBalances();
      else if (ui.activeTab === 'calendar') renderCalendar();
      else if (ui.activeTab === 'trips') renderTrips();
      else if (ui.activeTab === 'settings') renderSettings();
    }

    function renderAll() {
      renderCurrentTab();
      refreshDrawer();
    }

    // =========================================================================
    // 15.5 全局单实例抽屉（第一期：资产 / 流水快览 / 分类 / 账户）
    // =========================================================================
    let drawerTriggerEl = null;
    let drawerHistoryPushed = false;
    let drawerCloseTimer = null;

    function getDrawerPeriodLabel() {
      if (ui.ovRange === 'month') return ui.ovMonth;
      if (ui.ovRange === 'year') return `${ui.ovYear} 年`;
      return '全部时间';
    }

    function renderDrawerRecordRow(e) {
      const p = toShanghaiParts(e.occurred_at);
      const timeText = p ? p.display : '';
      const meta = getCategoryMeta(e.category);
      const amtClass = ui.privacyMode ? PRIVACY_MUTED_CLS : (e.type === 'expense' ? 'text-rose-600 dark:text-rose-400' : e.type === 'income' ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-500');
      const prefix = e.type === 'expense' ? '-' : e.type === 'income' ? '+' : '⇄';
      const accText = e.type === 'transfer' ? `${escapeHtml(e.account)} → ${escapeHtml(e.transfer_to || '')}` : escapeHtml(e.account);
      return `
        <div data-dr-edit-id="${escapeHtml(e.id)}" role="button" tabindex="0" class="flex items-center justify-between gap-3 px-3.5 py-2.5 hover:bg-white/60 dark:hover:bg-white/[0.06] active:scale-[0.99] transition cursor-pointer">
          <div class="flex items-center gap-2.5 min-w-0">
            <span class="w-8 h-8 rounded-xl ${meta.bg} flex items-center justify-center shrink-0">
              <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none">${meta.svg}</svg>
            </span>
            <div class="min-w-0">
              <p class="text-xs sm:text-sm font-semibold text-slate-900 dark:text-white truncate">${escapeHtml(e.note || e.category)}</p>
              <p class="text-[11px] text-slate-400 mt-0.5 truncate">${escapeHtml(e.category)} · ${accText} · ${timeText}</p>
            </div>
          </div>
          <div class="flex items-center gap-1.5 shrink-0">
            <span class="text-xs sm:text-sm font-bold tabular-nums ${amtClass}">${ui.privacyMode ? '¥****' : `${prefix}${formatMoney(e.amount)}`}</span>
            <button type="button" data-dr-del-id="${escapeHtml(e.id)}" aria-label="删除" class="w-9 h-9 rounded-full text-slate-300 hover:text-rose-500 hover:bg-rose-500/10 flex items-center justify-center transition cursor-pointer">✕</button>
          </div>
        </div>`;
    }

    function renderDrawerContent() {
      const d = ui.drawer;
      if (!d) return;
      const titleEl = document.getElementById('detail-drawer-title');
      const subEl = document.getElementById('detail-drawer-subtitle');
      const bodyEl = document.getElementById('detail-drawer-body');
      const footEl = document.getElementById('detail-drawer-footer');
      if (!titleEl || !bodyEl || !footEl) return;

      if (d.kind === 'assets') {
        const list = computeAccountBalances();
        const totalCents = list.filter(b => b.account !== PENDING_ACC).reduce((s, b) => s + signedCentsOf(b.current), 0);
        titleEl.textContent = '总资产余额';
        subEl.textContent = `共 ${list.length} 个账户 · 实时汇总（不含待核对账户）`;
        const rowsHtml = list.map(b => {
          const isPending = b.account === PENDING_ACC;
          const accent = getAccountAccent(b.account);
          const badgeText = isPending ? '待核对中转 · 不计净资产' : (b.as_of ? '已校准' : '从 0 起算');
          const badgeCls = isPending
            ? 'bg-amber-500/12 text-amber-700 dark:text-amber-300'
            : (b.as_of ? accent.badge : 'bg-slate-100 dark:bg-white/[0.06] text-slate-400');
          return `
            <button type="button" data-dr-account="${escapeHtml(b.account)}" class="w-full text-left flex items-center justify-between gap-3 p-3.5 rounded-2xl bg-white/55 dark:bg-white/[0.04] hover:bg-white/85 dark:hover:bg-white/[0.08] border ${isPending ? 'border-amber-400/25' : 'border-white/75 dark:border-white/[0.08]'} transition active:scale-[0.99] cursor-pointer">
              <div class="min-w-0">
                <div class="flex items-center gap-2">
                  <span class="text-sm font-semibold text-slate-900 dark:text-white truncate">${escapeHtml(b.account)}</span>
                  <span class="text-[10px] font-medium px-2 py-0.5 rounded-full shrink-0 ${badgeCls}">${badgeText}</span>
                </div>
                <p class="text-[11px] text-slate-400 mt-0.5 truncate">基准后变动 ${formatSignedMoney(b.delta)}</p>
              </div>
              <div class="flex items-center gap-1.5 shrink-0">
                <span class="text-sm font-bold tabular-nums ${ui.privacyMode ? PRIVACY_MUTED_CLS : (b.current >= 0 ? 'text-slate-900 dark:text-white' : 'text-rose-600 dark:text-rose-400')}">${formatMoney(b.current)}</span>
                <span class="text-slate-400 text-xs">›</span>
              </div>
            </button>`;
        }).join('');
        bodyEl.innerHTML = `
          <div class="rounded-2xl bg-sky-500/[0.08] border border-sky-400/25 px-4 py-3 flex items-center justify-between gap-2">
            <span class="text-xs font-medium text-sky-700 dark:text-sky-300">全部账户净资产</span>
            <span class="text-lg font-bold tabular-nums ${ui.privacyMode ? PRIVACY_MUTED_CLS : 'gemini-text-grad'}">${formatMoney(fromCents(totalCents))}</span>
          </div>
          <div class="space-y-2">${rowsHtml || '<p class="text-xs text-slate-400 py-8 text-center">暂无账户</p>'}</div>`;
        footEl.innerHTML = `<button type="button" data-dr-action="goto-balances" class="gemini-btn w-full py-2.5 rounded-full text-white text-xs font-semibold cursor-pointer">前往账户余额页 →</button>`;
        return;
      }

      if (d.kind === 'records') {
        const type = d.payload.type || '';
        const category = d.payload.category || '';
        const typeLabel = type === 'expense' ? '支出' : type === 'income' ? '收入' : type === 'transfer' ? '转账' : '流水';
        const periodLabel = getDrawerPeriodLabel();
        const topFiltered = sortByTimeDesc(state.expenses
          .filter(e => matchTopFilter(e, ui.ovRange, ui.ovMonth, ui.ovYear)));
        const rows = topFiltered.filter(e => {
          if (type && e.type !== type) return false;
          if (category && e.category !== category) return false;
          return true;
        });
        const totalC = rows.reduce((s, e) => s + centsOf(e.amount), 0);
        const totalAllTypeC = category
          ? state.expenses.filter(e => {
              if (type && e.type !== type) return false;
              const p = toShanghaiParts(e.occurred_at);
              if (!p) {
                if (ui.ovRange !== 'all') return false;
                if (ui.ovAccount && e.account !== ui.ovAccount && e.transfer_to !== ui.ovAccount) return false;
                return true;
              }
              if (ui.ovRange === 'month' && p.ym !== ui.ovMonth) return false;
              if (ui.ovRange === 'year' && p.year !== ui.ovYear) return false;
              if (ui.ovAccount && e.account !== ui.ovAccount && e.transfer_to !== ui.ovAccount) return false;
              return true;
            }).reduce((s, e) => s + centsOf(e.amount), 0)
          : 0;
        const shareText = category && totalAllTypeC > 0
          ? (ui.privacyMode ? '占比 ***' : `占本期${typeLabel} ${((totalC / totalAllTypeC) * 100).toFixed(1)}%`)
          : '';
        titleEl.textContent = category ? `${category} · ${typeLabel}明细` : `本期${typeLabel}`;
        subEl.textContent = `${periodLabel}${ui.ovAccount ? ` · ${ui.ovAccount}` : ''}${ui.ovCategory ? ` · ${ui.ovCategory}` : ''} · 共 ${rows.length} 笔`;

        const visible = rows.slice(0, d.limit);
        const listHtml = visible.length === 0
          ? `<p class="text-xs text-slate-400 py-10 text-center">当前筛选下暂无${typeLabel}记录</p>`
          : `<div class="rounded-2xl bg-white/55 dark:bg-white/[0.04] border border-white/75 dark:border-white/[0.08] divide-y divide-black/[0.04] dark:divide-white/[0.06] overflow-hidden">${visible.map(renderDrawerRecordRow).join('')}</div>`;
        const moreHtml = rows.length > d.limit
          ? `<button type="button" data-dr-action="load-more" class="lg-btn w-full py-2 rounded-full text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">加载更多（剩余 ${rows.length - d.limit} 条）</button>`
          : '';
        const amtColor = ui.privacyMode ? PRIVACY_MUTED_CLS : (type === 'expense' ? 'text-rose-600 dark:text-rose-400' : type === 'income' ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-600 dark:text-slate-300');
        bodyEl.innerHTML = `
          <div class="rounded-2xl bg-white/60 dark:bg-white/[0.05] border border-white/80 dark:border-white/[0.1] px-4 py-3 flex items-center justify-between gap-2">
            <div class="min-w-0">
              <p class="text-[11px] text-slate-400">${category ? `${escapeHtml(category)}合计` : `本期${typeLabel}合计`}</p>
              <p class="text-xl font-bold tabular-nums ${amtColor} mt-0.5">${formatMoney(fromCents(totalC))}</p>
            </div>
            <div class="text-right text-[11px] text-slate-400 shrink-0">
              <p class="font-semibold text-slate-600 dark:text-slate-200 tabular-nums">${rows.length} 笔</p>
              ${shareText ? `<p class="mt-0.5">${shareText}</p>` : ''}
            </div>
          </div>
          ${listHtml}
          ${moreHtml}`;
        footEl.innerHTML = `<button type="button" data-dr-action="goto-detail" class="${category ? 'lg-btn text-slate-700 dark:text-slate-200' : 'gemini-btn text-white'} w-full py-2.5 rounded-full text-xs font-semibold cursor-pointer">${category ? '筛选主表并定位明细' : '在流水明细中查看全部 →'}</button>`;
        return;
      }

      if (d.kind === 'account') {
        const acc = d.payload.account || '';
        const info = computeAccountBalances().find(b => b.account === acc) || { account: acc, initial_balance: 0, as_of: null, delta: 0, current: 0 };
        const ledger = [];
        const sorted = sortByTimeDesc(state.expenses);
        for (let i = 0; i < sorted.length && ledger.length < 30; i++) {
          const e = sorted[i];
          if (e.type === 'transfer') {
            if (e.account === acc || e.transfer_to === acc) ledger.push(e);
          } else if (e.account === acc) {
            ledger.push(e);
          }
        }
        titleEl.textContent = acc;
        subEl.textContent = info.as_of ? `基准时点 ${toShanghaiParts(info.as_of)?.display || ''} · 近 ${ledger.length} 条变动` : `从 0 起算 · 近 ${ledger.length} 条变动`;
        const listHtml = ledger.length === 0
          ? `<p class="text-xs text-slate-400 py-10 text-center">该账户暂无流水变动</p>`
          : `<div class="rounded-2xl bg-white/55 dark:bg-white/[0.04] border border-white/75 dark:border-white/[0.08] divide-y divide-black/[0.04] dark:divide-white/[0.06] overflow-hidden">${ledger.map(renderDrawerRecordRow).join('')}</div>`;
        bodyEl.innerHTML = `
          <div class="rounded-2xl bg-white/60 dark:bg-white/[0.05] border border-white/80 dark:border-white/[0.1] p-4 space-y-3">
            <div class="flex items-baseline justify-between gap-2">
              <span class="text-xs text-slate-500">当前余额</span>
              <span class="text-xl font-bold tabular-nums ${ui.privacyMode ? PRIVACY_MUTED_CLS : (info.current >= 0 ? 'text-slate-900 dark:text-white' : 'text-rose-600 dark:text-rose-400')}">${formatMoney(info.current)}</span>
            </div>
            <div class="grid grid-cols-2 gap-2 pt-2 border-t border-black/[0.05] dark:border-white/[0.08] text-xs">
              <div>
                <p class="text-[11px] text-slate-400">基准余额</p>
                <p class="font-semibold tabular-nums mt-0.5 ${ui.privacyMode ? PRIVACY_MUTED_CLS : ''}">${formatMoney(info.initial_balance)}</p>
              </div>
              <div class="text-right">
                <p class="text-[11px] text-slate-400">基准后变动</p>
                <p class="font-semibold tabular-nums mt-0.5 ${ui.privacyMode ? PRIVACY_MUTED_CLS : (info.delta >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400')}">${formatSignedMoney(info.delta)}</p>
              </div>
            </div>
          </div>
          ${listHtml}`;
        const canDeleteAcc = !DEFAULT_ACCOUNTS.includes(acc) && acc !== PENDING_ACC;
        footEl.innerHTML = canDeleteAcc
          ? `<div class="grid grid-cols-2 gap-2">
              <button type="button" data-dr-action="calibrate-account" class="gemini-btn w-full h-10 rounded-full text-white text-xs font-semibold cursor-pointer">校准此账户余额</button>
              <button type="button" data-dr-action="delete-account" class="lg-btn-danger w-full h-10 rounded-full text-xs font-semibold cursor-pointer">删除账户</button>
            </div>`
          : `<button type="button" data-dr-action="calibrate-account" class="gemini-btn w-full py-2.5 rounded-full text-white text-xs font-semibold cursor-pointer">校准此账户余额</button>`;
        return;
      }

      if (d.kind === 'today') {
        const now = nowShanghaiParts();
        const rows = sortByTimeDesc(state.expenses
          .filter(e => toShanghaiParts(e.occurred_at)?.ymd === now.ymd));
        const expC = rows.filter(e => e.type === 'expense').reduce((s, e) => s + centsOf(e.amount), 0);
        const incC = rows.filter(e => e.type === 'income').reduce((s, e) => s + centsOf(e.amount), 0);
        titleEl.textContent = '今日账单';
        subEl.textContent = `${now.ymd} · 共 ${rows.length} 笔`;
        const visible = rows.slice(0, d.limit);
        const listHtml = visible.length === 0
          ? `<p class="text-xs text-slate-400 py-10 text-center">今天还没有记账记录</p>`
          : `<div class="rounded-2xl bg-white/55 dark:bg-white/[0.04] border border-white/75 dark:border-white/[0.08] divide-y divide-black/[0.04] dark:divide-white/[0.06] overflow-hidden">${visible.map(renderDrawerRecordRow).join('')}</div>`;
        const moreHtml = rows.length > d.limit
          ? `<button type="button" data-dr-action="load-more" class="lg-btn w-full py-2 rounded-full text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">加载更多（剩余 ${rows.length - d.limit} 条）</button>`
          : '';
        bodyEl.innerHTML = `
          <div class="grid grid-cols-2 gap-2.5">
            <div class="rounded-2xl bg-white/60 dark:bg-white/[0.05] border border-white/80 dark:border-white/[0.1] p-3.5">
              <p class="text-[11px] text-slate-400">今日支出</p>
              <p class="text-lg font-bold tabular-nums mt-0.5 ${ui.privacyMode ? PRIVACY_MUTED_CLS : 'text-rose-600 dark:text-rose-400'}">${formatMoney(fromCents(expC))}</p>
            </div>
            <div class="rounded-2xl bg-white/60 dark:bg-white/[0.05] border border-white/80 dark:border-white/[0.1] p-3.5">
              <p class="text-[11px] text-slate-400">今日收入</p>
              <p class="text-lg font-bold tabular-nums mt-0.5 ${ui.privacyMode ? PRIVACY_MUTED_CLS : 'text-emerald-600 dark:text-emerald-400'}">${formatMoney(fromCents(incC))}</p>
            </div>
          </div>
          ${listHtml}
          ${moreHtml}`;
        footEl.innerHTML = `<button type="button" data-dr-action="add-today" class="gemini-btn w-full py-2.5 rounded-full text-white text-xs font-semibold cursor-pointer">+ 记一笔（预填今日）</button>`;
        return;
      }

      if (d.kind === 'net') {
        const filtered = state.expenses.filter(e => matchTopFilter(e, ui.ovRange, ui.ovMonth, ui.ovYear));
        let expC = 0, incC = 0;
        const catMap = new Map();
        filtered.forEach(e => {
          const c = centsOf(e.amount);
          if (e.type === 'expense') {
            expC += c;
            const cat = typeof e.category === 'string' && e.category ? e.category : '其他';
            catMap.set(cat, (catMap.get(cat) || 0) + c);
          } else if (e.type === 'income') incC += c;
        });
        const netC = incC - expC;
        const top3 = Array.from(catMap.entries()).sort((a, b) => b[1] - a[1]).slice(0, 3);
        titleEl.textContent = '本期收支结余';
        subEl.textContent = `${getDrawerPeriodLabel()}${ui.ovAccount ? ` · ${ui.ovAccount}` : ''}`;
        const top3Html = top3.length === 0
          ? `<p class="text-xs text-slate-400 py-6 text-center">本期暂无支出分类</p>`
          : top3.map(([cat, c], idx) => {
            const pct = expC > 0 ? (c / expC) * 100 : 0;
            const color = CHART_COLORS[idx % CHART_COLORS.length];
            return `
              <div class="space-y-1.5">
                <div class="flex items-center justify-between text-xs">
                  <span class="font-semibold">${escapeHtml(cat)}</span>
                  <span class="tabular-nums text-slate-500">${formatMoney(fromCents(c))} · ${ui.privacyMode ? '***' : pct.toFixed(1) + '%'}</span>
                </div>
                <div class="h-1.5 rounded-full bg-slate-200/70 dark:bg-white/[0.07] overflow-hidden">
                  <div class="h-full rounded-full" style="width:${ui.privacyMode ? 0 : Math.min(100, pct)}%;background:${color}"></div>
                </div>
              </div>`;
          }).join('');
        bodyEl.innerHTML = `
          <div class="rounded-2xl bg-white/60 dark:bg-white/[0.05] border border-white/80 dark:border-white/[0.1] p-4 space-y-3">
            <div class="flex items-baseline justify-between gap-2">
              <span class="text-xs text-slate-500">收支结余</span>
              <span class="text-xl font-bold tabular-nums ${ui.privacyMode ? PRIVACY_MUTED_CLS : (netC >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400')}">${ui.privacyMode ? '¥****' : `${netC >= 0 ? '+' : '-'}${formatMoney(Math.abs(fromCents(netC)))}`}</span>
            </div>
            <div class="grid grid-cols-2 gap-2 pt-2 border-t border-black/[0.05] dark:border-white/[0.08] text-xs">
              <div><p class="text-[11px] text-slate-400">本期收入</p><p class="font-semibold tabular-nums mt-0.5 ${ui.privacyMode ? PRIVACY_MUTED_CLS : 'text-emerald-600 dark:text-emerald-400'}">${formatMoney(fromCents(incC))}</p></div>
              <div class="text-right"><p class="text-[11px] text-slate-400">本期支出</p><p class="font-semibold tabular-nums mt-0.5 ${ui.privacyMode ? PRIVACY_MUTED_CLS : 'text-rose-600 dark:text-rose-400'}">${formatMoney(fromCents(expC))}</p></div>
            </div>
          </div>
          <div class="rounded-2xl bg-white/55 dark:bg-white/[0.04] border border-white/75 dark:border-white/[0.08] p-4 space-y-3">
            <p class="text-xs font-semibold text-slate-600 dark:text-slate-300">Top 3 支出分类占比</p>
            ${top3Html}
          </div>`;
        footEl.innerHTML = `<button type="button" data-dr-action="goto-detail" class="gemini-btn w-full py-2.5 rounded-full text-white text-xs font-semibold cursor-pointer">在流水明细中查看全部 →</button>`;
        return;
      }

      if (d.kind === 'mom') {
        const prevKey = getPreviousPeriod(ui.ovRange, ui.ovMonth, ui.ovYear);
        const curLabel = getDrawerPeriodLabel();
        titleEl.textContent = '支出环比对比';
        subEl.textContent = prevKey ? `${prevKey} vs ${curLabel}` : '「全部」范围无上期对比';
        if (!prevKey) {
          bodyEl.innerHTML = `<p class="text-xs text-slate-400 py-10 text-center">当前为「全部」时间范围，请切换至按月或按年查看环比对比。</p>`;
          footEl.innerHTML = `<button type="button" data-dr-action="close" class="lg-btn w-full py-2.5 rounded-full text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">关闭</button>`;
          return;
        }
        const curExp = state.expenses.filter(e => e.type === 'expense' && matchTopFilter(e, ui.ovRange, ui.ovMonth, ui.ovYear));
        const prevExp = state.expenses.filter(e => e.type === 'expense' && matchTopFilter(e, ui.ovRange, prevKey, prevKey));
        const curC = curExp.reduce((s, e) => s + centsOf(e.amount), 0);
        const prevC = prevExp.reduce((s, e) => s + centsOf(e.amount), 0);
        const diffC = curC - prevC;
        const pctText = prevC > 0 ? (ui.privacyMode ? '***' : `${diffC >= 0 ? '+' : ''}${((diffC / prevC) * 100).toFixed(1)}%`) : '—';
        const curMap = new Map();
        const prevMap = new Map();
        curExp.forEach(e => { const c = e.category || '其他'; curMap.set(c, (curMap.get(c) || 0) + centsOf(e.amount)); });
        prevExp.forEach(e => { const c = e.category || '其他'; prevMap.set(c, (prevMap.get(c) || 0) + centsOf(e.amount)); });
        const allCats = new Set([...curMap.keys(), ...prevMap.keys()]);
        const growth = Array.from(allCats).map(cat => ({
          cat, cur: curMap.get(cat) || 0, prev: prevMap.get(cat) || 0, delta: (curMap.get(cat) || 0) - (prevMap.get(cat) || 0)
        })).filter(x => x.delta > 0).sort((a, b) => b.delta - a.delta).slice(0, 3);
        const growthHtml = ui.privacyMode
          ? `<p class="text-xs text-slate-400 py-6 text-center">隐私模式下已隐藏增长分类与变动额</p>`
          : (growth.length === 0
            ? `<p class="text-xs text-slate-400 py-6 text-center">暂无较上期增长的分类</p>`
            : growth.map(g => `
              <div class="flex items-center justify-between gap-2 p-2.5 rounded-xl bg-slate-100/60 dark:bg-white/[0.04] text-xs">
                <div class="min-w-0">
                  <p class="font-semibold truncate">${escapeHtml(g.cat)}</p>
                  <p class="text-[11px] text-slate-400 tabular-nums mt-0.5">${formatMoney(fromCents(g.prev))} → ${formatMoney(fromCents(g.cur))}</p>
                </div>
                <span class="font-bold text-rose-600 dark:text-rose-400 tabular-nums shrink-0">+${formatMoney(fromCents(g.delta))}</span>
              </div>`).join(''));
        bodyEl.innerHTML = `
          <div class="grid grid-cols-2 gap-2.5">
            <div class="rounded-2xl bg-white/60 dark:bg-white/[0.05] border border-white/80 dark:border-white/[0.1] p-3.5">
              <p class="text-[11px] text-slate-400">上期（${escapeHtml(prevKey)}）</p>
              <p class="text-base font-bold tabular-nums mt-1">${formatMoney(fromCents(prevC))}</p>
            </div>
            <div class="rounded-2xl bg-white/60 dark:bg-white/[0.05] border border-white/80 dark:border-white/[0.1] p-3.5">
              <p class="text-[11px] text-slate-400">本期（${escapeHtml(curLabel)}）</p>
              <p class="text-base font-bold tabular-nums mt-1">${formatMoney(fromCents(curC))}</p>
            </div>
          </div>
          <div class="rounded-2xl bg-sky-500/[0.08] border border-sky-400/25 px-4 py-3 flex items-center justify-between text-xs">
            <span class="text-slate-600 dark:text-slate-300 font-medium">环比变动</span>
            <span class="font-bold tabular-nums ${ui.privacyMode ? PRIVACY_MUTED_CLS : (diffC > 0 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400')}">${ui.privacyMode ? '¥****' : `${diffC >= 0 ? '+' : '-'}${formatMoney(Math.abs(fromCents(diffC)))}`}（${pctText}）</span>
          </div>
          <div class="rounded-2xl bg-white/55 dark:bg-white/[0.04] border border-white/75 dark:border-white/[0.08] p-4 space-y-2.5">
            <p class="text-xs font-semibold text-slate-600 dark:text-slate-300">增长最快 Top 3 分类</p>
            ${growthHtml}
          </div>`;
        footEl.innerHTML = `<button type="button" data-dr-action="close" class="lg-btn w-full py-2.5 rounded-full text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">关闭</button>`;
        return;
      }

      if (d.kind === 'daily-allowance') {
        const now = nowShanghaiParts();
        const totalBudget = state.budgets.find(b => b.category === '__TOTAL__');
        const monthExpenses = state.expenses.filter(e => e.type === 'expense' && toShanghaiParts(e.occurred_at)?.ym === now.ym);
        const usedC = monthExpenses.reduce((s, e) => s + centsOf(e.amount), 0);
        const todayC = monthExpenses.filter(e => toShanghaiParts(e.occurred_at)?.ymd === now.ymd).reduce((s, e) => s + centsOf(e.amount), 0);
        const limitC = totalBudget ? centsOf(totalBudget.monthly_limit) : 0;
        const remainC = limitC - usedC;
        const daysInMonth = new Date(Number(now.year), Number(now.month), 0).getDate();
        const remainDays = Math.max(1, daysInMonth - Number(now.day) + 1);
        const daily = Math.max(0, fromCents(remainC) / remainDays);
        const top5 = [...monthExpenses].sort((a, b) => centsOf(b.amount) - centsOf(a.amount)).slice(0, 5);
        titleEl.textContent = '每日可用额度';
        subEl.textContent = `${now.ym} · 剩余 ${remainDays} 天`;
        const listHtml = ui.privacyMode
          ? `<p class="text-xs text-slate-400 py-8 text-center">隐私模式下已隐藏本月前 5 大额支出</p>`
          : (top5.length === 0
            ? `<p class="text-xs text-slate-400 py-8 text-center">本月暂无支出</p>`
            : `<div class="rounded-2xl bg-white/55 dark:bg-white/[0.04] border border-white/75 dark:border-white/[0.08] divide-y divide-black/[0.04] dark:divide-white/[0.06] overflow-hidden">${top5.map(renderDrawerRecordRow).join('')}</div>`);
        bodyEl.innerHTML = `
          <div class="rounded-2xl bg-white/60 dark:bg-white/[0.05] border border-white/80 dark:border-white/[0.1] p-4 grid grid-cols-2 gap-3 text-xs">
            <div><p class="text-[11px] text-slate-400">月度总预算</p><p class="font-bold tabular-nums mt-0.5 ${ui.privacyMode ? PRIVACY_MUTED_CLS : ''}">${formatMoney(fromCents(limitC))}</p></div>
            <div class="text-right"><p class="text-[11px] text-slate-400">每日可用</p><p class="font-bold tabular-nums mt-0.5 ${ui.privacyMode ? PRIVACY_MUTED_CLS : 'text-sky-600 dark:text-sky-300'}">${formatMoney(daily)}</p></div>
            <div><p class="text-[11px] text-slate-400">今日已花</p><p class="font-semibold tabular-nums mt-0.5 ${ui.privacyMode ? PRIVACY_MUTED_CLS : 'text-rose-600 dark:text-rose-400'}">${formatMoney(fromCents(todayC))}</p></div>
            <div class="text-right"><p class="text-[11px] text-slate-400">预算剩余</p><p class="font-semibold tabular-nums mt-0.5 ${ui.privacyMode ? PRIVACY_MUTED_CLS : (remainC >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400')}">${formatMoney(fromCents(remainC))}</p></div>
          </div>
          <p class="text-xs font-semibold text-slate-600 dark:text-slate-300 pt-1">本月前 5 大额支出</p>
          ${listHtml}`;
        footEl.innerHTML = `<button type="button" data-dr-action="goto-settings" class="gemini-btn w-full py-2.5 rounded-full text-white text-xs font-semibold cursor-pointer">管理预算 →</button>`;
        return;
      }

      if (d.kind === 'budget') {
        const now = nowShanghaiParts();
        const cat = d.payload.category || '__TOTAL__';
        const isTotal = cat === '__TOTAL__';
        const budget = state.budgets.find(b => b.category === cat);
        const rows = sortByTimeDesc(state.expenses
          .filter(e => e.type === 'expense' && toShanghaiParts(e.occurred_at)?.ym === now.ym && (isTotal || e.category === cat)));
        const usedC = rows.reduce((s, e) => s + centsOf(e.amount), 0);
        const limitC = budget ? centsOf(budget.monthly_limit) : 0;
        const remainC = limitC - usedC;
        const daysInMonth = new Date(Number(now.year), Number(now.month), 0).getDate();
        const remainDays = Math.max(1, daysInMonth - Number(now.day) + 1);
        const daily = Math.max(0, fromCents(remainC) / remainDays);
        titleEl.textContent = isTotal ? '月度总预算明细' : `${cat} · 预算明细`;
        subEl.textContent = `${now.ym} · 剩余 ${remainDays} 天 · 共 ${rows.length} 笔`;
        const visible = rows.slice(0, d.limit);
        const listHtml = visible.length === 0
          ? `<p class="text-xs text-slate-400 py-8 text-center">本月暂无该项支出</p>`
          : `<div class="rounded-2xl bg-white/55 dark:bg-white/[0.04] border border-white/75 dark:border-white/[0.08] divide-y divide-black/[0.04] dark:divide-white/[0.06] overflow-hidden">${visible.map(renderDrawerRecordRow).join('')}</div>`;
        const moreHtml = rows.length > d.limit
          ? `<button type="button" data-dr-action="load-more" class="lg-btn w-full py-2 rounded-full text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">加载更多（剩余 ${rows.length - d.limit} 条）</button>`
          : '';
        bodyEl.innerHTML = `
          <div class="rounded-2xl bg-white/60 dark:bg-white/[0.05] border border-white/80 dark:border-white/[0.1] p-4 grid grid-cols-2 gap-3 text-xs">
            <div><p class="text-[11px] text-slate-400">已用 / 限额</p><p class="font-bold tabular-nums mt-0.5 ${ui.privacyMode ? PRIVACY_MUTED_CLS : ''}">${formatMoney(fromCents(usedC))} / ${formatMoney(fromCents(limitC))}</p></div>
            <div class="text-right"><p class="text-[11px] text-slate-400">日均可用</p><p class="font-bold tabular-nums mt-0.5 ${ui.privacyMode ? PRIVACY_MUTED_CLS : 'text-sky-600 dark:text-sky-300'}">${formatMoney(daily)}</p></div>
            <div class="col-span-2 pt-2 border-t border-black/[0.05] dark:border-white/[0.08] flex items-center justify-between">
              <span class="text-slate-500">${ui.privacyMode ? '预算状态' : (remainC >= 0 ? '预算剩余' : '已超支')}</span>
              <span class="font-bold tabular-nums ${ui.privacyMode ? PRIVACY_MUTED_CLS : (remainC >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400')}">${ui.privacyMode ? '已隐藏' : formatMoney(Math.abs(fromCents(remainC)))}</span>
            </div>
          </div>
          ${listHtml}
          ${moreHtml}`;
        footEl.innerHTML = `<button type="button" data-dr-action="goto-settings" class="gemini-btn w-full py-2.5 rounded-full text-white text-xs font-semibold cursor-pointer">管理预算 →</button>`;
        return;
      }

      if (d.kind === 'account-period') {
        const acc = d.payload.account || '';
        const balInfo = computeAccountBalances().find(b => b.account === acc) || { current: 0 };
        const rows = sortByTimeDesc(state.expenses
          .filter(e => matchTopFilter(e, ui.ovRange, ui.ovMonth, ui.ovYear) && (e.account === acc || e.transfer_to === acc)));
        let expC = 0, incC = 0, tinC = 0, toutC = 0;
        rows.forEach(e => {
          const c = centsOf(e.amount);
          if (e.type === 'expense' && e.account === acc) expC += c;
          else if (e.type === 'income' && e.account === acc) incC += c;
          else if (e.type === 'transfer') {
            if (e.account === acc) toutC += c;
            if (e.transfer_to === acc) tinC += c;
          }
        });
        titleEl.textContent = `${acc} · 本期收支`;
        subEl.textContent = `${getDrawerPeriodLabel()} · 共 ${rows.length} 笔`;
        const visible = rows.slice(0, d.limit);
        const listHtml = visible.length === 0
          ? `<p class="text-xs text-slate-400 py-8 text-center">本期该账户暂无流水</p>`
          : `<div class="rounded-2xl bg-white/55 dark:bg-white/[0.04] border border-white/75 dark:border-white/[0.08] divide-y divide-black/[0.04] dark:divide-white/[0.06] overflow-hidden">${visible.map(renderDrawerRecordRow).join('')}</div>`;
        const moreHtml = rows.length > d.limit
          ? `<button type="button" data-dr-action="load-more" class="lg-btn w-full py-2 rounded-full text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">加载更多（剩余 ${rows.length - d.limit} 条）</button>`
          : '';
        bodyEl.innerHTML = `
          <div class="rounded-2xl bg-white/60 dark:bg-white/[0.05] border border-white/80 dark:border-white/[0.1] p-4 space-y-2.5 text-xs">
            <div class="flex items-baseline justify-between"><span class="text-slate-500">当前余额</span><span class="text-lg font-bold tabular-nums ${ui.privacyMode ? PRIVACY_MUTED_CLS : ''}">${formatMoney(balInfo.current)}</span></div>
            <div class="grid grid-cols-2 gap-2 pt-2 border-t border-black/[0.05] dark:border-white/[0.08]">
              <div><p class="text-[11px] text-slate-400">本期支出</p><p class="font-semibold tabular-nums mt-0.5 ${ui.privacyMode ? PRIVACY_MUTED_CLS : 'text-rose-600 dark:text-rose-400'}">${formatSignedMoney(fromCents(expC), '-')}</p></div>
              <div class="text-right"><p class="text-[11px] text-slate-400">本期收入</p><p class="font-semibold tabular-nums mt-0.5 ${ui.privacyMode ? PRIVACY_MUTED_CLS : 'text-emerald-600 dark:text-emerald-400'}">${formatSignedMoney(fromCents(incC), '+')}</p></div>
              ${(tinC || toutC) ? `<div class="col-span-2 text-[11px] text-slate-400 tabular-nums">转入 ${formatSignedMoney(fromCents(tinC), '+')} · 转出 ${formatSignedMoney(fromCents(toutC), '-')}</div>` : ''}
            </div>
          </div>
          ${listHtml}
          ${moreHtml}`;
        footEl.innerHTML = `<button type="button" data-dr-action="calibrate-account" class="gemini-btn w-full py-2.5 rounded-full text-white text-xs font-semibold cursor-pointer">去账户余额页校准</button>`;
        return;
      }

      if (d.kind === 'day') {
        const ymd = d.payload.ymd || nowShanghaiParts().ymd;
        const rows = sortByTimeDesc(state.expenses
          .filter(e => toShanghaiParts(e.occurred_at)?.ymd === ymd));
        const expC = rows.filter(e => e.type === 'expense').reduce((s, e) => s + centsOf(e.amount), 0);
        const incC = rows.filter(e => e.type === 'income').reduce((s, e) => s + centsOf(e.amount), 0);
        titleEl.textContent = `${ymd} 账单`;
        subEl.textContent = `共 ${rows.length} 笔 · 支 ${formatMoney(fromCents(expC))} · 收 ${formatMoney(fromCents(incC))}`;
        const visible = rows.slice(0, d.limit);
        const listHtml = visible.length === 0
          ? `<p class="text-xs text-slate-400 py-10 text-center">这一天还没有记账记录</p>`
          : `<div class="rounded-2xl bg-white/55 dark:bg-white/[0.04] border border-white/75 dark:border-white/[0.08] divide-y divide-black/[0.04] dark:divide-white/[0.06] overflow-hidden">${visible.map(renderDrawerRecordRow).join('')}</div>`;
        const moreHtml = rows.length > d.limit
          ? `<button type="button" data-dr-action="load-more" class="lg-btn w-full py-2 rounded-full text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">加载更多（剩余 ${rows.length - d.limit} 条）</button>`
          : '';
        bodyEl.innerHTML = `${listHtml}${moreHtml}`;
        footEl.innerHTML = `<button type="button" data-dr-action="add-day" class="gemini-btn w-full py-2.5 rounded-full text-white text-xs font-semibold cursor-pointer">+ 补记当日</button>`;
        return;
      }

      if (d.kind === 'trip') {
        const trip = d.payload.trip || '';
        const rows = sortByTimeDesc(state.expenses
          .filter(e => e.type === 'expense' && typeof e.trip === 'string' && e.trip.trim() === trip));
        const totalC = rows.reduce((s, e) => s + centsOf(e.amount), 0);
        const doneC = rows.filter(e => e.reimbursed).reduce((s, e) => s + centsOf(e.amount), 0);
        const pendingC = totalC - doneC;
        titleEl.textContent = trip;
        subEl.textContent = `出差报销明细 · 共 ${rows.length} 笔`;
        const visible = rows.slice(0, d.limit);
        const listHtml = visible.length === 0
          ? `<p class="text-xs text-slate-400 py-10 text-center">暂无该出差支出</p>`
          : `<div class="rounded-2xl bg-white/55 dark:bg-white/[0.04] border border-white/75 dark:border-white/[0.08] divide-y divide-black/[0.04] dark:divide-white/[0.06] overflow-hidden">${visible.map(renderDrawerRecordRow).join('')}</div>`;
        const moreHtml = rows.length > d.limit
          ? `<button type="button" data-dr-action="load-more" class="lg-btn w-full py-2 rounded-full text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">加载更多（剩余 ${rows.length - d.limit} 条）</button>`
          : '';
        bodyEl.innerHTML = `
          <div class="grid grid-cols-3 gap-2 text-center text-xs">
            <div class="rounded-2xl bg-white/60 dark:bg-white/[0.05] border border-white/80 dark:border-white/[0.1] p-3"><p class="text-[10px] text-slate-400">总支出</p><p class="font-bold tabular-nums mt-0.5 ${ui.privacyMode ? PRIVACY_MUTED_CLS : 'text-rose-600 dark:text-rose-400'}">${formatMoney(fromCents(totalC))}</p></div>
            <div class="rounded-2xl bg-white/60 dark:bg-white/[0.05] border border-amber-400/25 p-3"><p class="text-[10px] text-amber-600 dark:text-amber-300">待报销</p><p class="font-bold tabular-nums mt-0.5 ${ui.privacyMode ? PRIVACY_MUTED_CLS : 'text-amber-600 dark:text-amber-400'}">${formatMoney(fromCents(pendingC))}</p></div>
            <div class="rounded-2xl bg-white/60 dark:bg-white/[0.05] border border-emerald-400/25 p-3"><p class="text-[10px] text-emerald-600 dark:text-emerald-300">已报销</p><p class="font-bold tabular-nums mt-0.5 ${ui.privacyMode ? PRIVACY_MUTED_CLS : 'text-emerald-600 dark:text-emerald-400'}">${formatMoney(fromCents(doneC))}</p></div>
          </div>
          ${listHtml}
          ${moreHtml}`;
        footEl.innerHTML = `
          <div class="grid grid-cols-2 gap-2">
            <button type="button" data-dr-action="trip-all-done" class="gemini-btn py-2.5 rounded-full text-white text-xs font-semibold cursor-pointer">全部已报销</button>
            <button type="button" data-dr-action="trip-all-undo" class="lg-btn py-2.5 rounded-full text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">全部取消</button>
          </div>`;
      }
    }

    function refreshDrawer() {
      if (!ui.drawer) return;
      renderDrawerContent();
    }

    function openDrawer(kind, payload = {}, triggerEl = null) {
      const mask = document.getElementById('detail-drawer-mask');
      const panel = document.getElementById('detail-drawer');
      if (!mask || !panel) return;
      if (!ui.drawer) drawerTriggerEl = triggerEl || document.activeElement;
      if (drawerCloseTimer) { clearTimeout(drawerCloseTimer); drawerCloseTimer = null; }
      ui.drawer = { kind, payload, limit: 50 };
      renderDrawerContent();
      panel.style.transform = '';
      mask.classList.remove('hidden');
      panel.classList.remove('hidden');
      void panel.offsetWidth;
      mask.classList.add('is-open');
      panel.classList.add('is-open');
      document.body.classList.add('drawer-open');
      const bodyEl = document.getElementById('detail-drawer-body');
      if (bodyEl) bodyEl.scrollTop = 0;
      if (!drawerHistoryPushed && window.history && window.history.pushState) {
        window.history.pushState({ pbDrawer: true }, '');
        drawerHistoryPushed = true;
      }
      const closeBtn = document.getElementById('detail-drawer-close');
      if (closeBtn) closeBtn.focus({ preventScroll: true });
    }

    function closeDrawer(fromPopState = false) {
      if (!ui.drawer) return;
      const mask = document.getElementById('detail-drawer-mask');
      const panel = document.getElementById('detail-drawer');
      ui.drawer = null;
      if (mask) mask.classList.remove('is-open');
      if (panel) {
        panel.classList.remove('is-open', 'is-dragging');
        panel.style.transform = '';
      }
      document.body.classList.remove('drawer-open');
      if (drawerCloseTimer) clearTimeout(drawerCloseTimer);
      drawerCloseTimer = setTimeout(() => {
        drawerCloseTimer = null;
        if (!ui.drawer) {
          if (mask) mask.classList.add('hidden');
          if (panel) panel.classList.add('hidden');
        }
      }, 200);
      if (drawerTriggerEl && document.contains(drawerTriggerEl) && typeof drawerTriggerEl.focus === 'function') {
        drawerTriggerEl.focus({ preventScroll: true });
      }
      drawerTriggerEl = null;
      if (fromPopState) {
        drawerHistoryPushed = false;
      } else if (drawerHistoryPushed && window.history && window.history.state && window.history.state.pbDrawer) {
        drawerHistoryPushed = false;
        drawerIgnoringNextPop += 1;
        window.history.back();
      } else {
        drawerHistoryPushed = false;
      }
    }

    function bindDrawerEvents() {
      const mask = document.getElementById('detail-drawer-mask');
      const panel = document.getElementById('detail-drawer');
      const handle = document.getElementById('detail-drawer-handle');
      const bodyEl = document.getElementById('detail-drawer-body');
      const footEl = document.getElementById('detail-drawer-footer');
      const closeBtn = document.getElementById('detail-drawer-close');
      if (!mask || !panel || !bodyEl || !footEl) return;

      mask.addEventListener('click', () => closeDrawer(false));
      if (closeBtn) closeBtn.addEventListener('click', () => closeDrawer(false));

      window.addEventListener('popstate', () => {
        if (drawerIgnoringNextPop > 0) {
          drawerIgnoringNextPop -= 1;
          return;
        }
        const expenseEl = document.getElementById('expense-modal');
        if (expenseEl && !expenseEl.classList.contains('hidden')) {
          closeExpenseModal();
          if (ui.drawer && window.history && window.history.pushState) {
            window.history.pushState({ pbDrawer: true }, '');
            drawerHistoryPushed = true;
          }
          return;
        }
        if (ui.drawer) closeDrawer(true);
      });

      // 首页静态卡片点击/键盘统一分发（抽屉 + 跳转）
      const handleDrawerTrigger = (el) => {
        const key = el.dataset.drawer;
        if (key === 'assets') openDrawer('assets', {}, el);
        else if (key === 'records-expense') openDrawer('records', { type: 'expense' }, el);
        else if (key === 'records-income') openDrawer('records', { type: 'income' }, el);
        else if (key === 'records-transfer') openDrawer('records', { type: 'transfer' }, el);
        else if (key === 'today') openDrawer('today', {}, el);
        else if (key === 'net') openDrawer('net', {}, el);
        else if (key === 'mom') openDrawer('mom', {}, el);
        else if (key === 'daily-allowance') openDrawer('daily-allowance', {}, el);
      };
      document.querySelectorAll('[data-drawer]').forEach(el => {
        el.addEventListener('click', (ev) => { ev.stopPropagation(); handleDrawerTrigger(el); });
        el.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); ev.stopPropagation(); handleDrawerTrigger(el); }
        });
      });

      const handleJumpTrigger = (el) => {
        const key = el.dataset.jump;
        if (key === 'records-all') {
          jumpToDetailFilter({ resetAll: true, showAll: true });
        } else if (key === 'trip-status-all' || key === 'trip-status-pending' || key === 'trip-status-done') {
          ui.tripFilterStatus = key === 'trip-status-pending' ? 'pending' : key === 'trip-status-done' ? 'done' : '';
          document.getElementById('trip-filter-status').value = ui.tripFilterStatus;
          renderTrips();
          const card = document.getElementById('trip-detail-card');
          if (card) { card.scrollIntoView({ behavior: 'smooth', block: 'start' }); highlightLanding(card); }
        }
      };
      document.querySelectorAll('[data-jump]').forEach(el => {
        el.addEventListener('click', (ev) => { ev.stopPropagation(); handleJumpTrigger(el); });
        el.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); ev.stopPropagation(); handleJumpTrigger(el); }
        });
      });

      // 筛选胶囊点击清除单项筛选
      const chipsBox = document.getElementById('df-active-chips');
      if (chipsBox) {
        chipsBox.addEventListener('click', (ev) => {
          const chip = ev.target.closest('[data-clear-chip]');
          if (!chip) return;
          const key = chip.dataset.clearChip;
          if (key === 'type') { ui.dfType = ''; document.getElementById('df-type').value = ''; }
          else if (key === 'category') { ui.dfCategory = ''; document.getElementById('df-category').value = ''; }
          else if (key === 'account') { ui.dfAccount = ''; document.getElementById('df-account').value = ''; }
          else if (key === 'reimbursed') { ui.dfReimbursed = ''; document.getElementById('df-reimbursed').value = ''; }
          else if (key === 'keyword') { ui.dfKeyword = ''; document.getElementById('df-keyword').value = ''; }
          renderDetailOnly();
        });
      }

      // 动态列表卡片事件委托：预算条 / 账户收支概览 / 出差汇总行
      const budgetList = document.getElementById('ov-budget-list');
      if (budgetList) {
        budgetList.addEventListener('click', (ev) => {
          const row = ev.target.closest('[data-drawer-budget]');
          if (row) openDrawer('budget', { category: row.dataset.drawerBudget }, row);
        });
        budgetList.addEventListener('keydown', (ev) => {
          if (ev.key !== 'Enter' && ev.key !== ' ') return;
          const row = ev.target.closest('[data-drawer-budget]');
          if (row) { ev.preventDefault(); openDrawer('budget', { category: row.dataset.drawerBudget }, row); }
        });
      }
      const accSumBox = document.getElementById('ov-account-summary');
      if (accSumBox) {
        accSumBox.addEventListener('click', (ev) => {
          const card = ev.target.closest('[data-drawer-account-period]');
          if (card) openDrawer('account-period', { account: card.dataset.drawerAccountPeriod }, card);
        });
      }
      const tripSumTbody = document.getElementById('trip-summary-tbody');
      if (tripSumTbody) {
        tripSumTbody.addEventListener('click', (ev) => {
          if (ev.target.closest('button')) return;
          const tr = ev.target.closest('[data-drawer-trip]');
          if (tr) openDrawer('trip', { trip: tr.dataset.drawerTrip }, tr);
        });
        tripSumTbody.addEventListener('keydown', (ev) => {
          if (ev.key !== 'Enter' && ev.key !== ' ') return;
          if (ev.target.closest('button')) return;
          const tr = ev.target.closest('[data-drawer-trip]');
          if (tr) { ev.preventDefault(); openDrawer('trip', { trip: tr.dataset.drawerTrip }, tr); }
        });
      }

      // 账户余额卡片事件委托
      const balGrid = document.getElementById('balance-cards-grid');
      if (balGrid) {
        balGrid.addEventListener('click', (ev) => {
          const card = ev.target.closest('[data-drawer-account]');
          if (card) openDrawer('account', { account: card.dataset.drawerAccount }, card);
        });
        balGrid.addEventListener('keydown', (ev) => {
          if (ev.key !== 'Enter' && ev.key !== ' ') return;
          const card = ev.target.closest('[data-drawer-account]');
          if (card) { ev.preventDefault(); openDrawer('account', { account: card.dataset.drawerAccount }, card); }
        });
      }

      // 抽屉内容区事件委托
      bodyEl.addEventListener('click', (ev) => {
        const delBtn = ev.target.closest('[data-dr-del-id]');
        if (delBtn) {
          ev.stopPropagation();
          deleteExpenseWithConfirm(delBtn.dataset.drDelId);
          return;
        }
        const editRow = ev.target.closest('[data-dr-edit-id]');
        if (editRow) {
          openExpenseModal(editRow.dataset.drEditId);
          return;
        }
        const accBtn = ev.target.closest('[data-dr-account]');
        if (accBtn) {
          openDrawer('account', { account: accBtn.dataset.drAccount }, accBtn);
          return;
        }
        const actBtn = ev.target.closest('[data-dr-action="load-more"]');
        if (actBtn && ui.drawer) {
          ui.drawer.limit += 50;
          renderDrawerContent();
        }
      });
      bodyEl.addEventListener('keydown', (ev) => {
        if (ev.key !== 'Enter' && ev.key !== ' ') return;
        if (ev.target.closest('[data-dr-del-id]') || ev.target.closest('button')) return;
        const editRow = ev.target.closest('[data-dr-edit-id]');
        if (editRow) {
          ev.preventDefault();
          openExpenseModal(editRow.dataset.drEditId);
        }
      });

      // 抽屉底部主操作按钮事件委托
      footEl.addEventListener('click', (ev) => {
        const actBtn = ev.target.closest('[data-dr-action]');
        if (!actBtn || !ui.drawer) return;
        const act = actBtn.dataset.drAction;
        const payload = ui.drawer.payload || {};
        if (act === 'close') {
          closeDrawer(false);
        } else if (act === 'goto-balances') {
          closeDrawer(false);
          switchTab('balances');
        } else if (act === 'goto-settings') {
          closeDrawer(false);
          switchTab('settings');
        } else if (act === 'goto-detail') {
          closeDrawer(false);
          jumpToDetailFilter({ type: payload.type || '', category: payload.category || '' });
        } else if (act === 'add-today') {
          openExpenseModal(null, nowShanghaiParts().ymd);
        } else if (act === 'add-day') {
          openExpenseModal(null, payload.ymd || nowShanghaiParts().ymd);
        } else if (act === 'trip-all-done' || act === 'trip-all-undo') {
          const tripName = payload.trip || '';
          const status = act === 'trip-all-done';
          openConfirm(`确定将「${tripName}」下全部支出标记为${status ? '已报销' : '待报销'}吗？`, () => {
            batchUpdateReimburseByTrip(tripName, status);
          });
        } else if (act === 'calibrate-account') {
          const acc = payload.account || '';
          closeDrawer(false);
          if (ui.activeTab !== 'balances') switchTab('balances');
          const calAcc = document.getElementById('cal-account');
          const calAmt = document.getElementById('cal-amount');
          if (calAcc) calAcc.value = acc;
          setTimeout(() => { if (calAmt) { calAmt.scrollIntoView({ behavior: 'smooth', block: 'center' }); calAmt.focus(); } }, 120);
        } else if (act === 'delete-account') {
          const acc = payload.account || '';
          if (!acc || DEFAULT_ACCOUNTS.includes(acc) || acc === PENDING_ACC) return;
          const matchAcc = (e) => e.account === acc || (e.type === 'transfer' && e.transfer_to === acc);
          const billCount = state.expenses.filter(matchAcc).length;
          const calCount = state.balances.filter(b => b.account === acc).length;
          openConfirm(`确定永久删除账户「${acc}」吗？将同时删除该账户相关的全部账单 ${billCount} 笔（含转账）${calCount ? '及基准校准记录' : ''}，且无法恢复！`, () => {
            const next = {
              ...state,
              expenses: state.expenses.filter(e => !matchAcc(e)),
              balances: state.balances.filter(b => b.account !== acc)
            };
            if (!commitState(next)) return;
            closeDrawer(false);
            renderAll();
            showToast(`已删除账户「${acc}」及 ${billCount} 笔相关账单`);
          });
        }
      });

      // 移动端顶部抓手/标题区下滑关闭（不影响列表内滚动）
      if (handle) {
        let startY = 0;
        let startTime = 0;
        let dragging = false;
        let lastDy = 0;
        handle.addEventListener('touchstart', (ev) => {
          if (!ui.drawer || window.innerWidth >= 640) return;
          if (ev.target.closest('button')) return;
          startY = ev.touches[0].clientY;
          startTime = Date.now();
          lastDy = 0;
          dragging = true;
          panel.classList.add('is-dragging');
        }, { passive: true });
        handle.addEventListener('touchmove', (ev) => {
          if (!dragging || !ui.drawer) return;
          const dy = ev.touches[0].clientY - startY;
          if (dy <= 0) { lastDy = 0; panel.style.transform = 'translate3d(0,0,0)'; return; }
          lastDy = dy;
          panel.style.transform = `translate3d(0,${dy}px,0)`;
        }, { passive: true });
        const endDrag = () => {
          if (!dragging) return;
          dragging = false;
          panel.classList.remove('is-dragging');
          const dt = Math.max(1, Date.now() - startTime);
          const velocity = lastDy / dt;
          if (lastDy > 80 || (lastDy > 35 && velocity > 0.45)) {
            closeDrawer(false);
          } else {
            panel.style.transform = '';
          }
          lastDy = 0;
        };
        handle.addEventListener('touchend', endDrag, { passive: true });
        handle.addEventListener('touchcancel', endDrag, { passive: true });
      }
    }

    // =========================================================================
    // 16. 事件绑定与初始化
    // =========================================================================
    function bindEvents() {
      bindDrawerEvents();
      // 总览四模块折叠按钮：事件委托确保冷启动即刻可点
      document.addEventListener('click', (ev) => {
        const btn = ev.target.closest('[data-ov-toggle]');
        if (!btn) return;
        const key = btn.dataset.ovToggle;
        setOvSectionExpanded(key, !ovExpanded[key]);
      });
      // 流水明细容器级事件委托（配合单套 DOM 渲染）
      const ovMobileBox = document.getElementById('ov-records-mobile');
      if (ovMobileBox) {
        ovMobileBox.addEventListener('click', (ev) => {
          const delBtn = ev.target.closest('[data-m-del-id]');
          if (delBtn) { ev.stopPropagation(); deleteExpenseWithConfirm(delBtn.dataset.mDelId); return; }
          const rowEl = ev.target.closest('[data-m-row-id]');
          if (rowEl) openExpenseModal(rowEl.dataset.mRowId);
        });
        ovMobileBox.addEventListener('keydown', (ev) => {
          if (ev.key !== 'Enter' && ev.key !== ' ') return;
          if (ev.target.closest('[data-m-del-id]') || ev.target.closest('button')) return;
          const rowEl = ev.target.closest('[data-m-row-id]');
          if (rowEl) { ev.preventDefault(); openExpenseModal(rowEl.dataset.mRowId); }
        });
      }
      const ovTbody = document.getElementById('ov-records-tbody');
      if (ovTbody) {
        ovTbody.addEventListener('click', (ev) => {
          const delBtn = ev.target.closest('[data-del-id]');
          if (delBtn) { ev.stopPropagation(); deleteExpenseWithConfirm(delBtn.dataset.delId); return; }
          const tr = ev.target.closest('tr[data-row-id]');
          if (tr) openExpenseModal(tr.dataset.rowId);
        });
        ovTbody.addEventListener('keydown', (ev) => {
          if (ev.key !== 'Enter' && ev.key !== ' ') return;
          if (ev.target.closest('[data-del-id]') || ev.target.closest('button')) return;
          const tr = ev.target.closest('tr[data-row-id]');
          if (tr) { ev.preventDefault(); openExpenseModal(tr.dataset.rowId); }
        });
      }
      if (window.matchMedia) {
        const mq = window.matchMedia('(min-width: 768px)');
        if (mq.addEventListener) mq.addEventListener('change', () => { if (ui.activeTab === 'overview') renderDetailOnly(); });
      }
      document.querySelectorAll('[data-tab]').forEach(btn => {
        btn.addEventListener('click', () => switchTab(btn.dataset.tab));
      });

      document.getElementById('privacy-toggle-btn').addEventListener('click', () => {
        ui.privacyMode = !ui.privacyMode;
        try { localStorage.setItem(PRIVACY_KEY, ui.privacyMode ? '1' : '0'); } catch (e) {}
        updatePrivacyBtn();
        renderAll();
        showToast(ui.privacyMode ? '已开启隐私模式，金额已隐藏' : '已显示金额', 'info');
      });

      document.getElementById('theme-toggle-btn').addEventListener('click', () => {
        const isDark = document.documentElement.classList.contains('dark');
        applyTheme(isDark ? 'light' : 'dark');
        if (ui.activeTab === 'overview') renderOverview();
      });

      document.getElementById('expense-modal').addEventListener('click', (ev) => {
        if (ev.target.id === 'expense-modal') closeExpenseModal();
      });
      document.getElementById('confirm-modal').addEventListener('click', (ev) => {
        if (ev.target.id === 'confirm-modal') {
          closeConfirm(true);
        }
      });
      const trapModalFocus = (ev, container) => {
        if (!container) return;
        const focusable = Array.from(container.querySelectorAll(
          'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )).filter(el => el.offsetParent !== null || el === document.activeElement);
        if (focusable.length === 0) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (ev.shiftKey) {
          if (document.activeElement === first || !container.contains(document.activeElement)) {
            ev.preventDefault();
            last.focus();
          }
        } else if (document.activeElement === last || !container.contains(document.activeElement)) {
          ev.preventDefault();
          first.focus();
        }
      };
      document.addEventListener('keydown', (ev) => {
        const confirmEl = document.getElementById('confirm-modal');
        const expenseEl = document.getElementById('expense-modal');
        const drawerEl = document.getElementById('detail-drawer');
        if (ev.key === 'Tab') {
          if (confirmEl && !confirmEl.classList.contains('hidden')) {
            trapModalFocus(ev, confirmEl);
          } else if (expenseEl && !expenseEl.classList.contains('hidden')) {
            trapModalFocus(ev, expenseEl);
          } else if (ui.drawer && drawerEl && !drawerEl.classList.contains('hidden')) {
            trapModalFocus(ev, drawerEl);
          }
          return;
        }
        if (ev.key !== 'Escape') return;
        const splashEl = document.getElementById('app-splash');
        if (confirmEl && !confirmEl.classList.contains('hidden')) {
          closeConfirm(true);
        } else if (expenseEl && !expenseEl.classList.contains('hidden')) {
          closeExpenseModal();
        } else if (ui.drawer) {
          closeDrawer(false);
        } else if (splashEl && !splashEl.classList.contains('hidden')) {
          dismissSplash();
        }
      });

      document.getElementById('open-add-modal-btn').addEventListener('click', () => openExpenseModal());
      document.getElementById('close-modal-btn').addEventListener('click', closeExpenseModal);
      document.getElementById('m-cancel-btn').addEventListener('click', closeExpenseModal);
      document.querySelectorAll('.m-type-btn').forEach(btn => {
        btn.addEventListener('click', () => setModalType(btn.dataset.mtype));
      });
      document.getElementById('m-trip').addEventListener('input', syncModalMetaPills);
      document.getElementById('m-time').addEventListener('change', syncModalMetaPills);
      document.getElementById('m-time').addEventListener('input', syncModalMetaPills);
      document.getElementById('m-time-pill').addEventListener('click', () => {
        document.getElementById('m-time-pop').classList.toggle('hidden');
        document.getElementById('m-trip-pop').classList.add('hidden');
      });
      document.getElementById('m-time-now-btn').addEventListener('click', () => {
        document.getElementById('m-time').value = nowShanghaiParts().inputLocal;
        syncModalMetaPills();
      });
      document.getElementById('m-time-yest-btn').addEventListener('click', () => {
        const cur = document.getElementById('m-time').value;
        const hm = cur && cur.length >= 16 ? cur.slice(11, 16) : `${nowShanghaiParts().hour}:${nowShanghaiParts().minute}`;
        const yest = toShanghaiParts(new Date(Date.now() - 86400000));
        if (yest) document.getElementById('m-time').value = `${yest.ymd}T${hm}`;
        syncModalMetaPills();
      });
      document.getElementById('m-trip-pill').addEventListener('click', (ev) => {
        if (ev.target.closest('[data-trip-clear]')) {
          document.getElementById('m-trip').value = '';
          document.getElementById('m-reimbursed').checked = false;
          document.getElementById('m-trip-pop').classList.add('hidden');
          syncModalMetaPills();
          return;
        }
        document.getElementById('m-trip-pop').classList.toggle('hidden');
        document.getElementById('m-time-pop').classList.add('hidden');
        syncModalMetaPills();
      });
      document.getElementById('m-trip-quick-list').addEventListener('click', (ev) => {
        const btn = ev.target.closest('[data-quick-trip]');
        if (!btn) return;
        document.getElementById('m-trip').value = btn.dataset.quickTrip;
        syncModalMetaPills();
      });
      document.getElementById('m-reimbursed-btn').addEventListener('click', () => {
        const chk = document.getElementById('m-reimbursed');
        chk.checked = !chk.checked;
        syncModalMetaPills();
      });
      const onAccChipClick = (ev) => {
        const addBtn = ev.target.closest('[data-acc-add]');
        if (addBtn) {
          modalCustomAccTarget = addBtn.dataset.accAdd;
          const pop = document.getElementById('m-custom-acc-pop');
          const inp = document.getElementById('m-custom-acc-input');
          pop.classList.remove('hidden');
          inp.value = '';
          setTimeout(() => inp.focus(), 40);
          return;
        }
        const chip = ev.target.closest('[data-acc-val]');
        if (!chip || chip.disabled) return;
        const role = chip.dataset.accRole;
        const val = chip.dataset.accVal;
        if (role === 'from') renderModalAccountChips(val, document.getElementById('m-transfer-to').value);
        else renderModalAccountChips(document.getElementById('m-account').value, val);
      };
      document.getElementById('m-account-chips').addEventListener('click', onAccChipClick);
      document.getElementById('m-transfer-to-chips').addEventListener('click', onAccChipClick);
      document.getElementById('m-transfer-swap-btn').addEventListener('click', () => {
        const fromV = document.getElementById('m-account').value;
        const toV = document.getElementById('m-transfer-to').value;
        if (!toV) return;
        renderModalAccountChips(toV, fromV);
      });
      const applyCustomAcc = () => {
        const val = document.getElementById('m-custom-acc-input').value.trim().slice(0, 60);
        if (!val) { showToast('请输入账户名称', 'error'); return; }
        if (!modalCustomAccounts.includes(val)) modalCustomAccounts.push(val);
        document.getElementById('m-custom-acc-pop').classList.add('hidden');
        if (modalCustomAccTarget === 'to') renderModalAccountChips(document.getElementById('m-account').value, val);
        else renderModalAccountChips(val, document.getElementById('m-transfer-to').value);
      };
      document.getElementById('m-custom-acc-ok').addEventListener('click', applyCustomAcc);
      document.getElementById('m-custom-acc-cancel').addEventListener('click', () => {
        document.getElementById('m-custom-acc-pop').classList.add('hidden');
      });
      document.getElementById('m-custom-acc-input').addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') { ev.preventDefault(); applyCustomAcc(); }
      });
      document.getElementById('m-delete-btn').addEventListener('click', () => {
        const id = document.getElementById('m-id').value;
        if (id) deleteExpenseWithConfirm(id);
      });

      document.getElementById('m-amount').addEventListener('input', () => { modalAmountTouched = true; });
      ['copy', 'cut'].forEach(evt => {
        document.getElementById('m-amount').addEventListener(evt, (ev) => {
          if (ui.privacyMode) { ev.preventDefault(); showToast('隐私模式下已禁止复制金额', 'info'); }
        });
      });

      document.getElementById('expense-modal-form').addEventListener('submit', (ev) => {
        ev.preventDefault();
        const customPop = document.getElementById('m-custom-acc-pop');
        const customInp = document.getElementById('m-custom-acc-input');
        if (customPop && !customPop.classList.contains('hidden') && customInp && customInp.value.trim()) {
          applyCustomAcc();
        }
        const id = document.getElementById('m-id').value;
        const rawAmtVal = document.getElementById('m-amount').value;
        let amount = null;
        if (id && ui.privacyMode && !modalAmountTouched && rawAmtVal.trim() === '' && modalEditOrigAmount !== null) {
          amount = modalEditOrigAmount;
        } else {
          amount = safeAmount(rawAmtVal);
        }
        if (amount === null || amount <= 0) {
          showToast('金额需大于 0 且在有效范围内', 'error');
          return;
        }
        const account = document.getElementById('m-account').value.trim() || '微信';
        const transfer_to = ui.modalType === 'transfer' ? document.getElementById('m-transfer-to').value.trim() : '';
        if (ui.modalType === 'transfer' && !transfer_to) {
          showToast('转账请填写转入账户', 'error');
          return;
        }
        if (ui.modalType === 'transfer' && transfer_to === account) {
          showToast('转出与转入账户不能相同', 'error');
          return;
        }
        const occurredAt = shanghaiLocalToISO(document.getElementById('m-time').value);
        if (!validDateISO(occurredAt)) { showToast('请选择有效日期时间', 'error'); return; }
        const trip = ui.modalType === 'expense' ? document.getElementById('m-trip').value.trim() : '';
        const cleaned = cleanExpense({
          id: id || uid(),
          occurred_at: occurredAt,
          type: ui.modalType,
          category: document.getElementById('m-category').value,
          amount,
          account,
          transfer_to,
          trip,
          reimbursed: trip ? document.getElementById('m-reimbursed').checked : false,
          note: document.getElementById('m-note').value.trim(),
          raw_text: ''
        });
        if (!cleaned) { showToast('记录字段无效，未保存', 'error'); return; }

        const nextExpenses = state.expenses.slice();
        if (id) {
          const idx = nextExpenses.findIndex(e => e.id === id);
          if (idx === -1) { showToast('要编辑的记录不存在', 'error'); return; }
          cleaned.raw_text = nextExpenses[idx].raw_text || '';
          nextExpenses[idx] = cleaned;
        } else {
          nextExpenses.push(cleaned);
        }
        const next = { ...state, expenses: nextExpenses };
        if (!commitState(next)) return;
        if (activeClipDraftId) {
          markClipDraftConsumed(activeClipDraftId);
          activeClipDraftId = null;
          if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            try { navigator.clipboard.writeText('').catch(() => {}); } catch (e) {}
          }
        }
        showToast(id ? '已更新记录' : '记账成功');
        closeExpenseModal();
        renderAll();
      });

      document.getElementById('confirm-cancel-btn').addEventListener('click', () => {
        closeConfirm(true);
      });
      document.getElementById('confirm-ok-btn').addEventListener('click', () => {
        const cb = ui.confirmCallback;
        closeConfirm(true);
        if (cb) cb();
      });

      document.querySelectorAll('.ov-range-btn').forEach(btn => {
        btn.addEventListener('click', () => { ui.ovRange = btn.dataset.range; renderOverview(); });
      });
      document.getElementById('ov-month-picker').addEventListener('change', (e) => { ui.ovMonth = /^\d{4}-\d{2}$/.test(e.target.value) ? e.target.value : nowShanghaiParts().ym; e.target.value = ui.ovMonth; renderOverview(); });
      document.getElementById('ov-year-picker').addEventListener('change', (e) => { ui.ovYear = e.target.value; renderOverview(); });
      document.getElementById('ov-category-filter').addEventListener('change', (e) => {
        ui.ovCategory = e.target.value;
        if (ui.ovCategory && ui.dfCategory && ui.dfCategory !== ui.ovCategory) {
          ui.dfCategory = '';
          document.getElementById('df-category').value = '';
        }
        renderOverview();
      });
      document.getElementById('ov-account-filter').addEventListener('change', (e) => { ui.ovAccount = e.target.value; renderOverview(); });
      document.getElementById('goto-budget-btn').addEventListener('click', () => switchTab('settings'));

      document.getElementById('df-type').addEventListener('change', (e) => { ui.dfType = e.target.value; renderDetailOnly(); });
      document.getElementById('df-category').addEventListener('change', (e) => { ui.dfCategory = e.target.value; renderDetailOnly(); });
      document.getElementById('df-account').addEventListener('change', (e) => { ui.dfAccount = e.target.value; renderDetailOnly(); });
      document.getElementById('df-reimbursed').addEventListener('change', (e) => { ui.dfReimbursed = e.target.value; renderDetailOnly(); });
      let dfKeywordTimer = null;
      document.getElementById('df-keyword').addEventListener('input', (e) => {
        ui.dfKeyword = e.target.value;
        clearTimeout(dfKeywordTimer);
        dfKeywordTimer = setTimeout(() => renderDetailOnly(), 150);
      });
      document.getElementById('reset-detail-filters-btn').addEventListener('click', () => {
        ui.dfType = ui.dfCategory = ui.dfAccount = ui.dfReimbursed = ui.dfKeyword = '';
        ['df-type', 'df-category', 'df-account', 'df-reimbursed', 'df-keyword'].forEach(id => { document.getElementById(id).value = ''; });
        renderDetailOnly();
      });
      document.getElementById('ov-toggle-all-btn').addEventListener('click', () => {
        ui.showAllRecords = !ui.showAllRecords;
        renderDetailOnly();
      });

      document.getElementById('cal-asof').addEventListener('input', () => { ui.calAsOfDirty = true; });
      document.getElementById('cal-asof').addEventListener('change', () => { ui.calAsOfDirty = true; });
      document.getElementById('calibrate-balance-form').addEventListener('submit', (ev) => {
        ev.preventDefault();
        const account = document.getElementById('cal-account').value.trim();
        const initial_balance = safeSignedAmount(document.getElementById('cal-amount').value);
        const calLocal = document.getElementById('cal-asof').value;
        // 校准语义：as_of 时刻的余额已包含该时刻之前的流水；若选的是当前分钟，取精确秒避免同分钟流水重复扣减
        const as_of = calLocal && calLocal.slice(0, 16) === nowShanghaiParts().inputLocal
          ? new Date().toISOString()
          : shanghaiLocalToISO(calLocal);
        if (!account || initial_balance === null || !validDateISO(as_of)) { showToast('请填写完整校准信息', 'error'); return; }
        const nextBalances = state.balances.slice();
        const idx = nextBalances.findIndex(b => b.account === account);
        if (idx >= 0) nextBalances[idx] = { account, initial_balance, as_of };
        else nextBalances.push({ account, initial_balance, as_of });
        const next = { ...state, balances: nextBalances };
        if (!commitState(next)) return;
        ui.calAsOfDirty = false;
        renderAll();
        showToast(`已校准「${account}」基准余额`);
      });

      document.getElementById('adjust-balance-form').addEventListener('submit', (ev) => {
        ev.preventDefault();
        const account = document.getElementById('adj-account').value.trim();
        const delta = safeSignedAmount(document.getElementById('adj-delta').value);
        const note = document.getElementById('adj-note').value.trim() || '余额手动调整';
        if (!account || delta === null || delta === 0) { showToast('请输入非零增减金额', 'error'); return; }
        const cleaned = cleanExpense({
          id: uid(),
          occurred_at: new Date().toISOString(),
          type: delta > 0 ? 'income' : 'expense',
          category: delta > 0 ? '收入' : '其他',
          amount: Math.abs(delta),
          account,
          transfer_to: '',
          trip: '',
          reimbursed: false,
          note: `[余额调整] ${note}`,
          raw_text: ''
        });
        if (!cleaned) { showToast('调整记录字段无效', 'error'); return; }
        const next = { ...state, expenses: [...state.expenses, cleaned] };
        if (!commitState(next)) return;
        document.getElementById('adj-delta').value = '';
        document.getElementById('adj-note').value = '';
        renderAll();
        showToast(`已为「${account}」生成调整记录`);
      });

      document.getElementById('salary-form').addEventListener('submit', (ev) => {
        ev.preventDefault();
        const amount = safeAmount(document.getElementById('sal-amount').value);
        const date = document.getElementById('sal-date').value;
        const account = document.getElementById('sal-account').value.trim() || '银行卡';
        const note = document.getElementById('sal-note').value.trim() || '工资收入';
        if (amount === null || amount <= 0 || !date || !validDateISO(shanghaiLocalToISO(date + 'T12:00'))) { showToast('请填写有效工资金额和日期', 'error'); return; }
        const cleaned = cleanExpense({
          id: uid(),
          occurred_at: `${date}T10:00:00+08:00`,
          type: 'income',
          category: '收入',
          amount,
          account,
          transfer_to: '',
          trip: '',
          reimbursed: false,
          note,
          raw_text: ''
        });
        if (!cleaned) { showToast('工资记录字段无效', 'error'); return; }
        const next = { ...state, expenses: [...state.expenses, cleaned] };
        if (!commitState(next)) return;
        document.getElementById('sal-amount').value = '';
        document.getElementById('sal-note').value = '';
        renderAll();
        showToast('工资已入账');
      });

      document.getElementById('bal-ledger-account').addEventListener('change', (e) => {
        ui.balLedgerAccount = e.target.value;
        renderBalances();
      });

      document.getElementById('cal-prev-month').addEventListener('click', () => {
        ui.calMonth = getPreviousPeriod('month', ui.calMonth);
        ui.calSelectedDay = '';
        renderCalendar();
      });
      document.getElementById('cal-next-month').addEventListener('click', () => {
        ui.calMonth = monthAdd(ui.calMonth, 1);
        ui.calSelectedDay = '';
        renderCalendar();
      });
      document.getElementById('cal-today-btn').addEventListener('click', () => {
        const now = nowShanghaiParts();
        ui.calMonth = now.ym;
        ui.calSelectedDay = now.ymd;
        renderCalendar();
      });
      document.getElementById('cal-add-day-btn').addEventListener('click', () => {
        openExpenseModal(null, ui.calSelectedDay);
      });

      document.getElementById('trip-filter-name').addEventListener('change', (e) => { ui.tripFilterName = e.target.value; renderTrips(); });
      document.getElementById('trip-filter-status').addEventListener('change', (e) => { ui.tripFilterStatus = e.target.value; renderTrips(); });
      document.getElementById('trip-check-all').addEventListener('change', (e) => {
        document.querySelectorAll('.trip-item-chk').forEach(c => { c.checked = e.target.checked; });
      });
      document.getElementById('trip-batch-done-btn').addEventListener('click', () => batchUpdateReimburseByChecked(true));
      document.getElementById('trip-batch-undo-btn').addEventListener('click', () => batchUpdateReimburseByChecked(false));

      document.getElementById('budget-form').addEventListener('submit', (ev) => {
        ev.preventDefault();
        const category = document.getElementById('budget-category').value;
        const monthly_limit = safeAmount(document.getElementById('budget-limit').value);
        if (!category || monthly_limit === null) { showToast('请填写有效预算', 'error'); return; }
        const nextBudgets = state.budgets.map(b => b.category === category ? { ...b, monthly_limit } : b);
        if (!nextBudgets.some(b => b.category === category)) nextBudgets.push({ category, monthly_limit });
        const next = { ...state, budgets: nextBudgets };
        if (!commitState(next)) return;
        document.getElementById('budget-limit').value = '';
        renderAll();
        showToast('预算已保存');
      });

      document.getElementById('rec-type').addEventListener('change', syncRecurringCategorySelect);
      document.getElementById('recurring-form').addEventListener('submit', (ev) => {
        ev.preventDefault();
        const name = document.getElementById('rec-name').value.trim();
        const type = document.getElementById('rec-type').value;
        const category = document.getElementById('rec-category').value;
        const amount = safeAmount(document.getElementById('rec-amount').value);
        const account = document.getElementById('rec-account').value.trim() || '微信';
        const day_of_month = parseInt(document.getElementById('rec-day').value, 10);
        const note = document.getElementById('rec-note').value.trim();
        if (!name || amount === null || amount <= 0 || Number.isNaN(day_of_month) || day_of_month < 1 || day_of_month > 31) {
          showToast('金额需大于 0，入账日需在 1–31 之间（小月自动取月末）', 'error');
          return;
        }
        const next = { ...state, recurring: [...state.recurring, { id: uid(), name, type, category, amount, account, day_of_month, note, enabled: true, last_executed_month: '' }] };
        if (!commitState(next)) return;
        document.getElementById('rec-name').value = '';
        document.getElementById('rec-amount').value = '';
        document.getElementById('rec-note').value = '';
        renderSettings();
        showToast('已新增周期账单规则');
      });
      document.getElementById('run-recurring-due-btn').addEventListener('click', () => { executeRecurring(false, false); renderAll(); });
      document.getElementById('run-recurring-force-btn').addEventListener('click', () => { executeRecurring(true, false); renderAll(); });

      document.getElementById('import-file-input').addEventListener('change', (e) => {
        handleImportFile(e.target.files[0]);
        e.target.value = '';
      });

      document.getElementById('export-scope').addEventListener('change', (e) => {
        const v = e.target.value;
        document.getElementById('export-month').classList.toggle('hidden', v !== 'month');
        document.getElementById('export-year').classList.toggle('hidden', v !== 'year');
        document.getElementById('export-trip').classList.toggle('hidden', v !== 'trip');
      });

      document.getElementById('export-csv-btn').addEventListener('click', () => {
        const scope = document.getElementById('export-scope').value;
        let list = [...state.expenses];
        let tag = 'all';
        if (scope === 'month') {
          tag = document.getElementById('export-month').value;
          if (!tag) { showToast('请先选择导出月份', 'error'); return; }
          list = list.filter(e => toShanghaiParts(e.occurred_at)?.ym === tag);
        } else if (scope === 'year') {
          tag = document.getElementById('export-year').value;
          list = list.filter(e => toShanghaiParts(e.occurred_at)?.year === tag);
        } else if (scope === 'trip') {
          tag = document.getElementById('export-trip').value;
          if (!tag) { showToast('请先选择出差标签', 'error'); return; }
          list = list.filter(e => e.trip === tag);
        }
        const safeTag = String(tag || 'all').replace(/[\/\\:*?"<>|\s]+/g, '_').slice(0, 60) || 'all';
        downloadTextFile(`ledger_export_${safeTag}.csv`, buildCsv(list), 'text/csv;charset=utf-8').then(ok => {
          if (ok) { recordExport('CSV 导出', list.length); renderSettings(); showToast(`已导出 ${list.length} 条记录`); }
        });
      });

      document.getElementById('manual-backup-csv-btn').addEventListener('click', () => {
        const now = nowShanghaiParts();
        const stamp = `${now.year}${now.month}${now.day}_${now.hour}${now.minute}`;
        downloadTextFile(`ledger_backup_${stamp}.csv`, buildCsv(state.expenses), 'text/csv;charset=utf-8').then(ok => {
          if (ok) { recordExport('手动 CSV 备份', state.expenses.length); renderSettings(); showToast('已生成带时间戳的 CSV 备份'); }
        });
      });

      const icloudBtn = document.getElementById('backup-icloud-btn');
      if (icloudBtn) {
        let icloudBusy = false;
        icloudBtn.addEventListener('click', async () => {
          if (icloudBusy) return;
          icloudBusy = true;
          try {
            const now = nowShanghaiParts();
            const filename = `personal-bill-backup-${now.year}${now.month}${now.day}.json`;
            const payload = exportJsonPayload();
            let file = null;
            try {
              if (typeof File === 'function') {
                file = new File([payload], filename, { type: 'application/json' });
              }
            } catch (e) {}
            const canShareFile = !!(file && navigator.share && navigator.canShare && navigator.canShare({ files: [file] }));
            if (canShareFile) {
              try {
                await navigator.share({ files: [file], title: 'Personal Bill 备份' });
                recordExport('iCloud 备份', state.expenses.length);
                renderSettings();
                showToast('备份已分享，请在「存储到文件」中确认保存');
                return;
              } catch (err) {
                if (err && err.name === 'AbortError') {
                  showToast('已取消备份', 'info');
                  return;
                }
                // 非用户取消错误（如系统拒绝 share），降级为下载导出
              }
            }
            const ok = forceDownloadTextFile(filename, payload, 'application/json;charset=utf-8');
            if (ok) {
              recordExport('iCloud 备份（降级下载）', state.expenses.length);
              renderSettings();
              showToast('当前环境不支持系统分享，已下载 JSON 备份文件');
            }
          } finally {
            icloudBusy = false;
          }
        });
      }

      document.getElementById('backup-json-btn').addEventListener('click', () => {
        const now = nowShanghaiParts();
        const stamp = `${now.year}${now.month}${now.day}_${now.hour}${now.minute}`;
        downloadTextFile(`ledger_full_backup_${stamp}.json`, exportJsonPayload(), 'application/json;charset=utf-8').then(ok => {
          if (ok) { recordExport('JSON 完整备份', state.expenses.length); renderSettings(); showToast('已导出完整 JSON 备份（含预算/余额/周期规则）'); }
        });
      });

      document.getElementById('restore-json-input').addEventListener('change', (e) => {
        const file = e.target.files[0];
        e.target.value = '';
        if (!file) return;
        if (file.size > 10 * 1024 * 1024) { showToast('备份文件过大（上限 10 MB），已拒绝', 'error'); return; }
        const reader = new FileReader();
        reader.onload = (ev) => {
          let parsed;
          try { parsed = JSON.parse(ev.target.result); }
          catch (err) { showToast('JSON 备份文件格式无效', 'error'); return; }
          if (Number(parsed && parsed.schemaVersion) > SCHEMA_VERSION) {
            showToast('备份版本比当前应用新，请先联网更新应用再恢复', 'error');
            return;
          }
          let cleaned;
          try { cleaned = sanitizeState(parsed); }
          catch (err) { showToast('JSON 备份文件格式无效', 'error'); return; }
          const n = cleaned.state.expenses.length;
          openConfirm(`恢复将覆盖现有 ${state.expenses.length} 条流水及全部配置，换成备份中的 ${n} 条${cleaned.dropped ? `（另有 ${cleaned.dropped} 条异常记录将被丢弃）` : ''}。确定继续吗？`, () => {
            if (!commitState(cleaned.state, { silentError: true, allowUnlock: true })) {
              showToast('恢复保存失败（本地存储可能已满），原数据未动', 'error');
              return;
            }
            renderAll();
            showToast(`已恢复 ${n} 条记录与全部配置`);
          });
        };
        reader.readAsText(file);
      });

      const exportCorruptBtn = document.getElementById('export-corrupt-btn');
      if (exportCorruptBtn) {
        exportCorruptBtn.addEventListener('click', () => {
          let raw = '';
          try { raw = localStorage.getItem(CORRUPT_KEY) || ''; } catch (e) {}
          if (!raw) {
            showToast('未找到隔离的原始数据', 'info');
            renderSettings();
            return;
          }
          downloadTextFile('ledger_corrupt_backup.json', raw, 'application/json;charset=utf-8').then(ok => {
            if (ok) showToast('已导出损坏前原始数据');
          });
        });
      }

      document.getElementById('clear-all-data-btn').addEventListener('click', () => {
        if (!guardStorageWrite()) return;
        const expN = state.expenses.length;
        const budN = state.budgets.length;
        const balN = state.balances.length;
        const recN = state.recurring.length;
        const bakN = state.backups.length;
        if (expN + budN + balN + recN + bakN === 0) {
          showToast('当前已是空账本，无需清空', 'info');
          return;
        }
        openConfirm(`确定清空全部数据吗？将永久删除 ${expN} 条流水、${budN} 项预算、${balN} 个余额校准、${recN} 条周期规则、${bakN} 条导出记录，且无法撤销！强烈建议先点「JSON 完整导出」备份。`, () => {
          const empty = { expenses: [], budgets: [], recurring: [], balances: [], backups: [] };
          if (!commitState(empty, { silentError: true })) {
            showToast('清空保存失败，原数据未动', 'error');
            return;
          }
          try { localStorage.removeItem(CLIP_CONSUMED_KEY); } catch (e) {}
          activeClipDraftId = null;
          ui.calAsOfDirty = false;
          renderAll();
          showToast('已清空全部本地数据');
        });
      });

      const refreshCacheBtn = document.getElementById('refresh-cache-btn');
      if (refreshCacheBtn) {
        let refreshBusy = false;
        const probeNetwork = () => new Promise((resolve) => {
          // 主线程受 CSP connect-src 'none' 限制不能 fetch，改用 img-src 'self' 同源小图标探活
          const img = new Image();
          let settled = false;
          const finish = (ok) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            img.onload = null;
            img.onerror = null;
            resolve(ok);
          };
          const timer = setTimeout(() => finish(false), 2500);
          img.onload = () => finish(true);
          img.onerror = () => finish(false);
          // 使用 ?v= 绕过 SW 的 ignoreSearch 缓存，确保探针直连真实网络
          img.src = `./icons/icon-192.svg?v=${Date.now()}`;
        });
        refreshCacheBtn.addEventListener('click', () => {
          if (refreshBusy) return;
          if (navigator.onLine === false) {
            showToast('当前离线，已保留缓存', 'info');
            return;
          }
          openConfirm('确定刷新缓存吗？只清应用缓存并重新加载最新版，不会删除任何本地账本数据。', async () => {
            if (refreshBusy) return;
            if (navigator.onLine === false) {
              showToast('当前离线，已保留缓存', 'info');
              return;
            }
            refreshBusy = true;
            refreshCacheBtn.disabled = true;
            let willReload = false;
            try {
              const reachable = await probeNetwork();
              if (!reachable) {
                showToast('网络不可达，已保留离线缓存', 'info');
                return;
              }
              const appBase = new URL('./', window.location.href).href;
              const cleanup = (async () => {
                if ('caches' in window) {
                  const keys = await caches.keys();
                  await Promise.all(keys.filter(k => k.startsWith('personal-bill-')).map(k => caches.delete(k)));
                }
                if ('serviceWorker' in navigator) {
                  const regs = await navigator.serviceWorker.getRegistrations();
                  await Promise.all(regs.filter(r => r.scope === appBase || r.scope.startsWith(appBase)).map(r => r.unregister()));
                }
              })();
              const timeout = new Promise(resolve => setTimeout(resolve, 3000));
              willReload = true;
              try {
                await Promise.race([cleanup, timeout]);
              } catch (e) {
                // 清理失败或超时仍兜底重载页面
              }
              window.location.reload();
            } finally {
              if (!willReload) {
                refreshBusy = false;
                refreshCacheBtn.disabled = false;
              }
            }
          });
        });
      }
    }

    // =========================================================================
    // 17. Antigravity × Obsidian Prism 开屏动画引擎（120Hz ProMotion 友好）
    // =========================================================================
    function stopSplashLoop() {
      if (splashRafId) { cancelAnimationFrame(splashRafId); splashRafId = null; }
      if (splashTimerId) { clearTimeout(splashTimerId); splashTimerId = null; }
      if (splashDismissTimerId) { clearTimeout(splashDismissTimerId); splashDismissTimerId = null; }
      if (splashFallbackTimerId) { clearTimeout(splashFallbackTimerId); splashFallbackTimerId = null; }
    }

    function dismissSplash() {
      const overlay = document.getElementById('app-splash');
      if (!overlay || overlay.classList.contains('hidden') || overlay.classList.contains('splash-exit')) return;
      if (splashTimerId) { clearTimeout(splashTimerId); splashTimerId = null; }
      if (splashFallbackTimerId) { clearTimeout(splashFallbackTimerId); splashFallbackTimerId = null; }
      overlay.classList.add('splash-exit');
      splashDismissTimerId = setTimeout(() => {
        splashDismissTimerId = null;
        stopSplashLoop();
        overlay.classList.add('hidden');
        overlay.style.display = 'none';
        overlay.classList.remove('splash-exit');
      }, 540);
    }

    function playSplash(durationMs = 1720) {
      const overlay = document.getElementById('app-splash');
      const canvas = document.getElementById('splash-canvas');
      if (!overlay || !canvas) return;

      stopSplashLoop();
      overlay.classList.remove('hidden', 'splash-exit');
      overlay.style.display = '';

      // 重新触发 CSS 弹簧与光效动画
      overlay.querySelectorAll('.splash-icon-stage, .splash-prism-ring, .splash-prism-ring-2, .splash-sheen, .splash-title-anim, .splash-sub-anim, .splash-bar-fill').forEach(el => {
        el.style.animation = 'none';
        void el.offsetWidth;
        el.style.animation = '';
      });

      const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      const ctx = canvas.getContext('2d');
      const dpr = Math.min(window.devicePixelRatio || 1, 3);
      const w = window.innerWidth;
      const h = window.innerHeight;
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const isDark = document.documentElement.classList.contains('dark');
      const palette = isDark
        ? ['rgba(56, 189, 248, ', 'rgba(34, 211, 238, ', 'rgba(45, 212, 191, ', 'rgba(147, 197, 253, ']
        : ['rgba(37, 99, 235, ', 'rgba(14, 165, 233, ', 'rgba(6, 182, 212, ', 'rgba(20, 184, 166, '];

      // 反重力上升光学星尘粒子（参照 Obsidian Prism starfield + Antigravity float）
      const count = reduceMotion ? 16 : 44;
      const particles = Array.from({ length: count }, () => ({
        x: Math.random() * w,
        y: Math.random() * h,
        r: 1.0 + Math.random() * 2.4,
        vy: -(0.35 + Math.random() * 0.95),
        vx: (Math.random() - 0.5) * 0.25,
        phase: Math.random() * Math.PI * 2,
        color: palette[Math.floor(Math.random() * palette.length)]
      }));

      const startTs = performance.now();
      function frame(now) {
        const t = (now - startTs) / 1000;
        ctx.clearRect(0, 0, w, h);

        // 柔和光学棱镜波纹弧线（Horizon Prism Wave）
        const cx = w * 0.5;
        const cy = h * 0.44;
        const waveR = 54 + t * 145;
        const waveAlpha = Math.max(0, 0.26 - t * 0.16);
        if (waveAlpha > 0.005) {
          ctx.beginPath();
          ctx.arc(cx, cy, waveR, 0, Math.PI * 2);
          ctx.strokeStyle = isDark ? `rgba(56, 189, 248, ${waveAlpha})` : `rgba(14, 165, 233, ${waveAlpha})`;
          ctx.lineWidth = 1.25;
          ctx.stroke();
        }

        // 上升星尘绘制
        for (let i = 0; i < particles.length; i++) {
          const p = particles[i];
          if (!reduceMotion) {
            p.y += p.vy;
            p.x += p.vx + Math.sin(t * 1.4 + p.phase) * 0.18;
            if (p.y < -12) { p.y = h + 12; p.x = Math.random() * w; }
            if (p.x < -12) p.x = w + 12;
            if (p.x > w + 12) p.x = -12;
          }
          const twinkle = 0.28 + 0.52 * (0.5 + 0.5 * Math.sin(t * 3.2 + p.phase));
          ctx.beginPath();
          ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
          ctx.fillStyle = `${p.color}${(twinkle * (isDark ? 0.85 : 0.52)).toFixed(3)})`;
          ctx.fill();
        }

        splashRafId = requestAnimationFrame(frame);
      }
      splashRafId = requestAnimationFrame(frame);

      splashTimerId = setTimeout(dismissSplash, reduceMotion ? 650 : durationMs);
    }

    // 剪贴板记账（载荷格式：#acc|draftId|amount|account|note|expense(或 income)）
    function loadClipConsumed() {
      try {
        const raw = localStorage.getItem(CLIP_CONSUMED_KEY);
        const arr = raw ? JSON.parse(raw) : [];
        return Array.isArray(arr) ? arr.filter(x => typeof x === 'string' && x) : [];
      } catch (e) {
        return [];
      }
    }

    function isClipDraftConsumed(draftId) {
      if (!draftId) return false;
      return loadClipConsumed().includes(draftId);
    }

    function markClipDraftConsumed(draftId) {
      if (!draftId) return;
      try {
        const list = loadClipConsumed().filter(x => x !== draftId);
        list.push(draftId);
        const trimmed = list.length > CLIP_CONSUMED_MAX ? list.slice(list.length - CLIP_CONSUMED_MAX) : list;
        localStorage.setItem(CLIP_CONSUMED_KEY, JSON.stringify(trimmed));
      } catch (e) {}
    }

    function parseClipboardPayload(rawText) {
      const trimmed = String(rawText || '').trim();
      if (!trimmed || !trimmed.startsWith('#acc|')) return null;
      const parts = trimmed.split('|');
      if (parts.length < 3) return null;
      const draftId = safeStr(parts[1], 80).trim();
      const rawAmt = safeStr(parts[2], 40).replace(/[¥￥,\s]/g, '');
      const parsedAmt = /^[+-]?\d+(?:\.\d+)?$/.test(rawAmt) ? safeAmount(Math.abs(Number(rawAmt))) : null;
      const amount = (parsedAmt !== null && parsedAmt > 0) ? parsedAmt : null;
      if (!draftId || amount === null) return null;
      const account = safeStr(parts[3] || '', 60).trim() || '微信';
      let type = 'expense';
      let noteParts = parts.slice(4);
      if (parts.length >= 6) {
        const lastRaw = safeStr(parts[parts.length - 1], 20).trim().toLowerCase();
        if (lastRaw === 'income' || lastRaw === 'expense') {
          type = lastRaw;
          noteParts = parts.slice(4, -1);
        } else if (lastRaw === '') {
          noteParts = parts.slice(4, -1);
        }
      }
      const note = safeStr(noteParts.join('|'), 500).trim();
      return {
        draftId,
        amount,
        account,
        note,
        type,
        category: guessCategory(note, type)
      };
    }

    function handlePasteAccounting() {
      if (!navigator.clipboard || typeof navigator.clipboard.readText !== 'function') {
        showToast('当前环境不支持读取剪贴板', 'info');
        return;
      }
      // 必须在点击手势内同步调用 readText()，兼容 iOS Safari / PWA
      let readPromise;
      try {
        readPromise = navigator.clipboard.readText();
      } catch (e) {
        showToast('剪贴板读取失败，请确认已允许粘贴', 'info');
        return;
      }
      readPromise.then((text) => {
        const parsed = parseClipboardPayload(text);
        if (!parsed) {
          showToast('剪贴板没有可识别的记账载荷', 'info');
          return;
        }
        if (isClipDraftConsumed(parsed.draftId)) {
          showToast('这笔剪贴板账单已处理过', 'info');
          return;
        }
        openExpenseModal(null);
        if (parsed.account && parsed.account !== PENDING_ACC && !modalCustomAccounts.includes(parsed.account)) {
          modalCustomAccounts.push(parsed.account);
        }
        setModalType(parsed.type, { skipRenders: true });
        const validCats = parsed.type === 'income' ? ['收入'] : EXPENSE_CATEGORIES;
        renderModalCategoryGrid(validCats, parsed.category);
        renderModalAccountChips(parsed.account, '');
        const amtEl = document.getElementById('m-amount');
        const noteEl = document.getElementById('m-note');
        if (amtEl) {
          amtEl.value = String(parsed.amount);
          modalAmountTouched = true;
        }
        if (noteEl) noteEl.value = parsed.note;
        activeClipDraftId = parsed.draftId;
        syncModalMetaPills();
      }).catch(() => {
        showToast('未读取到剪贴板内容（可能未授权或已取消）', 'info');
      });
    }

    // 总览页四模块折叠状态（默认收起，本次会话内记住）
    const OV_COLLAPSE_KEY = 'pb_ov_expanded_v1';
    const OV_COLLAPSE_MAP = {
      catRank: 'ov-category-rank',
      top5: 'ov-top5-list',
      accSum: 'ov-account-summary',
      records: 'ov-records-body'
    };
    const ovExpanded = { catRank: false, top5: false, accSum: false, records: false };
    try {
      const saved = sessionStorage.getItem(OV_COLLAPSE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        Object.keys(OV_COLLAPSE_MAP).forEach(k => { if (parsed && parsed[k] === true) ovExpanded[k] = true; });
      }
    } catch (e) {}

    function syncOvCollapseUI() {
      Object.entries(OV_COLLAPSE_MAP).forEach(([key, bodyId]) => {
        const open = !!ovExpanded[key];
        const body = document.getElementById(bodyId);
        if (body) body.classList.toggle('hidden', !open);
        const btn = document.querySelector(`[data-ov-toggle="${key}"]`);
        if (btn) {
          btn.setAttribute('aria-expanded', open ? 'true' : 'false');
          const lbl = btn.querySelector('span');
          if (lbl) lbl.textContent = open ? '收起' : '展开';
        }
        const hdr = document.querySelector(`[data-ov-hdr="${key}"]`);
        if (hdr) hdr.classList.toggle('mb-4', open);
      });
      const recSec = document.getElementById('ov-records-section');
      if (recSec) recSec.classList.toggle('space-y-4', !!ovExpanded.records);
    }

    function setOvSectionExpanded(key, open) {
      if (!(key in OV_COLLAPSE_MAP)) return;
      ovExpanded[key] = !!open;
      try { sessionStorage.setItem(OV_COLLAPSE_KEY, JSON.stringify(ovExpanded)); } catch (e) {}
      syncOvCollapseUI();
    }

    // 启动应用（等 defer 脚本如 Chart.js 就绪后再初始化，顶层 4s 开屏兜底已提前启动）
    function bootApp() {
      initTheme();
      initPrivacy();
      loadState();
      bindEvents();
      syncOvCollapseUI();
      document.getElementById('app-splash').addEventListener('click', dismissSplash);
      const pasteBtn = document.getElementById('paste-add-btn');
      if (pasteBtn) pasteBtn.addEventListener('click', handlePasteAccounting);
      executeRecurring(false, true);
      switchTab('overview');
      let splashPlayed = false;
      try { splashPlayed = sessionStorage.getItem('pb_splash_played') === '1'; sessionStorage.setItem('pb_splash_played', '1'); } catch (e) {}
      if (splashPlayed) {
        stopSplashLoop();
        const ov = document.getElementById('app-splash');
        if (ov) { ov.classList.add('hidden'); ov.style.display = 'none'; }
      } else {
        playSplash(1720);
      }
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
      const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
      if (!isStandalone && /iPhone|iPad/.test(navigator.userAgent)) {
        setTimeout(() => showToast('提示：请先「添加到主屏幕」再导入数据，Safari 与主屏幕版数据不互通', 'info'), 2200);
      }
      window.addEventListener('storage', (ev) => {
        if (ev.key === STORAGE_KEY && ev.newValue && ev.newValue !== lastPersistedRaw) {
          try {
            state = sanitizeState(JSON.parse(ev.newValue)).state;
            storageLocked = false;
            storageLockReason = '';
            lastPersistedRaw = ev.newValue;
            stateVersion++;
            renderAll();
            showToast('检测到其他窗口的数据更新，已同步', 'info');
          } catch (e) {}
        }
      });
      window.addEventListener('pageshow', (ev) => {
        if (ev.persisted) dismissSplash();
      });
      if ('serviceWorker' in navigator) {
        window.addEventListener('load', () => {
          navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).then(reg => {
            let updateNotified = false;
            const notifyUpdate = () => {
              if (updateNotified) return;
              updateNotified = true;
              showToast('新版本已就绪，下次打开自动生效', 'info');
            };
            if (reg.waiting && navigator.serviceWorker.controller) notifyUpdate();
            reg.addEventListener('updatefound', () => {
              const worker = reg.installing;
              if (!worker) return;
              worker.addEventListener('statechange', () => {
                if (worker.state === 'installed' && navigator.serviceWorker.controller) notifyUpdate();
              });
            });
          }).catch(() => {});
          // 新版 SW 激活后不刷新当前页（下次打开自然用新版缓存），
          // 避免任何情况下的开屏重载循环。
        });
      }
    }
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', bootApp, { once: true });
    } else {
      bootApp();
    }
