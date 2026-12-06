// ===== 数据持久化 =====

// 检查数据是否包含实际内容（至少有一个 entry）
function hasRealData(data) {
  if (!data || !Array.isArray(data.sections)) return false;
  return data.sections.some(s => Array.isArray(s.groups) && s.groups.some(g => Array.isArray(g.entries) && g.entries.length > 0));
}

// 调试：仅开发模式启用
const isDev = () => !window.__TAURI__;

// localStorage key：网页版和桌面版用不同 key 实现数据隔离
const getStorageKey = () => window.__TAURI__ ? 'musicData_desktop' : 'musicData';

// 调试：写入日志文件（仅开发模式）
function logMsg(msg) {
  if (!isDev()) return;
  const ts = new Date().toISOString().slice(11, 23);
  console.log(ts + ' ' + msg);
}

// 调试：统计 appData 中的 AOTY 条目数（仅开发模式输出日志）
function debugAotyCount(label) {
  if (!isDev()) return 0;
  let count = 0;
  let total = 0;
  for (const section of appData.sections) {
    for (const group of section.groups) {
      count += group.entries.filter(e => e.isAoty).length;
      total += group.entries.length;
    }
  }
  const msg = new Date().toISOString().slice(11, 23) + ' [AOTY] ' + label + ': AOTY=' + count + ' Total=' + total;
  console.log(msg);
  return count;
}

let _saveLock = null;
let _saveQueued = false;

async function saveData() {
  // 安全检查：拒绝保存空数据到已有数据的 localStorage
  if (!hasRealData(appData)) {
    const existing = localStorage.getItem(getStorageKey());
    if (existing) {
      try {
        if (hasRealData(JSON.parse(existing))) {
          console.warn('安全保护：阻止空数据覆盖已有数据');
          return;
        }
      } catch (_) { /* localStorage 中的 JSON 已损坏，不阻止本次保存 */ }
    }
  }
  // 并发锁：等待上一次保存完成后再执行
  if (_saveLock) { _saveQueued = true; return await _saveLock; }
  _saveLock = (async () => {
    try {
      const json = JSON.stringify(appData);
      localStorage.setItem(getStorageKey(), json);
      if (json.length > 4 * 1024 * 1024) {
        console.warn('localStorage 数据量较大 (' + (json.length / 1024 / 1024).toFixed(1) + 'MB)，接近浏览器存储上限');
      }
      // 桌面版：写入磁盘（仅在有真实数据时）
      if (window.__TAURI__ && hasRealData(appData)) {
        try {
          await window.__TAURI__.core.invoke('save_data_to_disk', { data: json });
        } catch (e) {
          console.error('[Disk] 写入失败:', e);
        }
      }

      // 浏览器 / 开发环境：通过本地 dev-server 实时写盘与自愈同步
      if (hasRealData(appData)) {
        try {
          const apiBase = (window.location.protocol === 'file:' || (window.location.port && window.location.port !== '3000')) ? 'http://127.0.0.1:3000' : '';
          fetch(`${apiBase}/api/data/save`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ data: json }),
          }).catch(() => {});
        } catch (_) {}
      }
    } catch (e) {
      if (e.name === 'QuotaExceededError' || e.code === 22) {
        showAlert(t('dialog.storageFull'));
      } else {
        console.error('Failed to save data:', e);
      }
    }
  })();
  try { await _saveLock; } finally { _saveLock = null; }
  if (_saveQueued) { _saveQueued = false; await saveData(); }
}

function loadData() {
  const saved = localStorage.getItem(getStorageKey());
  if (saved) {
    try {
      const parsed = JSON.parse(saved);
      // 校验数据结构完整性
      if (parsed && Array.isArray(parsed.sections)) {
        return parsed;
      }
      console.warn('localStorage 数据结构异常，已忽略');
    } catch (e) {
      console.error('Failed to parse saved data:', e);
    }
  }
  return null;
}

// 桌面版：从磁盘恢复数据（localStorage 为空时调用）
async function loadDataFromDisk() {
  if (!window.__TAURI__) {
    return null;
  }
  if (isDev()) logMsg('[Disk] 开始读取磁盘...');
  try {
    const json = await window.__TAURI__.core.invoke('load_data_from_disk');
    if (isDev()) logMsg('[Disk] 读取结果: ' + (json ? '有数据(' + json.length + '字节)' : '空'));
    if (json && json.length > 0) {
      const parsed = JSON.parse(json);
      if (parsed && Array.isArray(parsed.sections) && parsed.sections.length > 0) {
        const totalEntries = parsed.sections.reduce((sum, s) =>
          sum + s.groups.reduce((gs, g) => gs + (g.entries ? g.entries.length : 0), 0), 0);
        const totalAoty = parsed.sections.reduce((sum, s) =>
          sum + s.groups.reduce((gs, g) => gs + (g.entries ? g.entries.filter(e => e.isAoty).length : 0), 0), 0);
        if (isDev()) logMsg('[Disk] 恢复成功: ' + totalEntries + ' 条, AOTY: ' + totalAoty);
        // 确保 1950s 分区存在（入口，不触碰现有数据）
        if (!parsed.sections.some(s => s.id === '1950s')) {
          parsed.sections.push({
            id: '1950s',
            title: '1950s',
            groups: [
              { name: 'Albums', entries: [] },
              { name: 'Singles', entries: [] }
            ]
          });
          if (isDev()) logMsg('[Disk] 已注入 1950s 空分区');
        }
        return parsed;
      }
      if (isDev()) logMsg('[Disk] 数据结构异常或为空，跳过');
    }
  } catch (e) {
    if (isDev()) logMsg('[Disk] 读取失败: ' + e);
  }
  return null;
}

// 桌面版：带重试的磁盘数据加载
async function loadDataFromDiskWithRetry(maxRetries) {
  maxRetries = maxRetries || 3;
  // 首次尝试前等待一小段时间，确保 Tauri IPC 完全就绪
  await new Promise(r => setTimeout(r, 100));
  for (let i = 0; i < maxRetries; i++) {
    if (i > 0) {
      if (isDev()) logMsg('[Disk] 重试 #' + i + '...');
      await new Promise(r => setTimeout(r, 300));
    }
    const data = await loadDataFromDisk();
    if (data) return data;
  }
  return null;
}

// ===== 下拉菜单 portal（挂到 body，保证 backdrop-filter 生效） =====

const _portalHome = new WeakMap();
const _openPortals = new Set();

function portalOpen(menu, anchor, opts = {}) {
  if (!menu || !anchor) return;
  if (!_portalHome.has(menu)) {
    _portalHome.set(menu, { parent: menu.parentNode, next: menu.nextSibling });
  }
  if (menu.parentElement !== document.body) {
    document.body.appendChild(menu);
  }
  menu.classList.add('portal-open');
  _openPortals.add(menu);
  if (opts.openClass) menu.classList.add(opts.openClass);

  const customSelectParent = (anchor.parentElement && anchor.parentElement.classList.contains('custom-select'))
    ? anchor.parentElement
    : (anchor.closest ? anchor.closest('.custom-select') : null);
  const rect = (customSelectParent ? customSelectParent.getBoundingClientRect() : null) || anchor.getBoundingClientRect();

  // 若处于 isReposition 高速同步模式，直接基于 anchor 视口几何单次精准赋值，绝不隐藏、不重设 0px、不清除宽度，做到真正的零延迟死死焊住
  if (opts.isReposition) {
    const gap = opts.gap ?? 6;
    const mh = menu.offsetHeight || 0;
    const mw = opts.matchAnchor ? Math.max(rect.width, opts.minWidth || 0) : (menu.offsetWidth || rect.width);
    let currentDir = menu.dataset.portalDir || opts.prefer || 'below';
    const spaceAbove = rect.top - gap;
    const spaceBelow = window.innerHeight - (rect.bottom + gap);

    // 严格避险动态翻转（单向视口边缘溢出触发，宽物理死区，彻底根除来回乱跳）：
    // 1. 若当前在上方 (above)：
    //    仅当顶部真正被顶出视口（距离顶部不足 12px），且下方空间能够接纳时，才跳到下方去
    if (currentDir === 'above') {
      const topOverflow = rect.top - mh - gap < 12;
      if (topOverflow && (spaceBelow >= Math.min(mh, 160) || spaceBelow > spaceAbove)) {
        currentDir = 'below';
      }
    }
    // 2. 若当前在下方 (below)：
    //    仅当底部真正被挤出视口（距离底部不足 12px），且上方空间能够接纳时，才跳到上方去
    else if (currentDir === 'below') {
      const bottomOverflow = rect.bottom + gap + mh > window.innerHeight - 12;
      if (bottomOverflow && (spaceAbove >= Math.min(mh, 160) || spaceAbove > spaceBelow)) {
        currentDir = 'above';
      }
    }
    menu.dataset.portalDir = currentDir;

    let top;
    if (currentDir === 'above') {
      top = rect.top - mh - gap;
    } else {
      top = rect.bottom + gap;
    }

    let left;
    if (opts.align === 'right') {
      left = rect.right - mw;
    } else if (opts.align === 'center') {
      left = rect.left + rect.width / 2 - mw / 2;
    } else {
      left = rect.left;
    }

    menu.style.top = top + 'px';
    menu.style.left = left + 'px';
    if (opts.matchAnchor) {
      menu.style.width = mw + 'px';
      menu.style.minWidth = mw + 'px';
      menu.style.maxWidth = mw + 'px';
    }

    // 同步立即更新滚动条，杜绝延迟脱节
    if (menu.__macScrollbar) {
      menu.__macScrollbar.update();
    }
    return;
  }

  // ===== 首次打开模式 =====
  menu.style.visibility = 'hidden';
  menu.style.top = '0px';
  menu.style.left = '0px';
  menu.style.right = 'auto';
  menu.style.bottom = 'auto';
  menu.style.width = '';
  menu.style.minWidth = '';
  menu.style.maxWidth = '';

  let mw;
  if (opts.matchAnchor) {
    mw = Math.max(rect.width, opts.minWidth || 0);
    menu.style.boxSizing = 'border-box';
    menu.style.width = mw + 'px';
    menu.style.minWidth = mw + 'px';
    menu.style.maxWidth = mw + 'px';
  } else if (opts.minWidth != null) {
    menu.style.minWidth = opts.minWidth + 'px';
    mw = Math.max(menu.offsetWidth || 0, opts.minWidth);
  } else {
    mw = menu.offsetWidth || rect.width || 140;
  }
  if (opts.maxWidth != null && !opts.matchAnchor) {
    menu.style.maxWidth = opts.maxWidth + 'px';
    mw = Math.min(mw, opts.maxWidth);
  }

  const mh = menu.offsetHeight || 0;
  const gap = opts.gap ?? 6;
  const prefer = opts.prefer || 'below'; // below | above | auto

  let chosenDir = prefer;
  let top;
  if (prefer === 'above') {
    top = rect.top - mh - gap;
    if (top < 8) {
      top = rect.bottom + gap;
      chosenDir = 'below';
    } else {
      chosenDir = 'above';
    }
  } else if (prefer === 'auto') {
    const below = rect.bottom + gap;
    const above = rect.top - mh - gap;
    if (below + mh <= window.innerHeight - 8 || above < 8) {
      top = below;
      chosenDir = 'below';
    } else {
      top = above;
      chosenDir = 'above';
    }
  } else {
    top = rect.bottom + gap;
    if (top + mh > window.innerHeight - 8 && rect.top - mh - gap >= 8) {
      top = rect.top - mh - gap;
      chosenDir = 'above';
    } else {
      chosenDir = 'below';
    }
  }

  menu.dataset.portalDir = chosenDir;

  let left;
  if (opts.align === 'right') {
    left = rect.right - mw;
  } else if (opts.align === 'center') {
    left = rect.left + rect.width / 2 - mw / 2;
  } else {
    left = rect.left;
  }
  left = Math.max(8, Math.min(left, window.innerWidth - mw - 8));

  menu.style.top = top + 'px';
  menu.style.left = left + 'px';
  menu.style.visibility = '';

  // 挂载专属 macOS 滚动条并立即同步定位
  if (menu.scrollHeight > menu.clientHeight + 4) {
    attachMacScrollbar(menu, { follow: true, id: 'portalTrack_' + (menu.id || 'menu') });
    menu.__macScrollbar?.update();
  }
}

function portalClose(menu, opts = {}) {
  if (!menu) return;
  menu.classList.remove('portal-open');
  _openPortals.delete(menu);
  menu.dataset.portalDir = '';
  if (opts.openClass) menu.classList.remove(opts.openClass);

  const pTrack = document.getElementById('portalTrack_' + (menu.id || 'menu'));
  if (pTrack) pTrack.style.display = 'none';

  menu.style.top = '';
  menu.style.left = '';
  menu.style.right = '';
  menu.style.bottom = '';
  menu.style.width = '';
  menu.style.minWidth = '';
  menu.style.maxWidth = '';
  menu.style.boxSizing = '';
  menu.style.visibility = '';
  const home = _portalHome.get(menu);
  if (home && home.parent && menu.parentElement === document.body) {
    if (home.next && home.next.parentNode === home.parent) {
      home.parent.insertBefore(menu, home.next);
    } else {
      home.parent.appendChild(menu);
    }
  }
}

function closeAllDropdowns() {
  const score = document.getElementById('scoreFilter');
  const tag = document.getElementById('tagFilter');
  const section = document.getElementById('editSectionSelect');
  const mustHear = document.getElementById('mustHearPopover');
  const mustHearSelect = document.getElementById('mustHearSelect');
  const settings = document.getElementById('settingsSelect');
  if (score) score.classList.remove('open');
  if (tag) tag.classList.remove('open');
  if (section) section.classList.remove('open');
  if (mustHearSelect) mustHearSelect.classList.remove('open');
  if (settings) settings.classList.remove('open');

  portalClose(document.getElementById('scoreFilterMenu'));
  portalClose(document.getElementById('tagFilterMenu'));
  portalClose(document.getElementById('editSectionMenu'));
  portalClose(mustHear, { openClass: 'open' });
  const cloudImport = document.getElementById('cloudImportPopover');
  const cloudImportSelect = document.getElementById('cloudImportSelect');
  if (cloudImportSelect) cloudImportSelect.classList.remove('open');
  if (cloudImport) portalClose(cloudImport, { openClass: 'open' });
  closeSettingsMenu();
}

function openSettingsMenu() {
  const select = document.getElementById('settingsSelect');
  const menu = document.getElementById('settingsMenu');
  const btn = document.getElementById('settingsBtn');
  if (!select || !menu || !btn) return;
  select.classList.add('open');
  // 设置菜单保持自身 min-width（CSS 200/240），不跟按钮同宽
  portalOpen(menu, btn, { openClass: 'open', align: 'right', prefer: 'below' });
  syncSettingsToggles();
}

function closeSettingsMenu() {
  const select = document.getElementById('settingsSelect');
  const menu = document.getElementById('settingsMenu');
  if (select) select.classList.remove('open');
  portalClose(menu, { openClass: 'open' });
}

// ===== 开关圆圈自主脱离判定（Apple 级物理交互：保持高亮悬浮滑过去后再变回原样） =====
function initToggleDisengage() {
  document.addEventListener('change', (e) => {
    const input = e.target;
    if (!input || input.type !== 'checkbox') return;
    const wrap = input.closest('.toggle-switch');
    if (!wrap) return;
    const knob = wrap.querySelector('.toggle-knob');
    if (!knob) return;

    // 清理该 knob 上已存在的旧脱离监听与定时器（防止快速连击冲突）
    if (knob._disengageCleanup) {
      knob._disengageCleanup();
      knob._disengageCleanup = null;
    }
    if (knob._disengageTimer) {
      clearTimeout(knob._disengageTimer);
      knob._disengageTimer = null;
    }

    // 确保在滑动开始与滑行全程保持高亮破框悬浮（scale: 1.22 + 环境散射高光）
    knob.classList.remove('disengaged');
    let hasMovedToNewKnob = false;

    // 滑动期间若用户有真实鼠标移动，检测是否主动追随触碰了新圆圈
    const onInterimMove = (ev) => {
      const hit = document.elementFromPoint(ev.clientX, ev.clientY);
      if (hit === knob) {
        hasMovedToNewKnob = true;
      }
    };
    window.addEventListener('pointermove', onInterimMove, { passive: true });

    // 核心物理交互：保持高亮悬浮滑向对侧（0.32s），到位后保持一小段时间（约 80ms），总计 400ms 后检查
    knob._disengageTimer = setTimeout(() => {
      knob._disengageTimer = null;
      window.removeEventListener('pointermove', onInterimMove);
      if (!wrap.isConnected) return;

      // 若滑到位后光标未移动更新去触碰新圆圈，自主脱离判定，自然平滑缩回常态并熄灭光晕
      if (!hasMovedToNewKnob) {
        knob.classList.add('disengaged');

        const onMove = (ev) => {
          if (!wrap.isConnected) {
            cleanup();
            return;
          }
          const hit = document.elementFromPoint(ev.clientX, ev.clientY);
          if (hit === knob) {
            // 光标物理移动并重新触碰新圆圈，恢复悬浮能力
            cleanup();
          } else {
            // 光标移出当前开关，交还浏览器默认 hover 机制
            const hitWrap = hit ? hit.closest('.toggle-switch') : null;
            if (hitWrap !== wrap) {
              cleanup();
            }
          }
        };

        const cleanup = () => {
          knob.classList.remove('disengaged');
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerleave', cleanup);
          knob._disengageCleanup = null;
        };

        knob._disengageCleanup = cleanup;
        window.addEventListener('pointermove', onMove, { passive: true });
        window.addEventListener('pointerleave', cleanup, { passive: true });
      }
    }, 400);
  });
}

function openAnchoredMenu(selectId, menuId, triggerId, opts = {}) {
  const select = document.getElementById(selectId);
  const menu = document.getElementById(menuId);
  const trigger = document.getElementById(triggerId);
  if (!select || !menu || !trigger) return;
  select.classList.add('open');
  portalOpen(menu, trigger, opts);
}

function repositionOpenPortals() {
  if (document.getElementById('settingsSelect')?.classList.contains('open')) {
    const menu = document.getElementById('settingsMenu');
    const btn = document.getElementById('settingsBtn');
    if (menu && btn) portalOpen(menu, btn, { openClass: 'open', align: 'right', prefer: 'below', isReposition: true });
  }
  if (document.getElementById('scoreFilter')?.classList.contains('open')) {
    portalOpen(document.getElementById('scoreFilterMenu'), document.getElementById('scoreFilterTrigger'), {
      align: 'left', prefer: 'below', matchAnchor: true, isReposition: true
    });
  }
  if (document.getElementById('tagFilter')?.classList.contains('open')) {
    portalOpen(document.getElementById('tagFilterMenu'), document.getElementById('tagFilterTrigger'), {
      align: 'left', prefer: 'below', matchAnchor: true, isReposition: true
    });
  }
  if (document.getElementById('editSectionSelect')?.classList.contains('open')) {
    const trigger = document.getElementById('editSectionTrigger');
    const menu = document.getElementById('editSectionMenu');
    if (trigger && menu) {
      const rect = trigger.getBoundingClientRect();
      const modal = document.querySelector('#editModal .modal');
      const modalRect = modal?.getBoundingClientRect();
      // 触发框滚出弹窗可视区时关闭
      const outOfView = !modalRect ||
        rect.bottom < modalRect.top + 8 ||
        rect.top > modalRect.bottom - 8 ||
        rect.right < modalRect.left + 8 ||
        rect.left > modalRect.right - 8;
      if (outOfView) {
        document.getElementById('editSectionSelect').classList.remove('open');
        portalClose(menu);
      } else {
        portalOpen(menu, trigger, { align: 'left', prefer: 'below', matchAnchor: true, isReposition: true });
      }
    }
  }
  if (document.getElementById('mustHearPopover')?.classList.contains('portal-open')) {
    openMustHearPopover({ isReposition: true });
  }
  // 封面移除确认
  const coverDd = document.getElementById('coverRemoveDropdown');
  if (coverDd && (coverDd.classList.contains('active') || coverDd.classList.contains('portal-open'))) {
    const btn = document.querySelector('[data-action="cover-remove"]');
    if (btn) {
      const rect = btn.getBoundingClientRect();
      const modal = document.querySelector('#editModal .modal');
      const modalRect = modal?.getBoundingClientRect();
      const outOfView = !modalRect ||
        rect.bottom < modalRect.top + 8 ||
        rect.top > modalRect.bottom - 8;
      if (outOfView) {
        portalClose(coverDd, { openClass: 'active' });
      } else {
        portalOpen(coverDd, btn, { openClass: 'active', align: 'center', prefer: 'above', gap: 6, isReposition: true });
      }
    }
  }
}

function syncPortalsImmediate(e) {
  if (_openPortals.size === 0) return;
  // 若事件来源于打开的 portal 自身内部滚动（如在分区选项列表内滚动），不重新定位外框
  if (e && e.target) {
    const t = e.target;
    if (t.classList?.contains('portal-open') || t.closest?.('.portal-open') || t.closest?.('.mac-scrollbar-track')) {
      return;
    }
  }
  repositionOpenPortals();
}
window.__syncPortalsImmediate = syncPortalsImmediate;

let _portalRepositionRaf = 0;
function schedulePortalReposition() {
  if (_openPortals.size === 0) return;
  if (_portalRepositionRaf) return;
  _portalRepositionRaf = requestAnimationFrame(() => {
    _portalRepositionRaf = 0;
    repositionOpenPortals();
  });
}

function openMustHearPopover(opts = {}) {
  const select = document.getElementById('mustHearSelect');
  const popover = document.getElementById('mustHearPopover');
  const trigger = document.getElementById('mustHearTrigger');
  if (!popover || !trigger) return;
  if (select) select.classList.add('open');
  // 与按钮同宽，左对齐
  portalOpen(popover, trigger, {
    openClass: 'open',
    align: 'left',
    matchAnchor: true,
    prefer: 'below',
    ...opts
  });
}

function openBatchMenu(menuId, triggerEl) {
  const menu = document.getElementById(menuId);
  if (!menu || !triggerEl) return;
  // 标签 140 / 移动 180，交给 CSS min-width，不强制跟按钮同宽
  portalOpen(menu, triggerEl, {
    openClass: 'active',
    align: 'center',
    prefer: 'above',
    gap: 8
  });
}

function closeBatchDropdowns() {
  ['batchTagAddMenu', 'batchTagRemoveMenu', 'batchMoveMenu'].forEach(id => {
    portalClose(document.getElementById(id), { openClass: 'active' });
  });
}

// ===== 初始化入口 =====

async function init() {
  if (isDev()) logMsg('[Init] === 应用启动 ===');
  if (isDev()) logMsg('[Init] __TAURI__: ' + !!window.__TAURI__);
  applyLang();
  applyTheme();

  let needsInitialSave = false;

  try {
    // 桌面版：优先从磁盘加载（最新数据源）
    if (window.__TAURI__) {
      if (isDev()) logMsg('[Init] 桌面版：优先从磁盘加载');
      const diskData = await loadDataFromDiskWithRetry(3);
      if (diskData) {
        appData = diskData;
        // 关键优化：非阻塞异步将磁盘数据同步在 localStorage，绝不卡慢首屏渲染
        if ('requestIdleCallback' in window) {
          requestIdleCallback(() => {
            try { localStorage.setItem(getStorageKey(), JSON.stringify(appData)); } catch (_) {}
          });
        } else {
          setTimeout(() => {
            try { localStorage.setItem(getStorageKey(), JSON.stringify(appData)); } catch (_) {}
          }, 600);
        }
        if (isDev()) logMsg('[Init] 磁盘数据已载入内存');
      } else {
        // 磁盘无数据，尝试 localStorage
        if (isDev()) logMsg('[Init] 磁盘无数据，尝试 localStorage');
        const savedData = loadData();
        const hasEntries = savedData && savedData.sections && savedData.sections.some(s =>
          s.groups && s.groups.some(g => g.entries && g.entries.length > 0));
        if (hasEntries) {
          appData = savedData;
          // 确保 1950s 分区存在
          if (!appData.sections.some(s => s.id === '1950s')) {
            appData.sections.push({ id: '1950s', title: '1950s', groups: [{ name: 'Albums', entries: [] }, { name: 'Singles', entries: [] }] });
          }
          needsInitialSave = true;
        } else {
          // 两者都没有，检查磁盘文件是否存在（可能读取失败）
          let hasDiskFile = false;
          try {
            hasDiskFile = await window.__TAURI__.core.invoke('check_disk_data');
          } catch (_) {}
          if (isDev()) logMsg('[Init] 磁盘加载失败, hasDiskFile:' + hasDiskFile);
          if (hasDiskFile) {
            document.getElementById('contentArea').innerHTML =
              '<div style="padding:40px;text-align:center;color:var(--text-secondary)">' +
              '<p style="font-size:18px;margin-bottom:8px">数据加载失败</p>' +
              '<p>磁盘数据文件存在但无法读取，请尝试重新启动应用</p>' +
              '<p style="margin-top:12px;font-size:12px;opacity:0.6">AppData/Roaming/com.xan.music-ratings/music-data.json</p>' +
              '</div>';
            return;
          }
          // 使用内置数据（纯净年份结构，0张预置卡片）
          if (__MUSIC_DATA__ && __MUSIC_DATA__.sections && __MUSIC_DATA__.sections.length > 0) {
            appData = JSON.parse(JSON.stringify(__MUSIC_DATA__));
            if (isDev()) logMsg('[Init] 使用内置纯净年份结构');
            if (!appData.sections.some(s => s.id === '1950s')) {
              appData.sections.push({ id: '1950s', title: '1950s', groups: [{ name: 'Albums', entries: [] }, { name: 'Singles', entries: [] }] });
            }
            needsInitialSave = true;
          } else {
            appData = { meta: { title: "Xan's Music Ratings", lastUpdated: new Date().toISOString().slice(0, 10) }, sections: [] };
          }
        }
      }
    } else {
      // 网页版：localStorage 优先
      const savedData = loadData();
      const hasEntries = savedData && savedData.sections && savedData.sections.some(s =>
        s.groups && s.groups.some(g => g.entries && g.entries.length > 0));
      if (hasEntries) {
        appData = savedData;
      } else if (__MUSIC_DATA__ && __MUSIC_DATA__.sections && __MUSIC_DATA__.sections.length > 0) {
        appData = __MUSIC_DATA__;
        needsInitialSave = true;
      } else {
        const resp = await fetch('data.json');
        const fetched = await resp.json();
        if (fetched && fetched.sections && fetched.sections.length > 0) {
          appData = fetched;
          needsInitialSave = true;
        } else {
          appData = { meta: { title: "Xan's Music Ratings", lastUpdated: new Date().toISOString().slice(0, 10) }, sections: [] };
        }
      }
    }
    if (migrateVolSections()) needsInitialSave = true;
    if (ensureDefaultGroups()) needsInitialSave = true;
    if (typeof sanitizeAndAlignSections === 'function' && sanitizeAndAlignSections(appData)) needsInitialSave = true;
    // 关键优化：仅当数据首次生成或结构迁移时才在启动时保存，避免每次正常冷启动多余的写盘阻塞
    if (needsInitialSave && hasRealData(appData)) {
      await saveData();
    } else {
      if (isDev()) logMsg('[Init] 数据已处于最新状态，跳过冷启动多余保存');
    }
  } catch (e) {
    console.error('Init error:', e);
    document.getElementById('contentArea').innerHTML =
      '<div style="padding:40px;text-align:center;color:var(--text-secondary)">' +
      '<p style="font-size:18px;margin-bottom:8px">' + t('error.loadData') + '</p>' +
      '<p>' + t('error.loadDataHint') + '</p>';
    return;
  }

  buildEntryIndex();
  renderSidebar();
  renderContent();
  setupScrollSync();

  // 挂载全 DOM macOS 专属覆盖式平滑滚动条（支持鼠标拖拽，完全杜绝系统原生光标劫持）
  attachMacScrollbar(document.getElementById('sidebarNav'), { parent: document.querySelector('.sidebar'), id: 'sidebarScrollTrack', sidebar: true });
  attachMacScrollbar(document.getElementById('mainContent'), { fixed: true, mainContent: true, id: 'mainContentScrollTrack' });

  bindStaticButtons();
  bindScoreFilter();
  bindTagFilter();
  bindSectionSelector();
  bindSearch();
  bindMustHear();
  if (window.CloudImport) window.CloudImport.init();
  bindSidebar();
  bindTrackList();
  bindModalTrackButtons();
  bindContentArea();
  setupCoverEvents();
  if (window.__TAURI__) {
    setupFpsMonitor();
    // 关键优化：首屏初始化与绘制完成后，通知 Tauri 窗口立即呈现（0 白屏、0 闪烁瞬开）
    requestAnimationFrame(() => {
      window.__TAURI__.core.invoke('show_main_window').catch(() => {});
    });
    // 首屏渲染完成后 1.5 秒静默回收初始阶段峰值内存
    setTimeout(() => {
      window.__TAURI__.core.invoke('trim_memory').catch(() => {});
    }, 1500);
  }

  // 后台空闲时预加载系统字体列表，使用户点开字体设置弹窗时零延迟即开
  if ('requestIdleCallback' in window) {
    requestIdleCallback(() => { fetchAvailableFonts(); }, { timeout: 2000 });
  } else {
    setTimeout(() => { fetchAvailableFonts(); }, 500);
  }
}

// ===== 事件绑定：工具栏按钮 / 弹窗按钮 =====

function bindStaticButtons() {
  document.querySelector('[data-action="export-json"]').addEventListener('click', exportJSON);
  document.querySelector('[data-action="import-json"]').addEventListener('click', importJSON);
  document.getElementById('searchNextBtn').addEventListener('click', goToNextResult);
  document.getElementById('searchPrevBtn').addEventListener('click', goToPrevResult);
  document.querySelector('[data-action="add-album"]').addEventListener('click', openAddModal);
  document.querySelector('[data-action="add-disc"]').addEventListener('click', addDisc);
  document.querySelector('[data-action="modal-cancel"]').addEventListener('click', closeModal);
  document.getElementById('deleteBtn').addEventListener('click', deleteEntry);
  document.querySelector('[data-action="modal-save"]').addEventListener('click', saveEntry);
  const editReviewInput = document.getElementById('editReview');
  if (editReviewInput) {
    const onReviewChanged = () => {
      updateReviewWordCount();
      syncReviewTextareaHeight({ onInput: true });
    };
    editReviewInput.addEventListener('input', onReviewChanged);
    editReviewInput.addEventListener('compositionend', onReviewChanged);

    // 监听用户手动纵向拉伸乐评框，按当前专辑卡片 ID 独立记忆高度，卡片间互不影响
    editReviewInput.addEventListener('pointerdown', () => {
      _reviewManualDragStartH = editReviewInput.offsetHeight;
    });
    window.addEventListener('pointerup', () => {
      if (_reviewManualDragStartH === null) return;
      const startH = _reviewManualDragStartH;
      _reviewManualDragStartH = null;
      editReviewInput.style.width = '';
      if (!document.getElementById('editModal')?.classList.contains('active')) return;
      const newH = editReviewInput.offsetHeight;
      const changedByDrag = Math.abs(newH - startH) > 2 &&
        (_lastAutoReviewHeight === null || Math.abs(newH - _lastAutoReviewHeight) > 2);
      if (changedByDrag && currentReviewEntryId) {
        setReviewBoxHeight(currentReviewEntryId, newH);
        _lastAutoReviewHeight = newH;
        document.getElementById('editModalBody')?.__macScrollbar?.update();
      }
    });
  }
  document.getElementById('pasteBtn').addEventListener('click', () => {
    if (clipboardEntry) {
      pasteEntry();
    } else {
      showAlert(currentLang === 'zh' ? '剪贴板为空，请先复制一张卡片' : 'Clipboard is empty. Copy a card first.');
    }
  });

  // 分数 Stepper 微调按钮（支持单击与长按连续步进）
  function setupStepper(btnSelector, inputId, delta, min = 0, max = 100, defaultVal = 0) {
    const btn = document.querySelector(btnSelector);
    if (!btn) return;
    const step = () => {
      const input = document.getElementById(inputId);
      if (!input) return;
      let val = parseInt(input.value, 10);
      if (isNaN(val)) {
        val = delta > 0 ? (defaultVal + delta) : defaultVal;
      } else {
        val = Math.max(min, Math.min(max, val + delta));
      }
      input.value = String(val);
      input.setAttribute('value', String(val));
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    };

    let timer = null;
    let interval = null;
    const start = (e) => {
      e.preventDefault();
      const input = document.getElementById(inputId);
      if (input && document.activeElement !== input) {
        input.focus();
      }
      step();
      timer = setTimeout(() => {
        interval = setInterval(step, 80);
      }, 350);
    };
    const stop = () => {
      if (timer) clearTimeout(timer);
      if (interval) clearInterval(interval);
      timer = null;
      interval = null;
    };
    btn.addEventListener('pointerdown', start);
    btn.addEventListener('pointerup', stop);
    btn.addEventListener('pointerleave', stop);
    btn.addEventListener('pointercancel', stop);
    btn.addEventListener('click', (e) => e.preventDefault());
  }

  setupStepper('[data-action="score-step-up"]', 'editScore', 1, 0, 100, 0);
  setupStepper('[data-action="score-step-down"]', 'editScore', -1, 0, 100, 0);
  setupStepper('[data-action="must-hear-step-up"]', 'mustHearInput', 1, 0, 100, 80);
  setupStepper('[data-action="must-hear-step-down"]', 'mustHearInput', -1, 0, 100, 80);

  // 必听阈值回车快捷保存
  document.getElementById('mustHearInput')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      document.getElementById('mustHearSave')?.click();
    }
  });

  // 设置按钮
  document.getElementById('settingsBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    const select = document.getElementById('settingsSelect');
    const wasOpen = select.classList.contains('open');
    closeAllDropdowns();
    if (!wasOpen) openSettingsMenu();
  });
  // 菜单内点击不关闭
  const settingsMenuEl = document.getElementById('settingsMenu');
  if (settingsMenuEl) {
    settingsMenuEl.addEventListener('click', (e) => e.stopPropagation());
  }
  window.addEventListener('resize', schedulePortalReposition);
  // 编辑弹窗内滚动时，portal 下拉死死焊住触发框（零延迟即时同步）
  const editModalEl = document.getElementById('editModal');
  const editModalBody = document.getElementById('editModalBody');
  if (editModalBody) {
    editModalBody.addEventListener('scroll', syncPortalsImmediate, { passive: true });
  }
  if (editModalEl) {
    editModalEl.addEventListener('scroll', syncPortalsImmediate, { passive: true, capture: true });
  }
  // 主内容区滚动时也同步工具栏下拉
  const mainContent = document.getElementById('mainContent');
  if (mainContent) {
    mainContent.addEventListener('scroll', syncPortalsImmediate, { passive: true });
  }
  window.addEventListener('scroll', syncPortalsImmediate, { passive: true, capture: true });
  document.getElementById('settingsThemeToggle').addEventListener('change', () => { toggleTheme(); });
  document.getElementById('settingsStyleToggle').addEventListener('change', () => { toggleStyle(); });
  document.getElementById('settingsFpsToggle')?.addEventListener('change', (e) => {
    setFpsMonitorEnabled(e.target.checked);
  });

  // 全局开关圆圈自主脱离判定（滑走即脱离 hover 判定，光标重回新圆圈时恢复）
  initToggleDisengage();

  // 点击判定严格绑定在开关白色圆圈（.toggle-knob）本身，移除整行与文字点击绑定
  document.querySelector('[data-action="settings-lang"]').addEventListener('click', () => { toggleLang(); });
  document.querySelector('[data-action="settings-font"]')?.addEventListener('click', () => { openFontSettingsModal(); });
  document.querySelector('[data-action="font-save"]')?.addEventListener('click', saveFontSettings);
  document.querySelector('[data-action="font-cancel"]')?.addEventListener('click', closeFontSettingsModal);
  document.querySelector('[data-action="font-reset"]')?.addEventListener('click', resetFontSettings);

  const fontSlider = document.getElementById('fontWeightSlider');
  if (fontSlider) {
    fontSlider.addEventListener('input', (e) => {
      updateFontWeightSliderUI(Number(e.target.value));
    });
  }

  const fontSearch = document.getElementById('fontSearchInput');
  if (fontSearch) {
    fontSearch.addEventListener('input', (e) => {
      renderFontList(e.target.value);
    });
  }

  const fontTabs = document.getElementById('fontCategoryTabs');
  if (fontTabs) {
    fontTabs.addEventListener('click', (e) => {
      const btn = e.target.closest('.font-tab');
      if (!btn || !btn.dataset.tab) return;
      switchFontTab(btn.dataset.tab);
    });
  }

  const fontListEl = document.getElementById('fontList');
  if (fontListEl) {
    fontListEl.addEventListener('click', (e) => {
      const item = e.target.closest('.font-item');
      if (!item) return;
      const font = item.dataset.font || 'default';
      if (_currentFontTab === 'zh' && currentLang !== 'en') {
        _modalSelectedZhFont = font;
      } else {
        _modalSelectedEnFont = font;
      }
      document.querySelectorAll('#fontList .font-item').forEach(el => {
        el.classList.toggle('active', el === item);
      });
      updateFontPreviewCard();
    });
  }


  // 背景色调（仅浅色）
  const bgHuePresets = document.getElementById('bgHuePresets');
  if (bgHuePresets) {
    bgHuePresets.addEventListener('click', (e) => {
      const swatch = e.target.closest('[data-action="bg-hue-preset"]');
      if (!swatch) return;
      e.stopPropagation();
      const hue = swatch.dataset.hue;
      setBgHue(hue === 'default' ? 'default' : Number(hue));
    });
  }
  const bgHueSlider = document.getElementById('bgHueSlider');
  if (bgHueSlider) {
    bgHueSlider.addEventListener('input', (e) => {
      e.stopPropagation();
      setBgHue(Number(e.target.value));
    });
    bgHueSlider.addEventListener('click', (e) => e.stopPropagation());
    bgHueSlider.addEventListener('pointerdown', (e) => e.stopPropagation());
  }
  const bgHueReset = document.getElementById('bgHueReset');
  if (bgHueReset) {
    bgHueReset.addEventListener('click', (e) => {
      e.stopPropagation();
      setBgHue('default');
    });
  }

  // 批量操作按钮
  document.querySelector('[data-action="settings-batch"]').addEventListener('click', () => { toggleBatchMode(); });
  document.querySelector('[data-action="cancel-batch"]').addEventListener('click', cancelBatchMode);
  document.querySelector('[data-action="batch-select-all"]').addEventListener('click', batchSelectAll);
  document.querySelector('[data-action="batch-deselect-all"]').addEventListener('click', batchDeselectAll);
  document.querySelector('[data-action="batch-delete"]').addEventListener('click', batchDelete);

  // 批量下拉菜单切换
  document.querySelector('[data-action="batch-toggle-tag-add"]').addEventListener('click', (e) => {
    e.stopPropagation();
    const menu = document.getElementById('batchTagAddMenu');
    const wasOpen = menu.classList.contains('active') || menu.classList.contains('portal-open');
    closeBatchDropdowns();
    if (!wasOpen) openBatchMenu('batchTagAddMenu', e.currentTarget);
  });

  document.querySelector('[data-action="batch-toggle-tag-remove"]').addEventListener('click', (e) => {
    e.stopPropagation();
    const menu = document.getElementById('batchTagRemoveMenu');
    const wasOpen = menu.classList.contains('active') || menu.classList.contains('portal-open');
    closeBatchDropdowns();
    if (!wasOpen) openBatchMenu('batchTagRemoveMenu', e.currentTarget);
  });

  document.querySelector('[data-action="batch-toggle-move"]').addEventListener('click', (e) => {
    e.stopPropagation();
    const menu = document.getElementById('batchMoveMenu');
    const wasOpen = menu.classList.contains('active') || menu.classList.contains('portal-open');
    closeBatchDropdowns();
    if (!wasOpen) {
      populateBatchMoveMenu();
      openBatchMenu('batchMoveMenu', e.currentTarget);
    }
  });

  // 标签下拉菜单点击事件
  document.getElementById('batchTagAddMenu').addEventListener('click', (e) => {
    e.stopPropagation();
    const item = e.target.closest('.batch-dropdown-item');
    if (item) batchAddTag(item.dataset.tag);
  });

  document.getElementById('batchTagRemoveMenu').addEventListener('click', (e) => {
    e.stopPropagation();
    const item = e.target.closest('.batch-dropdown-item');
    if (item) batchRemoveTag(item.dataset.tag);
  });

  // 点击外部关闭下拉菜单
  document.addEventListener('click', (e) => {
    // 若点击发生在任何自定义滚动条（轨道、滑块、portal 关联滚动条）上，直接跳过，绝不关闭任何下拉浮层
    if (
      e.target.closest('.mac-scrollbar-track') ||
      e.target.closest('.mac-scrollbar-thumb') ||
      e.target.closest('[id^="portalTrack_"]') ||
      e.target.closest('[id^="track_"]')
    ) {
      return;
    }
    if (
      !e.target.closest('.batch-dropdown') &&
      !e.target.closest('.batch-dropdown-menu')
    ) {
      closeBatchDropdowns();
    }
    if (
      !e.target.closest('#settingsBtn') &&
      !e.target.closest('#settingsMenu') &&
      document.getElementById('settingsSelect')?.classList.contains('open')
    ) {
      closeSettingsMenu();
    }
    if (
      !e.target.closest('#scoreFilter') &&
      !e.target.closest('#scoreFilterMenu') &&
      document.getElementById('scoreFilter')?.classList.contains('open')
    ) {
      document.getElementById('scoreFilter').classList.remove('open');
      portalClose(document.getElementById('scoreFilterMenu'));
    }
    if (
      !e.target.closest('#tagFilter') &&
      !e.target.closest('#tagFilterMenu') &&
      document.getElementById('tagFilter')?.classList.contains('open')
    ) {
      document.getElementById('tagFilter').classList.remove('open');
      portalClose(document.getElementById('tagFilterMenu'));
    }
    const secTrack = document.getElementById('portalTrack_editSectionMenu');
    if (
      !e.target.closest('#editSectionSelect') &&
      !e.target.closest('#editSectionMenu') &&
      (!secTrack || !secTrack.contains(e.target)) &&
      document.getElementById('editSectionSelect')?.classList.contains('open')
    ) {
      document.getElementById('editSectionSelect').classList.remove('open');
      portalClose(document.getElementById('editSectionMenu'));
    }
    if (
      !e.target.closest('#mustHearSelect') &&
      !e.target.closest('#mustHearPopover') &&
      (document.getElementById('mustHearPopover')?.classList.contains('open') ||
        document.getElementById('mustHearPopover')?.classList.contains('portal-open') ||
        document.getElementById('mustHearSelect')?.classList.contains('open'))
    ) {
      const input = document.getElementById('mustHearInput');
      const toggle = document.getElementById('mustHearToggle');
      if (input) input.value = mustHearThreshold;
      if (toggle) toggle.checked = mustHearEnabled;
      const select = document.getElementById('mustHearSelect');
      if (select) select.classList.remove('open');
      portalClose(document.getElementById('mustHearPopover'), { openClass: 'open' });
    }
    if (
      !e.target.closest('#cloudImportSelect') &&
      !e.target.closest('#cloudImportPopover') &&
      (document.getElementById('cloudImportPopover')?.classList.contains('open') ||
        document.getElementById('cloudImportPopover')?.classList.contains('portal-open') ||
        document.getElementById('cloudImportSelect')?.classList.contains('open'))
    ) {
      const select = document.getElementById('cloudImportSelect');
      if (select) select.classList.remove('open');
      portalClose(document.getElementById('cloudImportPopover'), { openClass: 'open' });
    }
  });
}

// ===== 事件绑定：分数筛选下拉 =====

function bindScoreFilter() {
  const trigger = document.getElementById('scoreFilterTrigger');
  const menu = document.getElementById('scoreFilterMenu');
  const select = document.getElementById('scoreFilter');

  trigger.addEventListener('click', (e) => {
    e.stopPropagation();
    const wasOpen = select.classList.contains('open');
    closeAllDropdowns();
    if (!wasOpen) openAnchoredMenu('scoreFilter', 'scoreFilterMenu', 'scoreFilterTrigger', { align: 'left', prefer: 'below', matchAnchor: true });
  });

  menu.addEventListener('click', (e) => {
    e.stopPropagation();
    const opt = e.target.closest('.custom-select-option');
    if (!opt) return;
    menu.querySelectorAll('.custom-select-option').forEach(o => o.classList.remove('active'));
    opt.classList.add('active');
    trigger.textContent = opt.textContent;
    currentScoreFilter = opt.dataset.value;
    applyFilters();
    select.classList.remove('open');
    portalClose(menu);
  });
}

// ===== 事件绑定：标签筛选下拉（多选） =====

function bindTagFilter() {
  const trigger = document.getElementById('tagFilterTrigger');
  const menu = document.getElementById('tagFilterMenu');
  const select = document.getElementById('tagFilter');

  trigger.addEventListener('click', (e) => {
    e.stopPropagation();
    const wasOpen = select.classList.contains('open');
    closeAllDropdowns();
    if (!wasOpen) openAnchoredMenu('tagFilter', 'tagFilterMenu', 'tagFilterTrigger', { align: 'left', prefer: 'below', matchAnchor: true });
  });

  menu.addEventListener('click', (e) => {
    e.stopPropagation();
    const opt = e.target.closest('.custom-select-option');
    if (!opt) return;
    const val = opt.dataset.value;

    if (val === 'all') {
      menu.querySelectorAll('.custom-select-option').forEach(o => o.classList.remove('active'));
      opt.classList.add('active');
      currentFilter = [];
    } else {
      menu.querySelector('[data-value="all"]').classList.remove('active');
      opt.classList.toggle('active');
      const selected = [...menu.querySelectorAll('.custom-select-option.active:not([data-value="all"])')];
      if (selected.length === 0) {
        menu.querySelector('[data-value="all"]').classList.add('active');
        currentFilter = [];
      } else {
        currentFilter = selected.map(o => o.dataset.value);
      }
    }

    const activeCount = currentFilter.length;
    trigger.textContent = activeCount === 0 ? t('toolbar.allTags') : activeCount + (currentLang === 'zh' ? ' 个标签' : ' tag' + (activeCount > 1 ? 's' : ''));
    applyFilters();
    // 多选保持展开，重新定位
    portalOpen(menu, trigger, { align: 'left', prefer: 'below', matchAnchor: true });
  });
}

// ===== 事件绑定：编辑弹窗内的分组选择器 =====

function bindSectionSelector() {
  const select = document.getElementById('editSectionSelect');
  const trigger = document.getElementById('editSectionTrigger');
  const menu = document.getElementById('editSectionMenu');

  trigger.addEventListener('click', (e) => {
    e.stopPropagation();
    const wasOpen = select.classList.contains('open');
    // 只关其他，不关自己
    document.getElementById('scoreFilter')?.classList.remove('open');
    document.getElementById('tagFilter')?.classList.remove('open');
    document.getElementById('settingsSelect')?.classList.remove('open');
    portalClose(document.getElementById('scoreFilterMenu'));
    portalClose(document.getElementById('tagFilterMenu'));
    portalClose(document.getElementById('mustHearPopover'), { openClass: 'open' });
    closeSettingsMenu();
    if (wasOpen) {
      select.classList.remove('open');
      portalClose(menu);
    } else {
      select.classList.add('open');
      portalOpen(menu, trigger, { align: 'left', prefer: 'below', matchAnchor: true });
    }
  });

  menu.addEventListener('click', (e) => {
    e.stopPropagation();
    const opt = e.target.closest('.custom-select-option');
    if (!opt) return;
    menu.querySelectorAll('.custom-select-option').forEach(o => o.classList.remove('active'));
    opt.classList.add('active');
    trigger.textContent = opt.textContent;
    selectedSectionValue = opt.dataset.value;
    select.classList.remove('open');
    portalClose(menu);
    // 根据分组切换 AOTY/SOTY 标签与开关
    if (typeof updateAotyLabel === 'function') updateAotyLabel();
    // 触发带 Apple Design 流体物理动效的标签收起/反向展开动画
    if (typeof syncTagsGroupVisibility === 'function') syncTagsGroupVisibility(true);
  });
}

// ===== 事件绑定：搜索输入 =====

function doSearch(value) {
  searchQuery = value.trim();
  applyFilters();
}

function bindSearch() {
  let searchTimer = null;
  const input = document.getElementById('searchInput');

  input.addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => doSearch(e.target.value), 200);
  });

  // 搜索框按回车：若尚未完成防抖搜索则先同步匹配，随后直接打开当前选中的专辑详情界面
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      if (e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.target.value.trim() !== searchQuery) {
        clearTimeout(searchTimer);
        doSearch(e.target.value);
      }
      if (!batchMode) {
        openSelectedSearchResult();
      }
    }
  });

  // 点击 🔍 图标触发搜索
  document.querySelector('.search-icon')?.addEventListener('click', () => {
    clearTimeout(searchTimer);
    doSearch(input.value);
  });
}

// ===== 事件绑定：必听专辑阈值面板 =====

function bindMustHear() {
  const trigger = document.getElementById('mustHearTrigger');
  const popover = document.getElementById('mustHearPopover');
  const input = document.getElementById('mustHearInput');
  const saveBtn = document.getElementById('mustHearSave');
  const toggle = document.getElementById('mustHearToggle');

  trigger.textContent = t('toolbar.mustHear');
  input.value = mustHearThreshold;
  toggle.checked = mustHearEnabled;

  trigger.addEventListener('click', (e) => {
    e.stopPropagation();
    const wasOpen = popover.classList.contains('open') || popover.classList.contains('portal-open');
    closeAllDropdowns();
    if (!wasOpen) openMustHearPopover();
  });

  saveBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    mustHearEnabled = toggle.checked;
    localStorage.setItem('mustHearEnabled', mustHearEnabled);
    const v = parseInt(input.value);
    if (!isNaN(v) && v >= 0 && v <= 100) {
      mustHearThreshold = v;
      localStorage.setItem('mustHearThreshold', v);
    }
    trigger.textContent = t('toolbar.mustHear');
    const select = document.getElementById('mustHearSelect');
    if (select) select.classList.remove('open');
    portalClose(popover, { openClass: 'open' });
    // 只更新 Must Hear 标记，不全量重建 DOM
    updateMustHearBadges();
  });

  // 外部点击关闭逻辑已统一在 bindStaticButtons 的 document click 中
}

function updateMustHearBadges() {
  document.querySelectorAll('.album-card[data-entry-id]').forEach(card => {
    const entry = findEntry(card.dataset.entryId);
    if (!entry) return;
    const existing = card.querySelector('.must-hear');
    const isSingles = card.dataset.group && card.dataset.group.toLowerCase().includes('singles');
    const shouldShow = mustHearEnabled && !isSingles && entry.score != null && entry.score >= mustHearThreshold;
    if (shouldShow && !existing) {
      const span = document.createElement('span');
      span.className = 'must-hear';
      span.textContent = t('content.mustHear');
      const artist = card.querySelector('.album-artist');
      if (artist) artist.after(span);
    } else if (!shouldShow && existing) {
      existing.remove();
    }
  });
}

function bindSidebar() {
  const sidebarNav = document.getElementById('sidebarNav');

  sidebarNav.addEventListener('click', (e) => {
    // 删除年份
    const deleteBtn = e.target.closest('[data-action="delete-year"]');
    if (deleteBtn) {
      e.stopPropagation();
      deleteYearSection(deleteBtn.dataset.sectionId);
      return;
    }
    // 导航项点击
    const navItem = e.target.closest('[data-action="nav-click"]');
    if (navItem) {
      e.preventDefault();
      holdActiveNavItemDuringScroll(navItem);
      scrollToGroup(navItem.dataset.nav, e);
      return;
    }
    // 折叠/展开分组
    const groupHeader = e.target.closest('[data-action="toggle-nav-group"]');
    if (groupHeader) toggleNavGroup(groupHeader);
  });

  // 分组头部键盘支持
  sidebarNav.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const groupHeader = e.target.closest('[data-action="toggle-nav-group"]');
    if (groupHeader) {
      e.preventDefault();
      toggleNavGroup(groupHeader);
    }
  });

  // 新年份按钮（在 sidebarNav 外部）
  document.querySelector('.sidebar').addEventListener('click', (e) => {
    if (e.target.closest('[data-action="add-new-year"]')) addNewYear();
  });
}

// 侧边栏导航定时器清理（点击导航和搜索结果共享）
function resetNavScrollLock() {
  if (window._navActiveInterval) { clearInterval(window._navActiveInterval); window._navActiveInterval = null; }
  if (window._navActiveTimeout) { clearTimeout(window._navActiveTimeout); window._navActiveTimeout = null; }
  if (window._navScrollDelay) { clearTimeout(window._navScrollDelay); window._navScrollDelay = null; }
}

// ===== 事件绑定：曲目列表 =====

function bindTrackList() {
  const trackList = document.getElementById('trackList');

  trackList.addEventListener('input', (e) => {
    const row = e.target.closest('.track-row');
    if (!row) return;
    const idx = parseInt(row.dataset.trackIndex);
    if (e.target.classList.contains('track-name-input')) {
      editingTracks[idx].name = e.target.value;
    } else if (e.target.classList.contains('track-score-input')) {
      e.target.value = e.target.value.replace(/[^0-9NR]/g, '');
      updateTrackSummary();
    }
  });

  trackList.addEventListener('change', (e) => {
    const row = e.target.closest('.track-row');
    if (!row) return;
    const idx = parseInt(row.dataset.trackIndex);
    if (e.target.classList.contains('track-name-input')) {
      editingTracks[idx].name = e.target.value;
    } else if (e.target.classList.contains('track-score-input')) {
      const v = e.target.value.trim();
      if (v === 'NR') { editingTracks[idx].score = 'NR'; }
      else if (v === '') { editingTracks[idx].score = null; }
      else {
        const n = parseInt(v);
        editingTracks[idx].score = (n >= 0 && n <= 100) ? n : null;
        e.target.value = editingTracks[idx].score != null ? editingTracks[idx].score : '';
      }
      updateTrackSummary();
    }
  });

  trackList.addEventListener('click', (e) => {
    const removeBtn = e.target.closest('[data-action="remove-track"]');
    if (removeBtn) { removeTrack(parseInt(removeBtn.dataset.trackIndex)); return; }
    const addBtn = e.target.closest('[data-action="add-track-to-disc"]');
    if (addBtn) { addTrackToDisc(parseInt(addBtn.dataset.disc)); return; }
    const batchBtn = e.target.closest('[data-action="batch-add-tracks"]');
    if (batchBtn) { batchAddTracks(parseInt(batchBtn.dataset.disc)); return; }
    const batchToDiscBtn = e.target.closest('[data-action="batch-add-to-disc"]');
    if (batchToDiscBtn) { batchAddTracks(parseInt(batchToDiscBtn.dataset.disc)); return; }
  });
}

// 全局"批量添加曲目"按钮（在 trackList 外部）
function bindModalTrackButtons() {
  const batchBtn = document.querySelector('#editModal [data-action="batch-add-tracks"]');
  if (batchBtn) {
    batchBtn.addEventListener('click', () => batchAddTracks(null));
  }
}

// ===== 事件绑定：内容区（卡片点击 / 乐评展开） =====

function bindContentArea() {
  const contentArea = document.getElementById('contentArea');

  // 阻止复制按钮触发拖拽或卡片激活位移
  contentArea.addEventListener('pointerdown', (e) => {
    if (e.target.closest('[data-action="copy-entry"]')) {
      e.stopPropagation();
    }
  });

  contentArea.addEventListener('mousedown', (e) => {
    if (e.target.closest('[data-action="copy-entry"]')) {
      e.stopPropagation();
    }
  });

  contentArea.addEventListener('click', (e) => {
    const welcomeNew = e.target.closest('[data-action="open-new-entry-welcome"]');
    if (welcomeNew) {
      e.stopPropagation();
      openNewEntryModal();
      return;
    }
    const welcomeCloud = e.target.closest('[data-action="open-cloud-import-welcome"]');
    if (welcomeCloud) {
      e.stopPropagation();
      document.getElementById('cloudSyncBtn')?.click();
      return;
    }

    // 复制按钮优先响应并阻断卡片打开
    const copyBtn = e.target.closest('[data-action="copy-entry"]');
    if (copyBtn) {
      e.stopPropagation();
      e.preventDefault();
      const entryId = copyBtn.dataset.entryId;
      const entry = findEntry(entryId);
      const card = copyBtn.closest('.album-card, .aoty-card');
      const sectionId = card ? card.dataset.section : null;
      const groupId = card ? card.dataset.group : null;
      let groupName = null;
      if (groupId) {
        groupName = groupId.toLowerCase().includes('singles') ? 'Singles' : 'Albums';
      }
      if (entry) copyEntry(entry, sectionId, groupName);
      return;
    }

    const reviewToggle = e.target.closest('[data-action="toggle-review"]');
    if (reviewToggle) {
      e.stopPropagation();
      toggleReview(reviewToggle);
      return;
    }
    // 批量模式下点击卡片切换选中（支持 Shift 范围选择）
    if (batchMode) {
      const batchCheckbox = e.target.closest('[data-action="batch-toggle-entry"]');
      const card = e.target.closest('.album-card, .aoty-card');
      const target = batchCheckbox || card;
      if (target) {
        e.stopPropagation();
        const entryId = target.dataset.entryId || (card && card.dataset.entryId);
        if (!entryId) return;

        if (e.shiftKey && window._lastBatchClickId) {
          // Shift+click：选中上次点击到当前点击之间的所有卡片
          const visibleCards = allCards.filter(c => !c.card.classList.contains('hidden'));
          const lastIdx = visibleCards.findIndex(c => c.entry && c.entry.id === window._lastBatchClickId);
          const curIdx = visibleCards.findIndex(c => c.entry && c.entry.id === entryId);
          if (lastIdx !== -1 && curIdx !== -1) {
            const start = Math.min(lastIdx, curIdx);
            const end = Math.max(lastIdx, curIdx);
            for (let i = start; i <= end; i++) {
              if (visibleCards[i].entry) {
                batchSelectedIds.add(visibleCards[i].entry.id);
                const el = visibleCards[i].card;
                el.classList.add('batch-selected');
                const cb = el.querySelector('.batch-checkbox');
                if (cb) cb.classList.add('checked');
              }
            }
            updateBatchBar();
          }
        } else {
          batchToggleEntry(entryId);
        }
        window._lastBatchClickId = entryId;
        return;
      }
      return;
    }
    const card = e.target.closest('[data-action="open-edit"]');
    if (card) {
      if (searchQuery && searchResults.length > 0) {
        const foundIdx = searchResults.indexOf(card);
        if (foundIdx !== -1) {
          searchIndex = foundIdx;
          highlightSearchResult(searchIndex);
          const counter = document.getElementById('searchCounter');
          if (counter) counter.textContent = (searchIndex + 1) + '/' + searchResults.length;
          const grp = (typeof getNavGroupForCard === 'function') ? getNavGroupForCard(card) : card.dataset.group;
          if (grp && typeof activateNavItem === 'function') activateNavItem(grp);
        }
      }
      openEditModal(card.dataset.entryId, card.dataset.section, card.dataset.group);
    }
  });

  contentArea.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const card = e.target.closest('[data-action="open-edit"]');
    if (card) {
      openEditModal(card.dataset.entryId, card.dataset.section, card.dataset.group);
    }
  });
}

// ===== 批量操作 =====

function toggleBatchMode() {
  if (batchMode) {
    cancelBatchMode();
    return;
  }
  batchMode = true;
  batchSelectedIds.clear();
  window._lastBatchClickId = null;
  const batchBar = document.getElementById('batchBar');
  const contentArea = document.getElementById('contentArea');
  const fab = document.querySelector('.fab');
  const searchNextBtn = document.getElementById('searchNextBtn');
  const searchPrevBtn = document.getElementById('searchPrevBtn');

  batchBar.classList.add('active');
  contentArea.classList.add('batch-mode');
  const batchVal = document.getElementById('settingsBatchValue');
  if (batchVal) batchVal.textContent = 'ON';

  // 隐藏 FAB 按钮
  if (fab) fab.style.display = 'none';
  if (searchNextBtn) searchNextBtn.style.display = 'none';
  if (searchPrevBtn) searchPrevBtn.style.display = 'none';

  // 清除搜索高亮
  clearSearchHighlight();
  searchIndex = -1;
  updateBatchBar();

  // 填充移动菜单
  populateBatchMoveMenu();
}

function cancelBatchMode() {
  batchMode = false;
  batchSelectedIds.clear();
  window._lastBatchClickId = null;
  const batchBar = document.getElementById('batchBar');
  const contentArea = document.getElementById('contentArea');
  const fab = document.querySelector('.fab');

  batchBar.classList.remove('active');
  contentArea.classList.remove('batch-mode');
  const batchVal = document.getElementById('settingsBatchValue');
  if (batchVal) batchVal.textContent = 'OFF';

  // 恢复 FAB 按钮
  if (fab) fab.style.display = 'flex';

  // 关闭所有下拉菜单
  closeBatchDropdowns();

  renderContent();
}

function batchToggleEntry(entryId) {
  if (batchSelectedIds.has(entryId)) {
    batchSelectedIds.delete(entryId);
  } else {
    batchSelectedIds.add(entryId);
  }
  // 更新卡片选中状态
  const card = document.querySelector(`.album-card[data-entry-id="${entryId}"], .aoty-card[data-entry-id="${entryId}"]`);
  if (card) {
    card.classList.toggle('batch-selected', batchSelectedIds.has(entryId));
    const checkbox = card.querySelector('.batch-checkbox');
    if (checkbox) checkbox.classList.toggle('checked', batchSelectedIds.has(entryId));
  }
  updateBatchBar();
}

function batchSelectAll() {
  for (const { card, entry } of allCards) {
    if (!card.classList.contains('hidden') && entry) {
      batchSelectedIds.add(entry.id);
    }
  }
  renderContent();
  updateBatchBar();
}

function batchDeselectAll() {
  batchSelectedIds.clear();
  renderContent();
  updateBatchBar();
}

function updateBatchBar() {
  const countEl = document.getElementById('batchCount');
  if (countEl) {
    countEl.textContent = t('batch.selected', { count: batchSelectedIds.size });
  }
}

async function batchDelete() {
  if (batchSelectedIds.size === 0) {
    showAlert(t('batch.noSelection'));
    return;
  }
  const confirmed = await showConfirm(t('batch.deleteTitle'), t('batch.deleteMsg', { count: batchSelectedIds.size }));
  if (!confirmed) return;

  debugAotyCount('batchDelete 开始');
  console.log('[BatchDelete] 删除', batchSelectedIds.size, '个条目');

  // 清理所有被删除条目的本地封面文件与缩略图
  if (window.__TAURI__) {
    for (const id of batchSelectedIds) {
      window.__TAURI__.core.invoke('remove_cover', { entryId: id }).catch(() => {});
    }
  }

  for (const section of appData.sections) {
    for (const group of section.groups) {
      const before = group.entries.length;
      group.entries = group.entries.filter(e => !batchSelectedIds.has(e.id));
      if (group.entries.length !== before) {
        console.log('[BatchDelete]', section.id, group.name, '从', before, '变为', group.entries.length);
      }
    }
  }

  batchSelectedIds.clear();
  debugAotyCount('batchDelete 后');
  await refreshAll();
  updateBatchBar();
}

async function batchAddTag(tag) {
  if (batchSelectedIds.size === 0) {
    showAlert(t('batch.noSelection'));
    return;
  }

  const confirmed = await showConfirm(t('batch.tagTitle'), t('batch.addTagMsg', { tag: tag, count: batchSelectedIds.size }));
  if (!confirmed) return;

  for (const id of batchSelectedIds) {
    const entry = findEntry(id);
    if (entry) {
      if (!entry.tags) entry.tags = [];
      if (!entry.tags.includes(tag)) {
        entry.tags.push(tag);
      }
    }
  }

  await refreshAll();
  updateBatchBar();
  closeBatchDropdowns();
}

async function batchRemoveTag(tag) {
  if (batchSelectedIds.size === 0) {
    showAlert(t('batch.noSelection'));
    return;
  }

  const confirmed = await showConfirm(t('batch.tagTitle'), t('batch.removeTagMsg', { tag: tag, count: batchSelectedIds.size }));
  if (!confirmed) return;

  for (const id of batchSelectedIds) {
    const entry = findEntry(id);
    if (entry && entry.tags) {
      entry.tags = entry.tags.filter(t => t !== tag);
    }
  }

  await refreshAll();
  updateBatchBar();
  closeBatchDropdowns();
}

function populateBatchMoveMenu() {
  const menu = document.getElementById('batchMoveMenu');
  if (!menu) return;

  const sections = getMergedSections();
  menu.innerHTML = '';

  for (const section of sections) {
    const displayName = getSectionDisplayName(section);
    const div = document.createElement('div');
    div.className = 'batch-dropdown-item';
    div.dataset.sectionId = section.id;
    div.textContent = displayName;
    div.addEventListener('click', () => {
      batchMoveToSection(section.id);
    });
    menu.appendChild(div);
  }
}

async function batchMoveToSection(targetSectionId) {
  if (batchSelectedIds.size === 0) {
    showAlert(t('batch.noSelection'));
    return;
  }

  debugAotyCount('batchMove 开始');
  console.log('[BatchMove] 移动', batchSelectedIds.size, '个条目到', targetSectionId);

  const targetSection = findOrCreateSection(targetSectionId);

  // 收集选中的条目及其原始分组并从原位置移除
  const itemsToMove = [];
  for (const section of appData.sections) {
    for (const group of section.groups) {
      for (let i = group.entries.length - 1; i >= 0; i--) {
        if (batchSelectedIds.has(group.entries[i].id)) {
          const entry = group.entries.splice(i, 1)[0];
          console.log('[BatchMove] 取出:', entry.title, 'isAoty:', entry.isAoty, 'from', section.id, group.name);
          itemsToMove.push({ entry, groupName: group.name });
        }
      }
    }
  }

  // 保持原有相对顺序
  itemsToMove.reverse();

  // 添加到目标 section 对应的分组中（Albums 归入 Albums，Singles 归入 Singles）
  const modifiedGroups = new Set();
  for (const item of itemsToMove) {
    let targetGroup = targetSection.groups.find(g => g.name === item.groupName);
    if (!targetGroup) {
      targetGroup = { name: item.groupName, entries: [] };
      targetSection.groups.push(targetGroup);
    }
    targetGroup.entries.push(item.entry);
    modifiedGroups.add(targetGroup);
  }

  // 批量移动后立即按目标分区规则自动排序
  for (const grp of modifiedGroups) {
    sortGroupEntries(grp, targetSection.id);
  }

  batchSelectedIds.clear();
  debugAotyCount('batchMove 添加后');
  await refreshAll();
  debugAotyCount('batchMove refreshAll 后');
  updateBatchBar();
  closeBatchDropdowns();
}

// ===== 主题与风格切换 =====

const DEFAULT_SOLID_BG = '#F2F2F7';
const DEFAULT_GLASS_THEME_COLOR = '#c1dfc4';

function clampBgHue(value) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return 0;
  // 滑条 0–360：右端保留 360，不回绕到 0
  return Math.max(0, Math.min(360, n));
}

function readBgHue() {
  const raw = localStorage.getItem('bgHue');
  if (raw == null || raw === '' || raw === 'default') return 'default';
  const n = Number(raw);
  if (!Number.isFinite(n)) return 'default';
  return clampBgHue(n);
}

function solidBgFromHue(hue) {
  // CSS hsl 中 360 与 0 等价，但滑条位置仍保留 360
  return `hsl(${hue} 22% 94%)`;
}

function glassThemeColorFromHue(hue) {
  // 默认渐变起点偏绿，用同向 hue-rotate 后的近似主题色
  return `hsl(${(120 + hue) % 360} 35% 82%)`;
}

function applyBgHue(value = readBgHue()) {
  const root = document.documentElement;
  const isDefault = value === 'default';
  const hue = isDefault ? 0 : clampBgHue(value);
  root.toggleAttribute('data-bg-hue-custom', !isDefault);

  if (isDefault) {
    root.style.setProperty('--bg-hue-rotate', '0deg');
    root.style.setProperty('--light-bg', DEFAULT_SOLID_BG);
  } else {
    root.style.setProperty('--bg-hue-rotate', `${hue}deg`);
    root.style.setProperty('--light-bg', solidBgFromHue(hue));
  }

  syncBgHueControls(isDefault ? 'default' : hue);
  updateThemeColor();
}

function setBgHue(value) {
  if (value === 'default' || value == null) {
    localStorage.setItem('bgHue', 'default');
    applyBgHue('default');
    return;
  }
  const hue = clampBgHue(value);
  localStorage.setItem('bgHue', String(hue));
  applyBgHue(hue);
}

function syncBgHueControls(value = readBgHue()) {
  const isDefault = value === 'default';
  const hue = isDefault ? 0 : Number(value);
  const slider = document.getElementById('bgHueSlider');
  if (slider) {
    slider.value = String(isDefault ? 0 : hue);
    // 默认态滑条可拖，一拖即进入自定义
    slider.disabled = false;
  }
  const resetBtn = document.getElementById('bgHueReset');
  if (resetBtn) resetBtn.classList.toggle('is-default', isDefault);

  document.querySelectorAll('.bg-hue-swatch').forEach(sw => {
    const key = sw.dataset.hue;
    let active = false;
    if (key === 'default') {
      active = isDefault;
    } else if (!isDefault) {
      const preset = Number(key);
      const diff = Math.min(Math.abs(hue - preset), 360 - Math.abs(hue - preset));
      active = diff <= 6;
    }
    sw.classList.toggle('active', active);
  });
}

// ===== 全局字体与字重管理 =====

let _availableFonts = [];
let _zhFonts = [];
let _enFonts = [];
let _currentFontTab = 'zh'; // 'zh' 或 'en'
let _modalSelectedEnFont = 'default';
let _modalSelectedZhFont = 'default';
let _modalSelectedWeight = 400;

function isChineseFont(name) {
  if (!name) return false;
  if (/[\u4e00-\u9fa5]/.test(name)) return true;
  const lower = name.toLowerCase();
  const zhKeywords = [
    'pingfang', '苹方', 'yahei', '微软雅黑', 'simsun', '宋体', 'simhei', '黑体',
    'kaiti', '楷体', 'fangsong', '仿宋', 'stkaiti', 'stsong', 'stxihei', 'stfangsong',
    'stzhongsong', 'sthupo', 'stcaiyun', 'stliti', 'stxingkai', 'stxinwei',
    'youyuan', '幼圆', 'lisu', '隶书', 'mingliu', 'pmingliu', 'dfkai',
    'source han', '思源', 'harmonyos', 'misans', 'oppo sans', 'honor sans',
    'dengxian', '等线', 'jhenghei', '正黑', 'nsimsun', '新宋体',
    'noto sans sc', 'noto sans tc', 'noto sans hk',
    'noto serif sc', 'noto serif tc', 'lxgw', '霞鹜', 'fangzheng', 'huawen'
  ];
  return zhKeywords.some(kw => lower.includes(kw));
}

function readGlobalFont() {
  let en = localStorage.getItem('globalFontEn');
  let zh = localStorage.getItem('globalFontZh');
  // 兼容旧版单一设置
  if (!en && !zh) {
    const legacy = localStorage.getItem('globalFontFamily');
    if (legacy && legacy !== 'default') {
      if (isChineseFont(legacy)) {
        zh = legacy;
        en = 'default';
      } else {
        en = legacy;
        zh = 'default';
      }
    }
  }
  en = en || 'default';
  zh = zh || 'default';

  const weightStr = localStorage.getItem('globalFontWeight');
  const weight = weightStr ? (parseInt(weightStr, 10) || 400) : 400;
  return { en, zh, weight };
}

function buildFontFamilyStack(enFont = 'default', zhFont = 'default') {
  const isEnDefault = !enFont || enFont === 'default';
  const isZhDefault = !zhFont || zhFont === 'default';

  if (isEnDefault && isZhDefault) {
    return '';
  }

  const parts = [];
  // 西文字体优先排在前面，只负责 ASCII 与西文字符渲染
  if (!isEnDefault) {
    parts.push(`"${enFont}"`);
  } else {
    parts.push('-apple-system', 'BlinkMacSystemFont', '"SF Pro"', '"SF Pro Text"', '"SF Pro Display"');
  }

  // 中文字体紧随其后，负责汉字回退渲染
  if (!isZhDefault) {
    if (/pingfang|苹方/i.test(zhFont)) {
      parts.push('"PingFang SC"', '"PingFang SC Regular"', '"苹方-简"', '".苹方-简"', '"苹方"', '"PingFang"');
    } else {
      parts.push(`"${zhFont}"`);
    }
  }
  parts.push('"PingFang SC"', '"PingFang SC Regular"', '"苹方-简"', '".苹方-简"', '"苹方"', '"PingFang"', '"Hiragino Sans GB"', '"Microsoft YaHei"', '"Segoe UI"', 'system-ui', 'sans-serif');
  return parts.join(', ');
}

function applyGlobalFont(en = null, zh = null, weight = null) {
  const current = readGlobalFont();
  const enFont = en != null ? en : current.en;
  const zhFont = zh != null ? zh : current.zh;
  const w = weight != null ? weight : current.weight;
  const root = document.documentElement;

  const stack = buildFontFamilyStack(enFont, zhFont);
  if (!stack) {
    root.style.removeProperty('--custom-font-family');
  } else {
    root.style.setProperty('--custom-font-family', stack);
  }

  if (w === 400 || !w) {
    root.style.removeProperty('--custom-font-weight');
    root.removeAttribute('data-font-weight-custom');
  } else {
    root.style.setProperty('--custom-font-weight', String(w));
    root.setAttribute('data-font-weight-custom', 'true');
  }

  syncFontSettingsUI(enFont, zhFont, w);
}

function syncFontSettingsUI(en = null, zh = null, weight = null) {
  const current = readGlobalFont();
  const enFont = en != null ? en : current.en;
  const zhFont = zh != null ? zh : current.zh;
  const valEl = document.getElementById('settingsFontValue');
  if (valEl) {
    if (currentLang === 'zh') {
      const enLabel = (enFont === 'default' || !enFont) ? 'SF Pro' : enFont;
      const zhLabel = (zhFont === 'default' || !zhFont) ? '苹方' : zhFont;
      if (enFont === 'default' && zhFont === 'default') {
        valEl.textContent = t('settings.fontDefault');
      } else {
        valEl.textContent = `${enLabel} / ${zhLabel}`;
      }
    } else {
      valEl.textContent = (enFont === 'default' || !enFont) ? t('settings.fontDefault') : enFont;
    }
  }
}

async function fetchAvailableFonts() {
  if (_availableFonts.length > 0) return _availableFonts;

  let fonts = [];
  // 1. 桌面端优先从 Rust 后端即时读取 Windows 已安装字体
  if (window.__TAURI__) {
    try {
      fonts = await window.__TAURI__.core.invoke('get_system_fonts');
    } catch (_) {}
  }

  // 2. 网页端尝试使用现代 Chromium 本地字体 API (queryLocalFonts)
  if ((!fonts || fonts.length === 0) && window.queryLocalFonts) {
    try {
      const localFonts = await window.queryLocalFonts();
      const set = new Set();
      for (const item of localFonts) {
        if (item.family && !item.family.startsWith('@')) {
          set.add(item.family);
        }
      }
      fonts = Array.from(set);
    } catch (_) {}
  }

  // 3. 降级备用字体清单（精选中英美主流系统字体）
  if (!fonts || fonts.length === 0) {
    fonts = [
      'Arial', 'Calibri', 'Cascadia Code', 'Comic Sans MS', 'Consolas', 'Courier New',
      'Franklin Gothic Medium', 'Georgia', 'HarmonyOS Sans', 'HarmonyOS Sans SC',
      'Helvetica', 'Impact', 'Inter', 'JetBrains Mono', 'KaiTi', 'Lucida Console',
      'Microsoft YaHei', 'Microsoft YaHei UI', 'MiSans', 'MingLiU', 'PingFang SC',
      'Segoe UI', 'Segoe UI Variable', 'SimHei', 'SimSun', 'Source Han Sans SC',
      'Source Han Serif SC', 'Tahoma', 'Times New Roman', 'Trebuchet MS', 'Verdana'
    ];
  }

  const unique = Array.from(new Set(fonts.map(s => s.trim()).filter(Boolean)));
  // 归一化字体列表：将 Windows 注册表中 24 个碎裂的苹方条目（如 .苹方-、苹方-港等）合并归纳为规范的 PingFang SC
  const cleanFonts = [];
  let hasPingFang = false;
  for (const f of unique) {
    if (/pingfang|苹方/i.test(f)) {
      hasPingFang = true;
      continue;
    }
    cleanFonts.push(f);
  }
  if (hasPingFang) {
    cleanFonts.unshift('PingFang SC');
  }

  _availableFonts = cleanFonts;
  _zhFonts = cleanFonts.filter(f => isChineseFont(f)).sort((a, b) => {
    if (a === 'PingFang SC') return -1;
    if (b === 'PingFang SC') return 1;
    return a.localeCompare(b, 'zh-CN');
  });
  _enFonts = cleanFonts.filter(f => !isChineseFont(f)).sort((a, b) => a.localeCompare(b, 'en'));
  return _availableFonts;
}

function updateFontPreviewCard() {
  const card = document.getElementById('fontPreviewCard');
  if (!card) return;
  const en = _modalSelectedEnFont;
  const zh = _modalSelectedZhFont;
  const w = _modalSelectedWeight;

  const defaultEnStack = '-apple-system, BlinkMacSystemFont, "SF Pro", "SF Pro Text", "SF Pro Display"';
  const defaultZhStack = '"PingFang SC", "PingFang SC Regular", "苹方-简", ".苹方-简", "苹方", "PingFang", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", system-ui, sans-serif';
  const fullDefaultStack = `${defaultEnStack}, ${defaultZhStack}`;

  const stack = buildFontFamilyStack(en, zh);
  const finalStack = stack || fullDefaultStack;

  card.style.setProperty('--preview-font-family', finalStack);
  card.style.setProperty('--preview-font-weight', String(w));

  const titleEl = card.querySelector('.font-preview-title');
  const metaEl = card.querySelector('.font-preview-meta');
  const tracksEl = card.querySelector('.font-preview-tracks');
  const reviewEl = card.querySelector('.font-preview-review');

  if (currentLang === 'zh') {
    if (titleEl) titleEl.textContent = '范特西 Fantasy · 周杰伦';
    if (metaEl) metaEl.textContent = '周杰伦 Jay Chou · 2001 · 94分 · ★Must Hear Album';
    if (tracksEl) tracksEl.textContent = '01. 爱在西元前 · 02. 简单爱 · 03. 晴天 · 04. 搁浅 · 05. 安静';
    if (reviewEl) reviewEl.textContent = '中英文混排：The quick brown fox jumps over the lazy dog. 1234567890 经典旋律与现代编曲交织，字形优美呈现。';
  } else {
    if (titleEl) titleEl.textContent = 'Hit Me Hard and Soft';
    if (metaEl) metaEl.textContent = 'Billie Eilish · 2024 · 88 · ★Must Hear Album';
    if (tracksEl) tracksEl.textContent = '01. Skinny · 02. Lunch · 03. Chihiro · 04. Birds of a Feather';
    if (reviewEl) reviewEl.textContent = 'Album review preview: The quick brown fox jumps over the lazy dog. 1234567890 Clean typography and balanced layout.';
  }

  syncFontTabsUI();
}

function updateFontWeightSliderUI(weight) {
  const slider = document.getElementById('fontWeightSlider');
  const valEl = document.getElementById('fontWeightVal');
  const w = Math.max(100, Math.min(900, Math.round(weight / 50) * 50));
  _modalSelectedWeight = w;
  if (slider) {
    slider.value = String(w);
    const progress = ((w - 100) / 800) * 100;
    slider.style.setProperty('--progress', `${progress}%`);
  }
  if (valEl) {
    valEl.textContent = String(w);
  }
  updateFontPreviewCard();
}

function switchFontTab(tab) {
  _currentFontTab = tab;
  syncFontTabsUI();
  const searchInput = document.getElementById('fontSearchInput');
  if (searchInput) {
    searchInput.value = '';
    searchInput.placeholder = _currentFontTab === 'zh' ? t('font.searchPlaceholderZh') : t('font.searchPlaceholderEn');
  }
  renderFontList('');
  setTimeout(() => {
    const activeItem = document.querySelector('#fontList .font-item.active');
    const fontList = document.getElementById('fontList');
    if (activeItem && fontList) {
      activeItem.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }, 40);
}

function syncFontTabsUI() {
  document.querySelectorAll('#fontCategoryTabs .font-tab').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.tab === _currentFontTab);
  });
  const zhBadge = document.getElementById('fontTabZhCurrent');
  const enBadge = document.getElementById('fontTabEnCurrent');
  if (zhBadge) {
    zhBadge.textContent = (_modalSelectedZhFont === 'default' || !_modalSelectedZhFont) ? '默认(苹方)' : _modalSelectedZhFont;
  }
  if (enBadge) {
    enBadge.textContent = (_modalSelectedEnFont === 'default' || !_modalSelectedEnFont) ? '默认(SF Pro)' : _modalSelectedEnFont;
  }
}

function renderFontList(searchQuery = '') {
  const listEl = document.getElementById('fontList');
  const countEl = document.getElementById('fontCountHint');
  if (!listEl) return;

  const isZhTab = _currentFontTab === 'zh' && currentLang !== 'en';
  const targetFonts = isZhTab ? _zhFonts : _enFonts;
  const currentSelected = isZhTab ? _modalSelectedZhFont : _modalSelectedEnFont;

  const q = (searchQuery || '').trim().toLowerCase();
  const matched = targetFonts.filter(f => !q || f.toLowerCase().includes(q));

  let html = '';

  // 默认项
  const isDefaultActive = currentSelected === 'default' || !currentSelected;
  const defaultLabel = isZhTab ? t('font.defaultOptionZh') : t('font.defaultOptionEn');
  if (!q || defaultLabel.toLowerCase().includes(q) || 'default 默认 sf pro 苹方 微软雅黑'.includes(q)) {
    html += `
      <div class="font-item ${isDefaultActive ? 'active' : ''}" data-font="default" style="font-family: inherit">
        <span>${escapeHtml(defaultLabel)}</span>
        <span class="font-item-check">✓</span>
      </div>
    `;
  }

  for (const font of matched) {
    const isActive = currentSelected === font;
    html += `
      <div class="font-item ${isActive ? 'active' : ''}" data-font="${escapeHtml(font)}" style="font-family: &quot;${escapeHtml(font)}&quot;, sans-serif !important">
        <span>${escapeHtml(font)}</span>
        <span class="font-item-check">✓</span>
      </div>
    `;
  }

  listEl.innerHTML = html;
  if (countEl) {
    countEl.textContent = isZhTab
      ? t('font.installedCountZh', { count: _zhFonts.length })
      : t('font.installedCountEn', { count: _enFonts.length });
  }

  const container = document.getElementById('fontListContainer');
  if (container && container.__macScrollbar) {
    container.__macScrollbar.update();
  }
}

async function openFontSettingsModal() {
  closeAllDropdowns();
  const modal = document.getElementById('fontSettingsModal');
  const modalBody = document.getElementById('fontSettingsModalBody');
  const modalCard = modal?.querySelector('.modal');
  if (!modal) return;

  const saved = readGlobalFont();
  _modalSelectedEnFont = saved.en;
  _modalSelectedZhFont = saved.zh;
  _modalSelectedWeight = saved.weight;

  // 英文模式下仅有英文字体选择；中文模式下显示分类选项卡
  const tabsContainer = document.getElementById('fontCategoryTabs');
  if (currentLang === 'en') {
    _currentFontTab = 'en';
    if (tabsContainer) tabsContainer.style.display = 'none';
  } else {
    _currentFontTab = 'zh';
    if (tabsContainer) {
      tabsContainer.style.display = 'flex';
      syncFontTabsUI();
    }
  }

  const searchInput = document.getElementById('fontSearchInput');
  if (searchInput) {
    searchInput.value = '';
    searchInput.placeholder = _currentFontTab === 'zh' ? t('font.searchPlaceholderZh') : t('font.searchPlaceholderEn');
  }

  updateFontWeightSliderUI(_modalSelectedWeight);
  updateFontPreviewCard();

  modal.classList.add('active');

  if (modalBody && modalCard) {
    attachMacScrollbar(modalBody, { parent: modalCard, id: 'fontSettingsModalScrollTrack' });
  }
  const fontListContainer = document.getElementById('fontListContainer');
  const fontList = document.getElementById('fontList');
  if (fontListContainer && fontList) {
    attachMacScrollbar(fontList, { parent: fontListContainer, id: 'fontListScrollTrack' });
  }

  // 预取或使用已缓存的字体数据，单次高效渲染
  await fetchAvailableFonts();
  renderFontList('');

  const activeItem = document.querySelector('#fontList .font-item.active');
  if (activeItem && fontList) {
    activeItem.scrollIntoView({ block: 'nearest' });
  }
}

function closeFontSettingsModal() {
  const modal = document.getElementById('fontSettingsModal');
  if (modal) modal.classList.remove('active');
  const saved = readGlobalFont();
  _modalSelectedEnFont = saved.en;
  _modalSelectedZhFont = saved.zh;
  _modalSelectedWeight = saved.weight;
}

function saveFontSettings() {
  localStorage.setItem('globalFontEn', _modalSelectedEnFont || 'default');
  localStorage.setItem('globalFontZh', _modalSelectedZhFont || 'default');
  localStorage.setItem('globalFontWeight', String(_modalSelectedWeight || 400));
  // 移除旧版单一键值
  localStorage.removeItem('globalFontFamily');

  closeFontSettingsModal();

  runWithoutTransitions(() => {
    applyGlobalFont(_modalSelectedEnFont, _modalSelectedZhFont, _modalSelectedWeight);
  });
}

function resetFontSettings() {
  _modalSelectedEnFont = 'default';
  _modalSelectedZhFont = 'default';
  _modalSelectedWeight = 400;
  updateFontWeightSliderUI(400);
  const searchInput = document.getElementById('fontSearchInput');
  renderFontList(searchInput?.value || '');
  updateFontPreviewCard();
}

// ===== 桌面帧率监视器 =====
const FPS_SAMPLE_LIMIT = 600;
let _fpsFrameId = 0;
let _fpsPreviousTime = 0;
let _fpsLastRenderTime = 0;
let _fpsFrameTimes = [];
let _fpsSampleCursor = 0;

function resetFpsSamples() {
  _fpsPreviousTime = 0;
  _fpsLastRenderTime = 0;
  _fpsFrameTimes = [];
  _fpsSampleCursor = 0;
  const average = document.getElementById('fpsAverage');
  const low = document.getElementById('fpsLow');
  if (average) average.textContent = '--';
  if (low) low.textContent = '--';
}

function renderFpsMonitor() {
  if (_fpsFrameTimes.length < 30) return;
  const averageFrameTime = _fpsFrameTimes.reduce((sum, value) => sum + value, 0) / _fpsFrameTimes.length;
  const slowestFrames = [..._fpsFrameTimes].sort((a, b) => b - a);
  const lowFrameCount = Math.max(1, Math.ceil(slowestFrames.length * 0.01));
  const lowFrameTime = slowestFrames.slice(0, lowFrameCount).reduce((sum, value) => sum + value, 0) / lowFrameCount;
  const average = document.getElementById('fpsAverage');
  const low = document.getElementById('fpsLow');
  if (average) average.textContent = String(Math.round(1000 / averageFrameTime));
  if (low) low.textContent = String(Math.round(1000 / lowFrameTime));
}

function sampleFps(timestamp) {
  if (_fpsPreviousTime === 0) {
    _fpsPreviousTime = timestamp;
    _fpsLastRenderTime = timestamp;
    _fpsFrameId = requestAnimationFrame(sampleFps);
    return;
  }

  if (_fpsPreviousTime > 0) {
    const frameTime = timestamp - _fpsPreviousTime;
    if (frameTime > 250) {
      _fpsFrameTimes = [];
      _fpsSampleCursor = 0;
    } else if (frameTime > 0) {
      if (_fpsFrameTimes.length < FPS_SAMPLE_LIMIT) {
        _fpsFrameTimes.push(frameTime);
      } else {
        _fpsFrameTimes[_fpsSampleCursor] = frameTime;
        _fpsSampleCursor = (_fpsSampleCursor + 1) % FPS_SAMPLE_LIMIT;
      }
    }
  }
  _fpsPreviousTime = timestamp;

  if (timestamp - _fpsLastRenderTime >= 500) {
    _fpsLastRenderTime = timestamp;
    renderFpsMonitor();
  }
  _fpsFrameId = requestAnimationFrame(sampleFps);
}

function setFpsMonitorEnabled(enabled, persist = true) {
  const desktopEnabled = !!window.__TAURI__ && enabled;
  const monitor = document.getElementById('fpsMonitor');
  const toggle = document.getElementById('settingsFpsToggle');
  if (toggle) toggle.checked = desktopEnabled;
  if (monitor) monitor.classList.toggle('active', desktopEnabled);
  if (persist) localStorage.setItem('showFps', String(desktopEnabled));

  if (_fpsFrameId) cancelAnimationFrame(_fpsFrameId);
  _fpsFrameId = 0;
  resetFpsSamples();
  if (desktopEnabled) _fpsFrameId = requestAnimationFrame(sampleFps);
}

function setupFpsMonitor() {
  setFpsMonitorEnabled(localStorage.getItem('showFps') === 'true', false);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && document.getElementById('fpsMonitor')?.classList.contains('active')) {
      resetFpsSamples();
    }
  });
}

function applyTheme() {
  const saved = localStorage.getItem('theme');
  const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  const theme = saved || (prefersDark ? 'dark' : 'light');
  document.documentElement.setAttribute('data-theme', theme);
  const themeCb = document.getElementById('settingsThemeToggle');
  if (themeCb) themeCb.checked = theme === 'dark';

  const savedStyle = localStorage.getItem('style') || 'glass';
  document.documentElement.setAttribute('data-style', savedStyle);
  const styleCb = document.getElementById('settingsStyleToggle');
  if (styleCb) styleCb.checked = savedStyle === 'glass';

  applyBgHue();
  applyGlobalFont();
}

function updateLangTexts() {
  // 分组标题
  document.querySelectorAll('.group-title').forEach(el => {
    const id = el.id || '';
    if (id.includes('-albums')) el.textContent = t('toolbar.albums');
    else if (id.includes('-singles')) el.textContent = t('toolbar.singles');
  });
  // Must Hear 标记
  document.querySelectorAll('.must-hear').forEach(el => {
    el.textContent = t('content.mustHear');
  });
  // 复制按钮 tooltip
  document.querySelectorAll('.card-copy-btn').forEach(el => {
    el.title = t('tooltip.copy');
  });
  // 曲目数（track-count）
  document.querySelectorAll('.track-count').forEach(el => {
    const count = el.dataset.trackCount;
    const discs = el.dataset.discCount;
    if (count) {
      const discPrefix = discs > 1 ? t('content.discLabel', { count: parseInt(discs) }) : '';
      el.title = t('content.trackTooltip');
      el.textContent = discPrefix + count + t('content.trackUnit');
    }
  });
  // 统计面板
  updateGlobalStatsSidebar();
  // 编辑弹窗乐评字数统计
  if (typeof updateReviewWordCount === 'function') updateReviewWordCount();
  // 侧边栏
  renderSidebar();
}

function runWithoutTransitions(fn) {
  const css = document.createElement('style');
  css.textContent = `*, *::before, *::after {
    -webkit-transition: none !important;
    -moz-transition: none !important;
    -o-transition: none !important;
    -ms-transition: none !important;
    transition: none !important;
  }`;
  document.head.appendChild(css);
  try {
    fn();
  } finally {
    void window.getComputedStyle(document.body);
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (css.parentNode) document.head.removeChild(css);
      });
    });
  }
}

function toggleTheme() {
  runWithoutTransitions(() => {
    const current = document.documentElement.getAttribute('data-theme');
    const next = current === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    localStorage.setItem('theme', next);
    const cb = document.getElementById('settingsThemeToggle');
    if (cb) cb.checked = next === 'dark';
    applyBgHue();
    updateThemeColor();
  });
}

function toggleStyle() {
  runWithoutTransitions(() => {
    const current = document.documentElement.getAttribute('data-style') || 'solid';
    const next = current === 'glass' ? 'solid' : 'glass';
    document.documentElement.setAttribute('data-style', next);
    localStorage.setItem('style', next);
    const cb = document.getElementById('settingsStyleToggle');
    if (cb) cb.checked = next === 'glass';
    updateThemeColor();
  });
}

function updateThemeColor() {
  const theme = document.documentElement.getAttribute('data-theme');
  const style = document.documentElement.getAttribute('data-style');
  const hue = readBgHue();
  let color = DEFAULT_SOLID_BG;
  if (theme === 'dark' && style === 'glass') color = '#0f2027';
  else if (theme === 'dark') color = '#000000';
  else if (style === 'glass') {
    color = hue === 'default' ? DEFAULT_GLASS_THEME_COLOR : glassThemeColorFromHue(hue);
  } else if (hue !== 'default') {
    color = solidBgFromHue(hue);
  }
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', color);
}

function syncSettingsToggles() {
  const theme = document.documentElement.getAttribute('data-theme');
  const style = document.documentElement.getAttribute('data-style') || 'glass';
  const themeCb = document.getElementById('settingsThemeToggle');
  const styleCb = document.getElementById('settingsStyleToggle');
  const fpsCb = document.getElementById('settingsFpsToggle');
  const langVal = document.getElementById('settingsLangValue');
  if (themeCb) themeCb.checked = theme === 'dark';
  if (styleCb) styleCb.checked = style === 'glass';
  if (fpsCb) fpsCb.checked = !!window.__TAURI__ && localStorage.getItem('showFps') === 'true';
  if (langVal) langVal.textContent = currentLang === 'zh' ? '中文' : 'English';
  syncBgHueControls();
  syncFontSettingsUI();
}

// ===== 弹窗全局事件 =====

document.addEventListener('click', (e) => {
  const tag = e.target.closest('.form-tag');
  if (tag) tag.classList.toggle('active');
});

let modalMouseDownOnOverlay = false;
document.getElementById('editModal').addEventListener('mousedown', (e) => {
  modalMouseDownOnOverlay = (e.target.id === 'editModal');
});
document.addEventListener('click', (e) => {
  if (e.target.id === 'editModal' && modalMouseDownOnOverlay) closeModal();
});

let fontModalMouseDownOnOverlay = false;
document.getElementById('fontSettingsModal')?.addEventListener('mousedown', (e) => {
  fontModalMouseDownOnOverlay = (e.target.id === 'fontSettingsModal');
});
document.addEventListener('click', (e) => {
  if (e.target.id === 'fontSettingsModal' && fontModalMouseDownOnOverlay) closeFontSettingsModal();
});

document.addEventListener('keydown', (e) => {
  // 核心组合快捷键 (Ctrl 或 Meta)
  if (e.ctrlKey || e.metaKey) {
    const key = e.key.toLowerCase();
    if (key === 's') {
      e.preventDefault();
      if (document.getElementById('fontSettingsModal')?.classList.contains('active')) {
        saveFontSettings();
      } else {
        exportJSON();
      }
      return;
    }
    if (key === 'o') {
      e.preventDefault();
      importJSON();
      return;
    }
    if (key === 'd') {
      e.preventDefault();
      toggleTheme();
      return;
    }
    if (key === 'g') {
      e.preventDefault();
      toggleStyle();
      return;
    }
    if (key === 'k') {
      e.preventDefault();
      const searchInput = document.getElementById('searchInput');
      if (searchInput) {
        searchInput.focus();
        searchInput.select();
      }
      return;
    }
    if (key === 'n') {
      e.preventDefault();
      if (!document.getElementById('editModal').classList.contains('active')) {
        openAddModal();
      }
      return;
    }
    if (key === 't') {
      e.preventDefault();
      if (typeof window.toggleTopmostApp === 'function') {
        window.toggleTopmostApp();
      }
      return;
    }
  }

  if (e.key === 'F11') {
    e.preventDefault();
    if (window.__TAURI__) {
      window.__TAURI__.core.invoke('toggle_fullscreen').then(() => {
        if (typeof window.updateMaximizeIcon === 'function') window.updateMaximizeIcon();
      });
    }
    return;
  }

  if (e.key === 'Escape') {
    const editModal = document.getElementById('editModal');
    const yearlyStatsModal = document.getElementById('yearlyStatsModal');
    const fontSettingsModal = document.getElementById('fontSettingsModal');
    const cloudImportModal = document.getElementById('cloudImportModal');

    if (editModal?.classList.contains('active')) {
      closeModal();
    } else if (yearlyStatsModal?.classList.contains('active')) {
      yearlyStatsModal.classList.remove('active');
    } else if (fontSettingsModal?.classList.contains('active')) {
      closeFontSettingsModal();
    } else if (cloudImportModal?.classList.contains('active')) {
      if (typeof closeCloudImportModal === 'function') closeCloudImportModal();
    } else if (window.__TAURI__) {
      window.__TAURI__.core.invoke('is_window_fullscreen').then(isFs => {
        if (isFs) {
          window.__TAURI__.core.invoke('toggle_fullscreen').then(() => {
            if (typeof window.updateMaximizeIcon === 'function') window.updateMaximizeIcon();
          });
        }
      }).catch(() => {});
    }
  }
  if (e.key === 'Enter' && e.shiftKey && document.getElementById('editModal')?.classList.contains('active')) {
    e.preventDefault();
    if (document.activeElement && typeof document.activeElement.blur === 'function') {
      document.activeElement.blur();
    }
    saveEntry();
  }
  if (e.key === 'Enter' && document.getElementById('fontSettingsModal')?.classList.contains('active')) {
    if (e.shiftKey || e.target.id !== 'fontSearchInput') {
      e.preventDefault();
      saveFontSettings();
    }
  }
  
  const hasActiveOverlay = !!document.querySelector('.modal-overlay.active, .cover-viewer-overlay.active, #dialogContainer .dialog-overlay');
  if (searchQuery && !batchMode && !hasActiveOverlay) {
    const isInput = e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable;
    const isSearchInput = e.target.id === 'searchInput';
    if (!isInput || isSearchInput) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        goToNextResult();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        goToPrevResult();
      } else if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (e.isComposing || e.keyCode === 229) return;
        const interactive = e.target.closest('button, a, [role="button"], .custom-select-trigger, .custom-select-option, .nav-item, .pill');
        const isSearchNavOrBlank = !interactive || interactive.id === 'searchNextBtn' || interactive.id === 'searchPrevBtn';
        if (isSearchNavOrBlank) {
          e.preventDefault();
          openSelectedSearchResult();
        }
      }
    }
  }
});

// 年度统计弹窗：点击遮罩关闭
document.getElementById('yearlyStatsModal').addEventListener('click', (e) => {
  if (e.target.id === 'yearlyStatsModal') {
    e.target.classList.remove('active');
  }
});
document.querySelector('[data-action="yearly-stats-close"]').addEventListener('click', () => {
  document.getElementById('yearlyStatsModal').classList.remove('active');
});

// 侧边栏 Logo 连续点击3次：唤起全屏高清放大查看器（支持滚轮缩放与鼠标拖拽平移）
let logoClickCount = 0;
let logoClickTimer = null;
document.getElementById('sidebarLogo')?.addEventListener('click', () => {
  logoClickCount++;
  if (logoClickTimer) clearTimeout(logoClickTimer);
  if (logoClickCount >= 3) {
    logoClickCount = 0;
    const src = window.__APP_ICON_DATA__ || 'assets/app-icon.png';
    if (typeof window.openCoverViewer === 'function') {
      window.openCoverViewer(src);
    }
  } else {
    logoClickTimer = setTimeout(() => {
      logoClickCount = 0;
    }, 450);
  }
});

// ===== 导出 / 导入 =====

function exportJSON() {
  // 桌面端优先使用 Tauri 原生保存对话框
  if (window.__TAURI_PLUGIN_DIALOG__ && window.__TAURI_PLUGIN_FS__) {
    exportDesktopNative();
    return;
  }
  const blob = new Blob([JSON.stringify(appData, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'music-ratings.json';
  a.click();
  URL.revokeObjectURL(url);
}

async function exportDesktopNative() {
  try {
    const { save } = window.__TAURI_PLUGIN_DIALOG__;
    const { writeTextFile } = window.__TAURI_PLUGIN_FS__;
    const filePath = await save({
      defaultPath: 'music-ratings.json',
      filters: [{ name: 'JSON', extensions: ['json'] }]
    });
    if (!filePath) return;
    await writeTextFile(filePath, JSON.stringify(appData, null, 2));
    showAlert(t('dialog.exportSuccess') || '导出成功');
  } catch (err) {
    console.error('导出失败:', err);
    showAlert('导出失败: ' + err);
  }
}

function importJSON() {
  const input = document.getElementById('importFileInput');
  if (!input) return;
  input.value = '';
  input.click();
}

// 静态 file input 的 change 事件
const _importInput = document.getElementById('importFileInput');
if (_importInput) {
  _importInput.addEventListener('change', (e) => {
    handleImport(e);
    _importInput.value = '';
  });
}

function handleImport(e) {
  const file = e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = async (ev) => {
    try {
      const parsed = JSON.parse(ev.target.result);
      if (!parsed || !Array.isArray(parsed.sections)) {
        showAlert(t('dialog.invalidJson'));
        return;
      }
      // 深度校验：确保每个 section 结构正确
      for (const section of parsed.sections) {
        if (!section.id || !Array.isArray(section.groups)) {
          showAlert(t('dialog.invalidJson'));
          return;
        }
        for (const group of section.groups) {
          if (!group.name || !Array.isArray(group.entries)) {
            showAlert(t('dialog.invalidJson'));
            return;
          }
          for (const entry of group.entries) {
            if (!entry.id) entry.id = generateId();
            if (typeof entry.title !== 'string') entry.title = String(entry.title || '');
            if (typeof entry.artist !== 'string') entry.artist = String(entry.artist || '');
            if (entry.score != null) entry.score = Math.max(0, Math.min(100, parseInt(entry.score) || 0));
            if (!Array.isArray(entry.tags)) entry.tags = [];
            if (!Array.isArray(entry.tracks)) entry.tracks = [];
            for (const tr of entry.tracks) {
              if (typeof tr.name !== 'string') tr.name = String(tr.name || '');
              if (!tr.disc || typeof tr.disc !== 'number' || tr.disc < 1) tr.disc = 1;
              if (tr.score === 'NR') {
                tr.score = 'NR';
              } else if (tr.score != null && tr.score !== '') {
                const trn = parseInt(tr.score, 10);
                tr.score = (!isNaN(trn) && trn >= 0 && trn <= 100) ? trn : null;
              } else {
                tr.score = null;
              }
            }
            if (typeof entry.review !== 'string') entry.review = String(entry.review || '');
            if (typeof entry.scoreNote !== 'string') entry.scoreNote = String(entry.scoreNote || '');
            if (typeof entry.date !== 'string') entry.date = String(entry.date || '');
            if (typeof entry.notes !== 'string') entry.notes = String(entry.notes || '');
            if (typeof entry.isAoty !== 'boolean') entry.isAoty = false;
            if (typeof entry.isSoty !== 'boolean') entry.isSoty = false;
          }
        }
      }
      appData = parsed;
      ensureDefaultGroups();
      await refreshAll();
    } catch (err) {
      showAlert(t('dialog.invalidJsonGeneric'));
    }
  };
  reader.readAsText(file);
  e.target.value = '';
}

// ===== 启动 =====

init();

// ===== Tauri 桌面版适配 =====

(async function initTauriDesktop() {
  if (!window.__TAURI__) return;

  // 激活 macOS 桌面端样式
  document.documentElement.setAttribute('data-desktop', 'true');

  const tauriEvent = window.__TAURI__.event;
  const invoke = window.__TAURI__.core.invoke;

  // 显示版本号
  try {
    const version = await invoke('get_app_version');
    const el = document.getElementById('appVersion');
    if (el) el.textContent = 'v' + version;
  } catch (_) {}

  // 窗口控件
  const maximizeBtn = document.querySelector('[data-action="win-maximize"]');
  const fullscreenBtn = document.querySelector('[data-action="win-fullscreen"]');
  const pinBtn = document.querySelector('[data-action="win-topmost"]');
  const pinEmpty = '<svg class="pin-icon" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><rect x="5" y="3" width="14" height="4.5" rx="2"/><line x1="12" y1="7.5" x2="12" y2="21" stroke-width="2.8"/></svg>';
  const pinFilled = '<svg class="pin-icon" width="11" height="11" viewBox="0 0 24 24" fill="var(--accent)" stroke="var(--accent)" stroke-width="2" stroke-linecap="round"><rect x="5" y="3" width="14" height="4.5" rx="2"/><line x1="12" y1="7.5" x2="12" y2="21" stroke-width="2.8"/></svg>';
  const maximizeSvg = '<svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1"><rect x="0.5" y="0.5" width="9" height="9" rx="1"/></svg>';
  const restoreSvg = '<svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1"><rect x="2" y="0.5" width="7.5" height="7.5" rx="1"/><rect x="0.5" y="2" width="7.5" height="7.5" rx="1" fill="var(--card-bg, #fff)"/></svg>';
  const enterFullscreenSvg = '<svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M1 4V1H4"/><path d="M8 1H11V4"/><path d="M11 8V11H8"/><path d="M4 11H1V8"/></svg>';
  const exitFullscreenSvg = '<svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M4 1V4H1"/><path d="M8 1V4H11"/><path d="M11 8H8V11"/><path d="M1 8H4V11"/></svg>';
  let isTopmost = false;

  function updateTopmostUI(top) {
    if (typeof top === 'boolean') isTopmost = top;
    if (pinBtn) {
      pinBtn.innerHTML = isTopmost ? pinFilled : pinEmpty;
      pinBtn.classList.toggle('active', isTopmost);
    }
  }

  async function toggleTopmostAction() {
    try {
      const next = await invoke('toggle_topmost');
      updateTopmostUI(next);
    } catch (_) {}
  }

  window.toggleTopmostApp = toggleTopmostAction;

  // 初始化置顶状态
  invoke('is_window_topmost').then(updateTopmostUI).catch(() => {});

  pinBtn?.addEventListener('click', toggleTopmostAction);

  async function updateMaximizeIcon() {
    try {
      const [isMax, isFs] = await Promise.all([
        invoke('is_window_maximized'),
        invoke('is_window_fullscreen')
      ]);

      if (fullscreenBtn) {
        fullscreenBtn.innerHTML = isFs ? exitFullscreenSvg : enterFullscreenSvg;
        fullscreenBtn.classList.toggle('active', !!isFs);
        fullscreenBtn.setAttribute('aria-label', isFs ? 'Exit Fullscreen' : 'Fullscreen');
      }

      if (maximizeBtn) {
        maximizeBtn.innerHTML = (isMax || isFs) ? restoreSvg : maximizeSvg;
        maximizeBtn.disabled = false;
        maximizeBtn.style.pointerEvents = '';
        maximizeBtn.style.opacity = '';
        maximizeBtn.setAttribute('aria-label', (isMax || isFs) ? 'Restore' : 'Maximize');
      }
    } catch (_) {}
  }

  window.updateMaximizeIcon = updateMaximizeIcon;

  maximizeBtn?.addEventListener('click', () => {
    invoke('toggle_maximize').then(updateMaximizeIcon);
  });
  fullscreenBtn?.addEventListener('click', () => {
    invoke('toggle_fullscreen').then(updateMaximizeIcon);
  });
  document.querySelector('[data-action="win-minimize"]')?.addEventListener('click', () => {
    invoke('minimize_window');
  });
  document.querySelector('[data-action="win-close"]')?.addEventListener('click', () => {
    console.log('[Titlebar] close clicked');
    invoke('close_window').catch(err => console.error('[Titlebar] close_window error:', err));
  });

  // 标题栏拖拽（替代 -webkit-app-region: drag，避免系统右键菜单）
  document.getElementById('titleBar')?.addEventListener('mousedown', (e) => {
    if (e.target.closest('.titlebar-controls')) return;
    if (e.button !== 0) return;
    invoke('start_window_drag');
  });

  // 标题栏双击切换最大化
  document.getElementById('titleBar')?.addEventListener('dblclick', (e) => {
    if (e.target.closest('.titlebar-controls')) return;
    invoke('toggle_maximize').then(updateMaximizeIcon);
  });

  // 监听窗口大小变化，自动更新图标
  tauriEvent?.listen('tauri://resize', updateMaximizeIcon);
  // 初始化图标状态
  updateMaximizeIcon();

  // 全局禁用默认右键菜单
  document.addEventListener('contextmenu', (e) => {
    e.preventDefault();
  });

  // 监听托盘事件
  tauriEvent?.listen('menu-action', ({ payload }) => {
    switch (payload) {
      case 'import': importJSON(); break;
      case 'export': exportDesktopNative(); break;
      case 'toggle-theme': toggleTheme(); break;
      case 'toggle-style': toggleStyle(); break;
      case 'new-album': openAddModal(); break;
      case 'topmost-enabled': updateTopmostUI(true); break;
      case 'topmost-disabled': updateTopmostUI(false); break;
      case 'toggle-topmost':
      case 'tray_topmost':
        toggleTopmostAction();
        break;
      case 'focus-search':
        document.getElementById('searchInput').focus();
        break;
      case 'about':
        showAlert("Xan's Music Ratings\nDesktop Edition\nv1.7.4");
        break;
    }
  });

  // 监听关闭请求：先保存数据，再退出
  tauriEvent?.listen('request-shutdown', async () => {
    try { await saveData(); } catch (_) {}
    invoke('graceful_exit');
  });

  // 全局禁用所有输入控件的浏览器历史记录与自动填充弹窗（"保存的信息"）
  document.addEventListener('focusin', (e) => {
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) {
      e.target.setAttribute('autocomplete', 'off');
      e.target.setAttribute('autocorrect', 'off');
      e.target.setAttribute('autocapitalize', 'off');
      e.target.setAttribute('spellcheck', 'false');
      e.target.setAttribute('data-lpignore', 'true');
      e.target.setAttribute('data-form-type', 'other');
    }
  }, true);

  // 切到后台或窗口失焦时主动释放工作集物理内存
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && window.__TAURI__) {
      invoke('trim_memory').catch(() => {});
    }
  });

  // 智能空闲内存回收器：用户停止操作 60 秒后温和清理 WorkingSet
  let _idleTimer = null;
  function resetIdleMemoryTimer() {
    clearTimeout(_idleTimer);
    _idleTimer = setTimeout(() => {
      if (window.__TAURI__) {
        invoke('trim_memory').catch(() => {});
      }
    }, 60000);
  }

  ['pointerdown', 'keydown', 'scroll', 'touchstart'].forEach(evt => {
    window.addEventListener(evt, resetIdleMemoryTimer, { passive: true });
  });
  let _lastMove = 0;
  window.addEventListener('mousemove', () => {
    const now = Date.now();
    if (now - _lastMove > 2000) {
      _lastMove = now;
      resetIdleMemoryTimer();
    }
  }, { passive: true });
  resetIdleMemoryTimer();

  // 启动时静默清理未引用的孤儿封面
  if (typeof appData !== 'undefined' && appData && Array.isArray(appData.sections)) {
    const allValidIds = [];
    for (const sec of appData.sections) {
      for (const grp of (sec.groups || [])) {
        for (const en of (grp.entries || [])) {
          if (en && en.id) allValidIds.push(en.id);
        }
      }
    }
    if (allValidIds.length > 0) {
      invoke('clean_orphan_covers', { validEntryIds: allValidIds }).catch(() => {});
    }
  }

  console.log('[Tauri] 桌面版功能已加载');
})();
