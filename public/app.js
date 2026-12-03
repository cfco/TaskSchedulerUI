'use strict';

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

const DEFAULT_FOLDER = '\\任务管家\\';

function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem('taskui.settings') || '{}');
    return {
      folder: normalizeFolder(saved.folder || DEFAULT_FOLDER),
      extraFolders: Array.isArray(saved.extraFolders)
        ? saved.extraFolders.map(normalizeFolder).filter((p, i, arr) => arr.indexOf(p) === i)
        : [],
    };
  } catch (_) {
    return { folder: DEFAULT_FOLDER, extraFolders: [] };
  }
}

function persistSettings() {
  state.settings.extraFolders = state.extraFolders.slice();
  try { localStorage.setItem('taskui.settings', JSON.stringify(state.settings)); } catch (_) { /* 隐私模式下忽略 */ }
}

function normalizeFolder(value) {
  let v = String(value || '').trim().replace(/\/+/g, '\\').replace(/\\+/g, '\\');
  if (!v) return '\\';
  if (!v.startsWith('\\')) v = '\\' + v;
  if (!v.endsWith('\\')) v += '\\';
  return v;
}

const state = {
  tasks: [],
  view: 'all',
  folder: null,
  search: '',
  editing: null,
  extraTriggerTimes: [],
  confirmCallback: null,
  settings: loadSettings(),
  extraFolders: [],
  showAll: false,
  loadError: null,
};

state.extraFolders = state.settings.extraFolders;

const DAY_LABELS = {
  Monday: '一', Tuesday: '二', Wednesday: '三', Thursday: '四',
  Friday: '五', Saturday: '六', Sunday: '日',
};

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
}

function displayFolder(path) {
  const value = String(path || '').replace(/\\+/g, '\\');
  if (!value || value === '\\') return '根目录';
  return value.replace(/^\\+/, '').replace(/\\+$/, '');
}

function qs(name, taskPath) {
  return `?name=${encodeURIComponent(name)}&path=${encodeURIComponent(taskPath)}`;
}

function icon(id, className = '') {
  return `<svg class="${className}"><use href="#i-${id}"/></svg>`;
}

function todayString() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

async function api(url, options = {}) {
  let response;
  try {
    response = await fetch(url, {
      headers: { 'Content-Type': 'application/json' },
      ...options,
    });
  } catch (e) {
    throw new Error('无法连接到本地服务，请确认服务正在运行。');
  }
  const data = await response.json().catch(() => ({ ok: false, error: '服务返回了无效数据' }));
  if (!data.ok) {
    const err = new Error(data.error || '操作失败');
    err.data = data;
    throw err;
  }
  return data;
}

function showLoading(show) { $('#loading').hidden = !show; }

function toast(message, type = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  const iconId = type === 'success' ? 'check' : type === 'error' ? 'close' : 'info';
  el.innerHTML = icon(iconId) + `<span>${esc(message)}</span>`;
  $('#toasts').appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transform = 'translateY(8px)'; }, 3200);
  setTimeout(() => el.remove(), 3700);
}

function normalizeState(t) {
  return String(t.state || '').toLowerCase();
}

function stateBadge(t) {
  switch (normalizeState(t)) {
    case 'ready': return '<span class="badge ready">已启用</span>';
    case 'running': return '<span class="badge running">运行中</span>';
    case 'queued': return '<span class="badge running">排队中</span>';
    case 'disabled': return '<span class="badge disabled">已禁用</span>';
    default: return '<span class="badge unknown">未知</span>';
  }
}

function resultCell(t) {
  if (t.lastResult === null || t.lastResult === undefined) return '<span class="cell-muted">—</span>';
  if (t.lastResult === 0) return '<span class="result-ok">成功</span>';
  return `<span class="result-fail" title="退出代码 ${esc(t.lastResult)}">失败 (${esc(t.lastResult)})</span>`;
}

function triggerText(t) {
  const list = Array.isArray(t.triggers) ? t.triggers : (t.triggers ? [t.triggers] : []);
  if (!list.length) return '<span class="cell-muted">手动运行</span>';
  // 先拼好纯文本，最后统一 esc，避免双重转义
  const times = list.map((tr) => {
    if (tr.repetitionInterval) {
      const raw = String(tr.repetitionInterval);
      const m = /^PT(\d+)M$/.exec(raw) || /^PT(\d+)H$/.exec(raw) || /^P(\d+)D$/.exec(raw);
      if (m) {
        const unit = raw.startsWith('PT') ? (raw.endsWith('M') ? '分钟' : '小时') : '天';
        return `每 ${m[1]} ${unit}`;
      }
      return tr.text || raw;
    }
    const start = String(tr.start || '');
    const time = start.includes(' ') ? start.split(' ')[1].slice(0, 5) : '';
    return time || tr.text || tr.type || '已计划';
  });
  if (times.length === 1) return esc(times[0]);
  return times.map((time) => `<span class="trigger-time">${esc(time)}</span>`).join('');
}

function isMyFolder(t) {
  return t.path === state.settings.folder || state.extraFolders.includes(t.path);
}

function scopeTasks() {
  return state.showAll ? state.tasks : state.tasks.filter(isMyFolder);
}

function filteredTasks() {
  const keyword = state.search.trim().toLowerCase();
  return scopeTasks().filter((t) => {
    if (state.view === 'enabled' && normalizeState(t) !== 'ready') return false;
    if (state.view === 'disabled' && normalizeState(t) !== 'disabled') return false;
    if (state.view === 'running' && !['running', 'queued'].includes(normalizeState(t))) return false;
    if (state.folder !== null && t.path !== state.folder) return false;
    if (keyword) {
      const haystack = [t.name, t.description, t.path, ...(t.actions || []).map((a) => `${a.execute} ${a.arguments}`)].join(' ').toLowerCase();
      if (!haystack.includes(keyword)) return false;
    }
    return true;
  });
}

function renderStats() {
  const scoped = scopeTasks();
  const all = scoped.length;
  const enabled = scoped.filter((t) => normalizeState(t) === 'ready').length;
  const running = scoped.filter((t) => ['running', 'queued'].includes(normalizeState(t))).length;
  const disabled = scoped.filter((t) => normalizeState(t) === 'disabled').length;
  const mine = state.tasks.filter(isMyFolder).length;
  $('#stat-total').textContent = all;
  $('#stat-enabled').textContent = enabled;
  $('#stat-running').textContent = running;
  $('#stat-disabled').textContent = disabled;
  $('#nav-count-mine').textContent = mine;
  $('#nav-count-all').textContent = all;
  $('#nav-count-enabled').textContent = enabled;
  $('#nav-count-running').textContent = running;
  $('#nav-count-disabled').textContent = disabled;
}

function renderFolders() {
  const counts = new Map();
  state.tasks.forEach((t) => counts.set(t.path, (counts.get(t.path) || 0) + 1));
  const mineFolders = [state.settings.folder, ...state.extraFolders]
    .filter((p, i, arr) => arr.indexOf(p) === i);
  const candidates = state.showAll
    ? Array.from(new Set([...mineFolders, ...counts.keys()]))
    : mineFolders;
  candidates.forEach((p) => { if (!counts.has(p)) counts.set(p, 0); });
  const folders = candidates.sort((a, b) => {
    if (a === b) return 0;
    if (a === state.settings.folder) return -1;
    if (b === state.settings.folder) return 1;
    const aMine = mineFolders.includes(a);
    const bMine = mineFolders.includes(b);
    if (aMine !== bMine) return aMine ? -1 : 1;
    return a.localeCompare(b);
  });
  $('#folder-list').innerHTML = folders.map((p) => `
    <button class="folder-item ${state.folder === p ? 'selected' : ''}" data-folder="${esc(p)}" title="${esc(p)}">
      ${icon('folder')}<span>${esc(displayFolder(p))}</span><b>${counts.get(p)}</b>
    </button>`).join('');
}

function renderTable() {
  const list = filteredTasks();
  $('#result-count').textContent = `${list.length} 个任务`;
  $('#empty-state').hidden = list.length > 0;
  if (!list.length && !state.loadError) {
    $('#empty-state').querySelector('h3').textContent = state.showAll ? '没有找到任务' : '我的任务文件夹里还没有任务';
    $('#empty-state').querySelector('p').textContent = state.showAll
      ? '试试调整搜索词或筛选条件，或者新建一个任务。'
      : `“${displayFolder(state.settings.folder)}”里暂时没有任务。点“更多...”可查看系统任务。`;
  }
  $('#task-body').innerHTML = list.map((t) => {
    const key = `data-name="${esc(t.name)}" data-path="${esc(t.path)}"`;
    const paused = normalizeState(t) === 'disabled';
    const desc = t.description ? esc(t.description) : esc(t.actions?.[0]?.execute || displayFolder(t.path));
    return `<tr>
      <td class="task-name"><button ${key} data-act="detail">${esc(t.name)}</button><small title="${esc(desc)}">${desc}</small></td>
      <td>${stateBadge(t)}</td>
      <td>${triggerText(t)}</td>
      <td class="cell-muted">${esc(t.lastRunTime || '从未运行')}</td>
      <td>${resultCell(t)}</td>
      <td class="cell-muted">${esc(t.nextRunTime || '—')}</td>
      <td><div class="actions">
        <button class="action-btn" ${key} data-act="run" title="立即运行">${icon('play')}</button>
        <button class="action-btn" ${key} data-act="toggle" title="${paused ? '启用' : '禁用'}">${icon(paused ? 'check' : 'pause')}</button>
        <button class="action-btn" ${key} data-act="edit" title="编辑">${icon('edit')}</button>
        <button class="action-btn" ${key} data-act="detail" title="详情">${icon('info')}</button>
        <button class="action-btn danger" ${key} data-act="delete" title="删除">${icon('trash')}</button>
      </div></td>
    </tr>`;
  }).join('');
}

function renderMoreButton() {
  const btn = $('#btn-more');
  if (!btn) return;
  btn.querySelector('span').textContent = state.showAll ? '收起系统任务' : '更多...';
  btn.classList.toggle('expanded', state.showAll);
  btn.title = state.showAll ? '只看我的任务' : '显示系统任务';
}

function render() {
  renderStats();
  renderFolders();
  renderTable();
  renderMoreButton();
}

async function loadTasks() {
  try {
    let endpoint = '/api/tasks';
    if (!state.showAll) {
      const paths = [state.settings.folder, ...state.extraFolders]
        .filter((p, i, arr) => arr.indexOf(p) === i);
      endpoint += '?' + paths.map((p) => 'path=' + encodeURIComponent(p)).join('&');
    }
    const data = await api(endpoint);
    state.tasks = Array.isArray(data.tasks) ? data.tasks : [];
    state.loadError = null;
    render();
  } catch (err) {
    state.tasks = [];
    state.loadError = err.message;
    render();
    $('#empty-state').hidden = false;
    $('#empty-state').querySelector('h3').textContent = '无法加载任务';
    $('#empty-state').querySelector('p').textContent = err.message;
    toast(err.message, 'error');
  }
}

function setView(view) {
  state.view = view;
  if (view === 'mine') state.showAll = false;
  state.folder = view === 'mine' ? state.settings.folder : null;
  $$('.nav-item').forEach((el) => el.classList.toggle('active', el.dataset.view === view));
  $$('.tab').forEach((el) => el.classList.toggle('active', el.dataset.view === view));
  render();
}

async function setShowAll(show) {
  state.showAll = show;
  state.folder = null;
  state.view = 'all';
  $$('.nav-item').forEach((el) => el.classList.toggle('active', el.dataset.view === 'all'));
  $$('.tab').forEach((el) => el.classList.toggle('active', el.dataset.view === 'all'));
  render();
  await loadTasks();
}

/* ---------- Editor ---------- */
function applyTriggerUI() {
  const type = $('#f-trigger-type').value;
  const scheduled = ['once', 'daily', 'weekly', 'repeat'].includes(type);
  $('#trigger-schedule').hidden = !scheduled;
  $('#f-daily-row').hidden = type !== 'daily';
  $('#f-repeat-row').hidden = type !== 'repeat';
  $('#f-repeat-end-row').hidden = type !== 'repeat';
  $('#f-weekly-row').hidden = type !== 'weekly';
  $('#f-weeks-row').hidden = type !== 'weekly';
}

function setEditorTab(name) {
  $$('.editor-tab').forEach((el) => el.classList.toggle('active', el.dataset.tab === name));
  $$('.form-page').forEach((el) => el.classList.toggle('active', el.dataset.page === name));
}

function renderExtraTriggers() {
  $('#extra-trigger-list').innerHTML = state.extraTriggerTimes.map((time, i) => `
    <span class="extra-trigger-chip">${esc(time)}<button type="button" data-index="${i}" title="移除">×</button></span>`).join('');
}

function addExtraTrigger() {
  const value = $('#f-extra-time').value.trim();
  if (!value || !/^\d{2}:\d{2}$/.test(value)) return toast('请选择有效的附加时间', 'error');
  if (state.extraTriggerTimes.includes(value)) return toast('该时间已添加', 'error');
  state.extraTriggerTimes.push(value);
  state.extraTriggerTimes.sort();
  renderExtraTriggers();
}

async function openEditor(task = null) {
  state.editing = task;
  $('#editor-title').textContent = task ? '编辑任务' : '新建任务';
  $('#editor-subtitle').textContent = task ? `${displayFolder(task.path)} / ${task.name}` : '设置任务的运行方式与时间';
  $('#task-form').reset();
  $('#f-date').value = todayString();
  state.extraTriggerTimes = Array.isArray(task?.triggers)
    ? task.triggers.slice(1).map((tr) => (String(tr.start || '').split(' ')[1] || '').slice(0, 5)).filter((s) => /^\d{2}:\d{2}$/.test(s))
    : [];

  const trigger = task?.triggers?.[0] || null;
  let type = 'daily';
  let date = todayString();
  let time = '09:00';
  let daysInterval = 1;
  let weeksInterval = 1;
  let intervalValue = 15;
  let intervalUnit = 'minute';
  let endDate = '';
  let endTime = '23:59';
  let weekdays = ['Monday'];

  if (trigger) {
    const typeMap = { Time: 'once', Daily: 'daily', Weekly: 'weekly', Logon: 'atlogon', Boot: 'atstartup' };
    type = typeMap[trigger.type] || (trigger.repetitionInterval ? 'repeat' : 'daily');
    if (trigger.start) {
      const parts = String(trigger.start).split(' ');
      date = parts[0] || date;
      time = (parts[1] || time).slice(0, 5);
    }
    daysInterval = trigger.daysInterval || 1;
    weeksInterval = trigger.weeksInterval || 1;
    if (Array.isArray(trigger.daysOfWeek) && trigger.daysOfWeek.length) {
      weekdays = trigger.daysOfWeek.map((d) => String(d).charAt(0).toUpperCase() + String(d).slice(1).toLowerCase());
    }
    if (trigger.repetitionInterval) {
      const raw = String(trigger.repetitionInterval);
      let m = /^PT(\d+)M$/.exec(raw);
      if (m) { intervalValue = Number(m[1]); intervalUnit = 'minute'; }
      else {
        m = /^PT(\d+)H$/.exec(raw);
        if (m) { intervalValue = Number(m[1]); intervalUnit = 'hour'; }
        else {
          m = /^P(\d+)D$/.exec(raw);
          if (m) { intervalValue = Number(m[1]); intervalUnit = 'day'; }
        }
      }
      type = 'repeat';
      // Windows 存的是 Duration（如 P1DT12H），换算成结束日期回填
      const duration = String(trigger.repetitionDuration || '');
      const durationDays = Number((/(\d+)D/.exec(duration) || [])[1] || 0);
      if (duration && durationDays < 3000) {
        const days = durationDays;
        const hours = Number((/(\d+)H/.exec(duration) || [])[1] || 0);
        const minutes = Number((/(\d+)M/.exec(duration) || [])[1] || 0);
        if (days || hours || minutes) {
          const startParts = String(trigger.start || '').split(' ');
          const base = startParts[0] ? new Date(`${startParts[0]}T${startParts[1] || '00:00'}`) : new Date();
          base.setDate(base.getDate() + days);
          base.setHours(base.getHours() + hours);
          base.setMinutes(base.getMinutes() + minutes);
          const pad = (n) => String(n).padStart(2, '0');
          endDate = `${base.getFullYear()}-${pad(base.getMonth() + 1)}-${pad(base.getDate())}`;
          endTime = `${pad(base.getHours())}:${pad(base.getMinutes())}`;
        }
      }
    }
  }

  $('#f-name').value = task?.name || '';
  $('#f-desc').value = task?.description || '';
  $('#f-path').value = task?.path || state.settings.folder;
  $('#f-trigger-type').value = type;
  $('#f-date').value = date;
  $('#f-time').value = time;
  $('#f-days-interval').value = daysInterval;
  $('#f-weeks-interval').value = weeksInterval;
  $('#f-interval-value').value = intervalValue;
  $('#f-interval-unit').value = intervalUnit;
  $('#f-end-date').value = endDate;
  $('#f-end-time').value = endTime;
  $$('#f-weekdays input').forEach((el) => { el.checked = weekdays.includes(el.value); });
  $('#f-execute').value = task?.actions?.[0]?.execute || '';
  $('#f-args').value = task?.actions?.[0]?.arguments || '';
  $('#f-workdir').value = task?.actions?.[0]?.workingDirectory || '';
  $('#f-account').value = String(task?.runAs || '').toLowerCase() === 'system' ? 'system' : 'current';
  $('#f-highest').checked = String(task?.runLevel || 'Highest') === 'Highest';
  $('#f-startwhen').checked = false;
  $('#f-hidden').checked = false;

  if (task) {
    try {
      const data = await api('/api/task' + qs(task.name, task.path));
      $('#f-startwhen').checked = !!data.settings?.startWhenAvailable;
      $('#f-hidden').checked = !!data.settings?.hidden;
    } catch (_) { /* 详情读取失败不影响编辑 */ }
  }

  applyTriggerUI();
  renderExtraTriggers();
  setEditorTab('general');
  $('#editor-overlay').hidden = false;
  setTimeout(() => $('#f-name').focus(), 50);
}

function buildTriggerPayload() {
  return {
    type: $('#f-trigger-type').value,
    date: $('#f-date').value,
    time: $('#f-time').value || '09:00',
    daysInterval: Number($('#f-days-interval').value) || 1,
    weeksInterval: Number($('#f-weeks-interval').value) || 1,
    hoursInterval: Number($('#f-interval-value').value) || 1,
    intervalValue: Number($('#f-interval-value').value) || 1,
    intervalUnit: $('#f-interval-unit').value,
    endDate: $('#f-trigger-type').value === 'repeat' ? $('#f-end-date').value : '',
    endTime: $('#f-trigger-type').value === 'repeat' ? ($('#f-end-time').value || '23:59') : '',
    daysOfWeek: $$('#f-weekdays input:checked').map((el) => el.value),
  };
}

function collectPayload() {
  const mainTrigger = buildTriggerPayload();
  return {
    name: $('#f-name').value.trim(),
    path: $('#f-path').value.trim() || state.settings.folder,
    description: $('#f-desc').value.trim(),
    trigger: mainTrigger,
    triggers: [
      mainTrigger,
      ...state.extraTriggerTimes.map((time) => ({
        type: 'daily',
        date: $('#f-date').value,
        time,
        daysInterval: Number($('#f-days-interval').value) || 1,
        daysOfWeek: [],
      })),
    ],
    actionCmd: {
      execute: $('#f-execute').value.trim(),
      arguments: $('#f-args').value.trim(),
      workingDirectory: $('#f-workdir').value.trim(),
    },
    account: $('#f-account').value,
    highest: $('#f-highest').checked,
    hidden: $('#f-hidden').checked,
    startWhenAvailable: $('#f-startwhen').checked,
    originalName: state.editing?.name || '',
    originalPath: state.editing?.path || '',
  };
}

async function saveTask(event) {
  event.preventDefault();
  await submitTask(false);
}

async function submitTask(allowOverwrite) {
  const payload = collectPayload();
  if (!payload.name) return toast('请填写任务名称', 'error');
  if (!payload.actionCmd.execute) { setEditorTab('action'); return toast('请填写要运行的程序或脚本', 'error'); }
  if (allowOverwrite) payload.allowOverwrite = true;
  showLoading(true);
  try {
    await api('/api/tasks', {
      method: state.editing ? 'PUT' : 'POST',
      body: JSON.stringify(payload),
    });
    $('#editor-overlay').hidden = true;
    $('#confirm-overlay').hidden = true;
    toast(state.editing ? '任务已更新' : '任务创建成功', 'success');
    await loadTasks();
  } catch (err) {
    if (err.data?.exists && !allowOverwrite) {
      askConfirm('覆盖已有任务？', `“${payload.name}”已存在，覆盖将替换它的触发器、操作和设置，此操作无法撤销。`, () => submitTask(true), '覆盖保存');
    } else {
      toast(err.message, 'error');
    }
  } finally {
    showLoading(false);
  }
}

/* ---------- Task actions ---------- */
function findTask(name, taskPath) {
  return state.tasks.find((t) => t.name === name && t.path === taskPath);
}

async function runTask(t) {
  showLoading(true);
  try {
    await api('/api/tasks/run', { method: 'POST', body: JSON.stringify({ name: t.name, path: t.path }) });
    toast('已触发运行，正在刷新状态…', 'success');
    setTimeout(loadTasks, 1200);
  } catch (err) { toast(err.message, 'error'); }
  finally { showLoading(false); }
}

async function toggleTask(t) {
  const op = normalizeState(t) === 'disabled' ? 'enable' : 'disable';
  showLoading(true);
  try {
    await api(`/api/tasks/${op}`, { method: 'POST', body: JSON.stringify({ name: t.name, path: t.path }) });
    toast(op === 'enable' ? '任务已启用' : '任务已禁用', 'success');
    await loadTasks();
  } catch (err) { toast(err.message, 'error'); }
  finally { showLoading(false); }
}

function askConfirm(title, text, callback, confirmText = '确认') {
  $('#confirm-title').textContent = title;
  $('#confirm-text').textContent = text;
  const yesBtn = $('#btn-confirm-yes');
  yesBtn.textContent = confirmText;
  delete yesBtn.dataset.armed;
  state.confirmCallback = callback;
  $('#confirm-overlay').hidden = false;
}

async function deleteTask(t) {
  askConfirm('删除任务？', `“${t.name}”将从 Windows 任务计划程序中永久移除，此操作无法撤销。`, async () => {
    showLoading(true);
    try {
      await api('/api/tasks' + qs(t.name, t.path), { method: 'DELETE' });
      $('#confirm-overlay').hidden = true;
      toast('任务已删除', 'success');
      await loadTasks();
    } catch (err) { toast(err.message, 'error'); }
    finally { showLoading(false); }
  }, '确认删除');
}

/* ---------- Settings ---------- */
function openSettings() {
  $('#settings-folder').value = state.settings.folder;
  $('#settings-overlay').hidden = false;
}

function saveSettings() {
  const folder = normalizeFolder($('#settings-folder').value);
  state.settings.folder = folder;
  persistSettings();
  if (state.view === 'mine') state.folder = folder;
  $('#settings-overlay').hidden = true;
  render();
  toast(`默认文件夹已设为 ${displayFolder(folder)}`, 'success');
}

async function createFolder() {
  const folder = normalizeFolder($('#settings-folder').value);
  if (folder === '\\') return toast('根目录无需创建', 'error');
  showLoading(true);
  try {
    const data = await api('/api/folder', { method: 'POST', body: JSON.stringify({ path: folder }) });
    if (!state.extraFolders.includes(data.path)) state.extraFolders.push(data.path);
    persistSettings();
    toast(`文件夹已创建：${data.path}`, 'success');
    renderFolders();
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    showLoading(false);
  }
}

/* ---------- Backup ---------- */
async function exportBackup() {
  showLoading(true);
  try {
    const paths = [state.settings.folder, ...state.extraFolders]
      .filter((p, i, arr) => arr.indexOf(p) === i);
    const endpoint = '/api/backup/export?' + paths.map((p) => 'path=' + encodeURIComponent(p)).join('&');
    const data = await api(endpoint);
    const pkg = {
      format: 'taskui-backup',
      version: 1,
      exportedAt: new Date().toISOString(),
      settings: { folder: state.settings.folder, extraFolders: state.extraFolders.slice() },
      tasks: Array.isArray(data.tasks) ? data.tasks : [],
    };
    const blob = new Blob([JSON.stringify(pkg, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `任务管家备份-${todayString()}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    toast(`已导出 ${pkg.tasks.length} 个任务`, 'success');
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    showLoading(false);
  }
}

function restoreBackupSettings(pkg) {
  const settings = pkg.settings || {};
  if (settings.folder) state.settings.folder = normalizeFolder(settings.folder);
  state.extraFolders = Array.isArray(settings.extraFolders)
    ? settings.extraFolders.map(normalizeFolder).filter((p, i, arr) => arr.indexOf(p) === i)
    : [];
  persistSettings();
}

async function importBackup(file) {
  let pkg;
  try {
    pkg = JSON.parse(await file.text());
  } catch (_) {
    return toast('备份文件不是有效的 JSON', 'error');
  }
  await confirmImport(pkg);
}

async function confirmImport(pkg) {
  if (!pkg || pkg.format !== 'taskui-backup' || !Array.isArray(pkg.tasks)) {
    return toast('这不是任务管家的备份包', 'error');
  }
  if (!pkg.tasks.length) return toast('备份包里没有任务', 'error');

  const conflict = $('#import-conflict').value;
  const remapUser = $('#import-remap').checked;
  const conflictText = conflict === 'skip' ? '跳过' : conflict === 'overwrite' ? '覆盖' : '改名保留两份';
  askConfirm('导入任务？', `将导入 ${pkg.tasks.length} 个任务，同名任务${conflictText}；同时恢复文件夹设置。不会删除已有任务。`, async () => {
    $('#confirm-overlay').hidden = true;
    showLoading(true);
    try {
      const data = await api('/api/backup/import', {
        method: 'POST',
        body: JSON.stringify({ tasks: pkg.tasks, conflict, remapUser }),
      });
      restoreBackupSettings(pkg);
      await loadTasks();
      toast(`导入完成：成功 ${data.created}，跳过 ${data.skipped}，失败 ${data.failed}`, data.failed ? 'error' : 'success');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      showLoading(false);
    }
  }, '确认导入');
}

function setWebDavStatus(text, type = '') {
  const el = $('#webdav-status');
  el.textContent = text;
  el.className = 'backup-status' + (type ? ' ' + type : '');
}

async function loadWebDavConfig() {
  try {
    const data = await api('/api/webdav/config');
    $('#webdav-url').value = data.url || 'https://dav.jianguoyun.com/dav/';
    $('#webdav-user').value = data.username || '';
    $('#webdav-path').value = data.remotePath || '我的坚果云/taskui-backup.json';
    setWebDavStatus(data.configured ? '已配置云端，凭证保存在本机' : '尚未配置云端', data.configured ? '' : 'error');
  } catch (err) {
    setWebDavStatus(err.message, 'error');
  }
}

async function saveWebDavConfig() {
  try {
    await api('/api/webdav/config', {
      method: 'POST',
      body: JSON.stringify({
        url: $('#webdav-url').value.trim(),
        username: $('#webdav-user').value.trim(),
        password: $('#webdav-pass').value,
        remotePath: $('#webdav-path').value.trim(),
      }),
    });
    $('#webdav-pass').value = '';
    toast('WebDAV 配置已保存到本机', 'success');
    await loadWebDavConfig();
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function uploadToCloud() {
  showLoading(true);
  try {
    const paths = [state.settings.folder, ...state.extraFolders]
      .filter((p, i, arr) => arr.indexOf(p) === i);
    const data = await api('/api/webdav/upload', {
      method: 'POST',
      body: JSON.stringify({
        paths,
        settings: { folder: state.settings.folder, extraFolders: state.extraFolders },
      }),
    });
    setWebDavStatus(`已上传 ${data.count} 个任务 · ${data.uploadedAt}`, 'success');
    toast(`已上传 ${data.count} 个任务到云端`, 'success');
  } catch (err) {
    setWebDavStatus(err.message, 'error');
    toast(err.message, 'error');
  } finally {
    showLoading(false);
  }
}

async function downloadFromCloud() {
  showLoading(true);
  try {
    const data = await api('/api/webdav/download', { method: 'POST', body: '{}' });
    setWebDavStatus('云端备份已下载，请确认导入', 'success');
    await confirmImport(data.backup);
  } catch (err) {
    setWebDavStatus(err.message, 'error');
    toast(err.message, 'error');
  } finally {
    showLoading(false);
  }
}

function setGithubStatus(text, type = '') {
  const el = $('#github-status');
  el.textContent = text;
  el.className = 'backup-status' + (type ? ' ' + type : '');
}

async function loadGithubConfig() {
  try {
    const data = await api('/api/github/config');
    $('#github-owner').value = data.owner || '';
    $('#github-repo').value = data.repo || '';
    $('#github-branch').value = data.branch || 'main';
    $('#github-path').value = data.remotePath || 'taskui-backup.json';
    setGithubStatus(data.configured ? '已配置 GitHub 私有仓库，token 保存在本机' : '尚未配置 GitHub', data.configured ? '' : 'error');
  } catch (err) {
    setGithubStatus(err.message, 'error');
  }
}

async function saveGithubConfig() {
  try {
    await api('/api/github/config', {
      method: 'POST',
      body: JSON.stringify({
        token: $('#github-token').value.trim(),
        owner: $('#github-owner').value.trim(),
        repo: $('#github-repo').value.trim(),
        branch: $('#github-branch').value.trim(),
        remotePath: $('#github-path').value.trim(),
      }),
    });
    $('#github-token').value = '';
    toast('GitHub 配置已保存到本机', 'success');
    await loadGithubConfig();
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function uploadToGithub() {
  showLoading(true);
  try {
    const paths = [state.settings.folder, ...state.extraFolders]
      .filter((p, i, arr) => arr.indexOf(p) === i);
    const data = await api('/api/github/upload', {
      method: 'POST',
      body: JSON.stringify({
        paths,
        settings: { folder: state.settings.folder, extraFolders: state.extraFolders },
      }),
    });
    const action = data.updated ? '已更新' : '已上传';
    setGithubStatus(`${action} ${data.count} 个任务到私有仓库 · ${data.uploadedAt}`, 'success');
    toast(`${action} ${data.count} 个任务到 GitHub 私有仓库`, 'success');
  } catch (err) {
    setGithubStatus(err.message, 'error');
    toast(err.message, 'error');
  } finally {
    showLoading(false);
  }
}

async function downloadFromGithub() {
  showLoading(true);
  try {
    const data = await api('/api/github/download', { method: 'POST', body: '{}' });
    setGithubStatus('GitHub 备份已下载，请确认导入', 'success');
    await confirmImport(data.backup);
  } catch (err) {
    setGithubStatus(err.message, 'error');
    toast(err.message, 'error');
  } finally {
    showLoading(false);
  }
}

/* ---------- Detail drawer ---------- */
async function openDetail(t) {
  showLoading(true);
  try {
    const data = await api('/api/task' + qs(t.name, t.path));
    const task = data.task || t;
    const s = data.settings || {};
    const triggerItems = (Array.isArray(task.triggers) ? task.triggers : []).map((tr) => `<li>${esc(tr.text || tr.type)}${tr.start ? ` · 自 ${esc(tr.start)}` : ''}</li>`).join('') || '<li>手动运行（无触发器）</li>';
    const actionItems = (Array.isArray(task.actions) ? task.actions : []).map((a) =>
      `<li><code>${esc(a.execute || '—')}</code>${a.arguments ? ` ${esc(a.arguments)}` : ''}${a.workingDirectory ? `<br><span class="cell-muted">起始目录：${esc(a.workingDirectory)}</span>` : ''}</li>`).join('') || '<li>无操作</li>';
    const flag = (v) => (v ? '是' : '否');

    $('#detail-title').textContent = task.name;
    $('#detail-subtitle').textContent = `${displayFolder(task.path)} · ${stateBadge(task).replace(/<[^>]+>/g, '')}`;
    $('#detail-body').innerHTML = `
      <div class="detail-group"><h3>基本信息</h3><dl class="detail-grid">
        <dt>任务名称</dt><dd>${esc(task.name)}</dd>
        <dt>所在文件夹</dt><dd>${esc(displayFolder(task.path))}</dd>
        <dt>状态</dt><dd>${stateBadge(task)}</dd>
        <dt>描述</dt><dd>${esc(task.description || '—')}</dd>
        <dt>作者</dt><dd>${esc(task.author || '—')}</dd>
        <dt>运行身份</dt><dd>${esc(task.runAs || '—')}（${esc(task.logonType || '—')}）</dd>
        <dt>权限级别</dt><dd>${esc(task.runLevel || '—')}</dd>
      </dl></div>
      <div class="detail-group"><h3>触发器</h3><ul>${triggerItems}</ul></div>
      <div class="detail-group"><h3>操作</h3><ul>${actionItems}</ul></div>
      <div class="detail-group"><h3>运行信息</h3><dl class="detail-grid">
        <dt>上次运行</dt><dd>${esc(task.lastRunTime || '从未运行')}</dd>
        <dt>上次结果</dt><dd>${resultCell(task)}</dd>
        <dt>下次运行</dt><dd>${esc(task.nextRunTime || '—')}</dd>
        <dt>错过次数</dt><dd>${esc(task.missedRuns ?? 0)}</dd>
      </dl></div>
      <div class="detail-group"><h3>设置</h3><dl class="detail-grid">
        <dt>隐藏</dt><dd>${flag(s.hidden)}</dd>
        <dt>错过后补跑</dt><dd>${flag(s.startWhenAvailable)}</dd>
        <dt>仅在空闲时</dt><dd>${flag(s.runOnlyIfIdle)}</dd>
        <dt>唤醒计算机</dt><dd>${flag(s.wakeToRun)}</dd>
        <dt>超时限制</dt><dd>${esc(s.executionTimeLimit || '—')}</dd>
        <dt>多实例策略</dt><dd>${esc(s.multipleInstances || '—')}</dd>
      </dl></div>
      <div class="detail-group"><h3>运行历史（最近 30 天）</h3>
        <button class="ghost-btn" id="btn-history">加载历史记录</button>
        <div id="history-area" style="margin-top:10px"></div>
      </div>
      <details class="xml-box"><summary>查看任务 XML 定义</summary><pre>${esc(data.xml || '')}</pre></details>
    `;
    $('#detail-overlay').hidden = false;
    $('#btn-history').addEventListener('click', async () => {
      $('#history-area').innerHTML = '<span class="cell-muted">正在加载…</span>';
      try {
        const h = await api('/api/history' + qs(task.name, task.path));
        const events = Array.isArray(h.events) ? h.events : [];
        $('#history-area').innerHTML = events.length
          ? `<ul class="history-list">${events.map((e) => `<li><time>${esc(e.time)} · ${esc(e.level)} · 事件 ${esc(e.id)}</time>${esc(e.message)}</li>`).join('')}</ul>`
          : '<div class="history-note">最近 30 天没有找到该任务的运行记录。</div>';
      } catch (err) {
        $('#history-area').innerHTML = `<div class="history-note">${esc(err.message)}</div>`;
      }
    });
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    showLoading(false);
  }
}

/* ---------- Events ---------- */
$('#btn-new').addEventListener('click', () => openEditor());
$('#btn-settings').addEventListener('click', openSettings);
$('#btn-save-settings').addEventListener('click', saveSettings);
$('#btn-create-folder').addEventListener('click', createFolder);
$('#btn-refresh').addEventListener('click', async () => {
  const btn = $('#btn-refresh');
  btn.classList.add('spinning');
  await loadTasks();
  btn.classList.remove('spinning');
  toast('已刷新任务列表', 'success');
});
$('#btn-more').addEventListener('click', () => setShowAll(!state.showAll));
$('#btn-export').addEventListener('click', exportBackup);
$('#btn-import').addEventListener('click', () => $('#import-file').click());
$('#import-file').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (file) await importBackup(file);
});
$('#btn-webdav-save').addEventListener('click', saveWebDavConfig);
$('#btn-webdav-upload').addEventListener('click', uploadToCloud);
$('#btn-webdav-download').addEventListener('click', downloadFromCloud);
$('#btn-github-save').addEventListener('click', saveGithubConfig);
$('#btn-github-upload').addEventListener('click', uploadToGithub);
$('#btn-github-download').addEventListener('click', downloadFromGithub);
$('#search').addEventListener('input', (e) => { state.search = e.target.value; renderTable(); });
$$('.nav-item, .tab').forEach((el) => el.addEventListener('click', () => setView(el.dataset.view)));
$('#folder-list').addEventListener('click', (e) => {
  const btn = e.target.closest('.folder-item');
  if (!btn) return;
  state.folder = state.folder === btn.dataset.folder ? null : btn.dataset.folder;
  if (state.folder) state.view = state.folder === state.settings.folder ? 'mine' : 'all';
  $$('.nav-item').forEach((el) => el.classList.toggle('active', el.dataset.view === state.view));
  $$('.tab').forEach((el) => el.classList.toggle('active', el.dataset.view === state.view));
  renderFolders();
  renderTable();
});
$('#task-body').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const t = findTask(btn.dataset.name, btn.dataset.path);
  if (!t) return;
  switch (btn.dataset.act) {
    case 'run': runTask(t); break;
    case 'toggle': toggleTask(t); break;
    case 'edit': openEditor(t); break;
    case 'detail': openDetail(t); break;
    case 'delete': deleteTask(t); break;
  }
});
$('#editor-tabs').addEventListener('click', (e) => {
  const tab = e.target.closest('.editor-tab');
  if (tab) setEditorTab(tab.dataset.tab);
});
$('#f-trigger-type').addEventListener('change', applyTriggerUI);
$('#btn-add-trigger').addEventListener('click', addExtraTrigger);
$('#extra-trigger-list').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-index]');
  if (!btn) return;
  state.extraTriggerTimes.splice(Number(btn.dataset.index), 1);
  renderExtraTriggers();
});
$('#task-form').addEventListener('submit', saveTask);
$('#btn-browse').addEventListener('click', async () => {
  try {
    const data = await api('/api/browse', { method: 'POST' });
    if (data.path) $('#f-execute').value = data.path;
  } catch (err) { toast(err.message, 'error'); }
});
$$('.quick-actions button').forEach((btn) => btn.addEventListener('click', () => { $('#f-execute').value = btn.dataset.exe; }));
$('#btn-confirm-yes').addEventListener('click', () => {
  const btn = $('#btn-confirm-yes');
  if (!state.confirmCallback) return;
  if (!btn.dataset.armed) {
    btn.dataset.armed = '1';
    btn.textContent = '再点一次确认';
    return;
  }
  state.confirmCallback();
});
$$('[data-close]').forEach((btn) => btn.addEventListener('click', () => { $(`#${btn.dataset.close}-overlay`).hidden = true; }));
$$('.overlay').forEach((overlay) => overlay.addEventListener('mousedown', (e) => {
  if (e.target === overlay) overlay.hidden = true;
}));
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') $$('.overlay').forEach((o) => { o.hidden = true; });
});

const now = new Date();
const week = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'][now.getDay()];
$('#today-text').textContent = `${now.getFullYear()} 年 ${now.getMonth() + 1} 月 ${now.getDate()} 日 · ${week} · 轻松管理你的定时任务`;

// 侧边栏不依赖任务接口，先渲染，避免接口返回前文件夹列表空白
renderFolders();
renderMoreButton();
loadTasks();
loadWebDavConfig();
loadGithubConfig();
