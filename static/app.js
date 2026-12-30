/**
 * Main UI Controller for Canon LBP 2900 Cloud Print & ESP32-S3 Web Flasher Studio.
 * Works seamlessly in BOTH:
 *   1. Full Server Mode (FastAPI backend on Render.com / localhost:8088)
 *   2. Static GitHub Pages Mode (100% self-hosted Web Flasher + Serial Monitor + optional remote Cloud Backend URL)
 */

import {
  createTextSource,
  loadFileSource,
  parsePageSelection,
  renderPreviewCanvas,
  renderSourceToUrf,
} from './urf-encoder.js';
import { EspWebFlasher } from './flasher.js';
import { SerialMonitorController } from './serial-monitor.js';

const STORAGE_DEVICE_KEY = 'lbp2900_cloud_device_v1';
const STORAGE_STATIC_CFG = 'lbp2900_static_cfg_v1';
const STORAGE_STATIC_AUTH = 'lbp2900_static_auth_v1';
const STORAGE_REMOTE_TOKEN = 'lbp2900_remote_token_v1';

// Default SHA-256("admin:canon2900") for Static GitHub Pages lockscreen (overridable in Settings)
const DEFAULT_STATIC_USER = 'admin';
const DEFAULT_STATIC_PASS_HASH = '6b65374f0dc14df4d1ae2c8ea8d7df423c42425e892077aa58778a6efdac91d3';

const state = {
  backendMode: 'server', // 'server' | 'static'
  apiBase: '', // '' for same-origin FastAPI, or configured Render URL in static mode
  authenticated: false,
  requireLogin: true,
  settings: {
    site_title: 'Canon LBP 2900 Cloud Studio',
    site_subtitle: 'In từ xa tức thời (Long-Poll) • AirPrint nội bộ • Tự nạp Firmware ESP32-S3',
    cloud_backend_url: 'https://canon-lbp2900-cloud.onrender.com',
    require_login: true,
    default_paper: 'A4',
    default_dpi: 300,
    default_baudrate: 460800,
    default_darkness: 0,
    admin_username: 'admin',
  },
  device: loadSavedDevice(),
  deviceStatus: null,
  jobs: [],
  inputMode: 'file',
  source: null,
  previewPage: 0,
  catalog: [],
  selectedProfileId: null,
  detectedCloud: null,
  deferredPwaPrompt: null,
  sse: null,
  preRender: { key: '', blob: null, sheets: 0, totalSheets: 0, ms: 0, timer: null, seq: 0 },
};

function loadSavedDevice() {
  try {
    const raw = localStorage.getItem(STORAGE_DEVICE_KEY);
    if (!raw) return { deviceId: '', pin: '' };
    const parsed = JSON.parse(raw);
    return { deviceId: parsed.deviceId || '', pin: parsed.pin || '' };
  } catch (_) {
    return { deviceId: '', pin: '' };
  }
}

function saveDevice(deviceId, pin) {
  state.device = { deviceId: deviceId.trim().toUpperCase(), pin: pin.trim() };
  localStorage.setItem(STORAGE_DEVICE_KEY, JSON.stringify(state.device));
  syncDeviceInputs();
}

function loadStaticConfig() {
  try {
    const raw = localStorage.getItem(STORAGE_STATIC_CFG);
    if (raw) return JSON.parse(raw);
  } catch (_) {}
  return {
    ...state.settings,
    admin_username: DEFAULT_STATIC_USER,
    pass_hash: DEFAULT_STATIC_PASS_HASH,
  };
}

function saveStaticConfig(cfg) {
  localStorage.setItem(STORAGE_STATIC_CFG, JSON.stringify(cfg));
}

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

const $ = (id) => document.getElementById(id);

function toast(msg, kind = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${kind === 'err' ? 'err' : kind === 'ok' ? 'ok' : ''}`;
  el.textContent = msg;
  $('toastWrap').appendChild(el);
  setTimeout(() => el.remove(), 4500);
}

function fmtBytes(n) {
  if (!n || n < 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts * 1000);
  return d.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function portalApiBase() {
  if (state.backendMode === 'server') return '';
  return (state.settings.cloud_backend_url || '').replace(/\/+$/, '');
}

function authHeaders() {
  const h = {
    'X-Device-Id': state.device.deviceId,
    'X-Device-Pin': state.device.pin,
  };
  const tok = localStorage.getItem(STORAGE_REMOTE_TOKEN) || sessionStorage.getItem(STORAGE_REMOTE_TOKEN);
  if (tok) h['Authorization'] = `Bearer ${tok}`;
  return h;
}

// ---------------------------------------------------------------------------
// Lockscreen Clock & Authentication

function updateLockClock() {
  const now = new Date();
  const clk = $('lockClock');
  const dt = $('lockDate');
  if (clk) clk.textContent = now.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  if (dt) dt.textContent = now.toLocaleDateString('vi-VN', { weekday: 'long', day: '2-digit', month: '2-digit', year: 'numeric' });
}
updateLockClock();
setInterval(updateLockClock, 1000);

function applySettingsToUI(cfg) {
  state.settings = { ...state.settings, ...cfg };
  state.requireLogin = Boolean(state.settings.require_login);

  const title = state.settings.site_title || 'Canon LBP 2900 Cloud Studio';
  const sub = state.settings.site_subtitle || 'In từ xa qua Internet • AirPrint nội bộ • Tự nạp Firmware ESP32-S3';
  document.title = title;
  $('brandTitle').textContent = title;
  $('brandSubtitle').textContent = sub;
  $('lockTitle').textContent = title;

  $('cfgTitle').value = title;
  $('cfgSubtitle').value = sub;
  $('cfgCloudUrl').value = state.settings.cloud_backend_url || '';
  $('cfgPaper').value = state.settings.default_paper || 'A4';
  $('cfgDpi').value = String(state.settings.default_dpi || 600);
  $('cfgBaud').value = String(state.settings.default_baudrate || 460800);
  $('cfgDarkness').value = String(state.settings.default_darkness || 0);
  $('cfgRequireLogin').checked = Boolean(state.settings.require_login);
  $('loginUser').value = state.settings.admin_username || 'admin';

  // Apply defaults to Print & Flasher controls
  $('optPaper').value = state.settings.default_paper || 'A4';
  $('optDpi').value = String(state.settings.default_dpi || 600);
  $('flashBaud').value = String(state.settings.default_baudrate || 460800);
  $('optDarkness').value = String(state.settings.default_darkness || 0);
  $('darknessVal').textContent = String(state.settings.default_darkness || 0);

  $('btnLockApp').classList.toggle('hidden', !state.requireLogin);
}

function showLock(show) {
  $('lockOverlay').classList.toggle('hidden', !show);
  if (show) {
    $('loginError').textContent = '';
    $('loginPass').value = '';
    setTimeout(() => $('loginPass').focus(), 50);
  }
}

async function initAuthAndSettings() {
  try {
    const res = await fetch('./api/auth/status', { cache: 'no-store' });
    const ct = res.headers.get('content-type') || '';
    if (res.ok && ct.includes('application/json')) {
      const data = await res.json();
      state.backendMode = 'server';
      applySettingsToUI(data.settings || {});
      state.authenticated = Boolean(data.authenticated);
      showLock(!state.authenticated);
      if (state.authenticated) {
        onUnlocked();
      }
      return;
    }
  } catch (_) {}

  // Static GitHub Pages Mode fallback
  state.backendMode = 'static';
  $('staticCloudBanner').classList.remove('hidden');
  $('lockModeNote').textContent = 'Chế độ GitHub Pages tự chủ • Đăng nhập cục bộ bằng SHA-256';
  const scfg = loadStaticConfig();
  applySettingsToUI(scfg);

  const savedAuth = localStorage.getItem(STORAGE_STATIC_AUTH) || sessionStorage.getItem(STORAGE_STATIC_AUTH);
  state.authenticated = !scfg.require_login || savedAuth === scfg.pass_hash;
  showLock(!state.authenticated);
  if (state.authenticated) {
    onUnlocked();
  }
}

$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const username = $('loginUser').value.trim();
  const password = $('loginPass').value;
  const remember = $('loginRemember').checked;
  const errEl = $('loginError');
  errEl.textContent = '';

  if (state.backendMode === 'server') {
    try {
      const res = await fetch('./api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password, remember }),
      });
      const data = await res.json();
      if (!res.ok) {
        errEl.textContent = data.detail || 'Đăng nhập thất bại.';
        return;
      }
      if (data.token) {
        (remember ? localStorage : sessionStorage).setItem(STORAGE_REMOTE_TOKEN, data.token);
      }
      applySettingsToUI(data.settings || {});
      state.authenticated = true;
      showLock(false);
      toast(`Chào mừng ${username}! Đã mở khóa hệ thống.`, 'ok');
      onUnlocked();
    } catch (err) {
      errEl.textContent = 'Không kết nối được máy chủ đăng nhập.';
    }
  } else {
    const scfg = loadStaticConfig();
    const h = await sha256Hex(`${username}:${password}`);
    if (username !== (scfg.admin_username || DEFAULT_STATIC_USER) || h !== (scfg.pass_hash || DEFAULT_STATIC_PASS_HASH)) {
      errEl.textContent = 'Sai tên đăng nhập hoặc mật khẩu.';
      return;
    }
    (remember ? localStorage : sessionStorage).setItem(STORAGE_STATIC_AUTH, h);
    state.authenticated = true;
    showLock(false);
    toast(`Đã mở khóa trang cá nhân!`, 'ok');
    onUnlocked();
  }
});

$('btnLockApp').addEventListener('click', async () => {
  localStorage.removeItem(STORAGE_STATIC_AUTH);
  sessionStorage.removeItem(STORAGE_STATIC_AUTH);
  localStorage.removeItem(STORAGE_REMOTE_TOKEN);
  sessionStorage.removeItem(STORAGE_REMOTE_TOKEN);
  if (state.backendMode === 'server') {
    await fetch('./api/auth/logout', { method: 'POST' }).catch(() => {});
  }
  state.authenticated = false;
  showLock(true);
  toast('Đã khóa hệ thống.');
});

// ---------------------------------------------------------------------------
// Admin Customization & Password Change (Tab 5)

$('btnSaveSettings').addEventListener('click', async () => {
  const payload = {
    site_title: $('cfgTitle').value.trim(),
    site_subtitle: $('cfgSubtitle').value.trim(),
    cloud_backend_url: $('cfgCloudUrl').value.trim(),
    require_login: $('cfgRequireLogin').checked,
    default_paper: $('cfgPaper').value,
    default_dpi: Number($('cfgDpi').value) || 600,
    default_baudrate: Number($('cfgBaud').value) || 460800,
    default_darkness: Number($('cfgDarkness').value) || 0,
  };

  if (state.backendMode === 'server') {
    try {
      const res = await fetch('./api/admin/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || 'Lưu cấu hình thất bại.');
      applySettingsToUI(data.settings || payload);
      toast(data.message || 'Đã lưu tinh chỉnh!', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  } else {
    const scfg = { ...loadStaticConfig(), ...payload };
    saveStaticConfig(scfg);
    applySettingsToUI(scfg);
    toast('Đã lưu tinh chỉnh trên trình duyệt!', 'ok');
  }
});

$('btnChangeCreds').addEventListener('click', async () => {
  const curPass = $('cfgCurPass').value;
  const newUser = $('cfgNewUser').value.trim();
  const newPass = $('cfgNewPass').value;
  const newPass2 = $('cfgNewPass2').value;

  if (!curPass) return toast('Vui lòng nhập mật khẩu hiện tại.', 'err');
  if (!newUser && !newPass) return toast('Hãy nhập tên đăng nhập mới hoặc mật khẩu mới.', 'err');
  if (newPass && newPass !== newPass2) return toast('Mật khẩu xác nhận không khớp.', 'err');
  if (newPass && newPass.length < 4) return toast('Mật khẩu mới cần ít nhất 4 ký tự.', 'err');

  if (state.backendMode === 'server') {
    try {
      const res = await fetch('./api/admin/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({
          current_password: curPass,
          new_username: newUser || null,
          new_password: newPass || null,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || 'Đổi mật khẩu thất bại.');
      if (data.token) localStorage.setItem(STORAGE_REMOTE_TOKEN, data.token);
      applySettingsToUI(data.settings || {});
      $('cfgCurPass').value = '';
      $('cfgNewUser').value = '';
      $('cfgNewPass').value = '';
      $('cfgNewPass2').value = '';
      toast('🔐 Đã cập nhật tài khoản/mật khẩu thành công!', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  } else {
    const scfg = loadStaticConfig();
    const curHash = await sha256Hex(`${scfg.admin_username || DEFAULT_STATIC_USER}:${curPass}`);
    if (curHash !== (scfg.pass_hash || DEFAULT_STATIC_PASS_HASH)) {
      return toast('Mật khẩu hiện tại không đúng.', 'err');
    }
    const finalUser = newUser || scfg.admin_username || DEFAULT_STATIC_USER;
    const finalPass = newPass || curPass;
    const newHash = await sha256Hex(`${finalUser}:${finalPass}`);
    scfg.admin_username = finalUser;
    scfg.pass_hash = newHash;
    saveStaticConfig(scfg);
    localStorage.setItem(STORAGE_STATIC_AUTH, newHash);
    applySettingsToUI(scfg);
    $('cfgCurPass').value = '';
    $('cfgNewUser').value = '';
    $('cfgNewPass').value = '';
    $('cfgNewPass2').value = '';
    toast('🔐 Đã cập nhật mật khẩu cục bộ thành công!', 'ok');
  }
});

// ---------------------------------------------------------------------------
// Tabs & Deep-Link Auto-Pairing (?pair=ID&pin=PIN)

function switchTab(tabName) {
  document.querySelectorAll('.nav-tab').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-panel').forEach((p) => {
    p.classList.toggle('active', p.id === `tab-${tabName}`);
  });
}

document.querySelectorAll('.nav-tab').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});
document.querySelectorAll('[data-goto]').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.goto));
});

function checkUrlAutoPair() {
  const params = new URLSearchParams(location.search);
  const pairId = params.get('pair');
  const pairPin = params.get('pin');
  if (pairId && pairPin) {
    saveDevice(pairId, pairPin);
    history.replaceState(null, '', location.pathname);
    toast(`Đã tự động ghép nối thiết bị ${pairId.toUpperCase()}!`, 'ok');
    refreshDeviceAndJobs();
  }
}

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  state.deferredPwaPrompt = e;
  $('btnInstallPwa').classList.remove('hidden');
});
$('btnInstallPwa').addEventListener('click', async () => {
  if (!state.deferredPwaPrompt) return;
  state.deferredPwaPrompt.prompt();
  await state.deferredPwaPrompt.userChoice;
  state.deferredPwaPrompt = null;
  $('btnInstallPwa').classList.add('hidden');
});

// ---------------------------------------------------------------------------
// Device Pairing & Live Telemetry Polling

function syncDeviceInputs() {
  $('pairDeviceId').value = state.device.deviceId || '';
  $('pairDevicePin').value = state.device.pin || '';
  const hasPair = Boolean(state.device.deviceId && state.device.pin);
  $('unpairedBanner').classList.toggle('hidden', hasPair);
}

function renderDeviceUI() {
  const chip = $('topDeviceChip');
  const txt = $('topDeviceText');
  const d = state.deviceStatus;

  if (!state.device.deviceId || !state.device.pin) {
    chip.className = 'status-chip';
    txt.textContent = 'Chưa ghép nối ESP32';
    return;
  }
  if (!d) {
    chip.className = 'status-chip warn';
    txt.textContent = `${state.device.deviceId} • Đang kiểm tra...`;
    return;
  }
  if (d.online) {
    chip.className = 'status-chip online';
    const ch = d.instant_channel ? '⚡ Tức thời' : 'Online';
    const pState = d.printer_connected ? `${d.printer_name} sẵn sàng` : 'Chưa cắm máy in USB';
    txt.textContent = `${d.device_id} • ${ch} (${pState})`;
  } else {
    chip.className = 'status-chip warn';
    const ago = d.last_seen_ago_s != null ? `(${Math.round(d.last_seen_ago_s)}s trước)` : '(Chưa kết nối)';
    txt.textContent = `${d.device_id} • Offline ${ago}`;
  }

  $('dvOnline').textContent = d.online ? (d.instant_channel ? '⚡ TỨC THỜI (LONG-POLL)' : 'ONLINE ✅') : 'OFFLINE';
  $('dvPrinter').textContent = d.printer_connected ? `${d.printer_name} ✅` : 'Chưa cắm USB';
  $('dvIp').textContent = d.ip || '-';
  $('dvRssi').textContent = d.rssi ? `${d.rssi} dBm` : '-';
  $('dvPsram').textContent = d.free_psram ? fmtBytes(d.free_psram) : '-';
  $('dvFw').textContent = d.firmware || '-';
  $('dvMessage').textContent = d.printer_message || '';
}

function renderJobsUI() {
  const wrap = $('jobsList');
  if (!state.jobs || !state.jobs.length) {
    wrap.innerHTML = '<div style="color:var(--muted);font-size:13px">Chưa có lệnh in nào.</div>';
    return;
  }
  const statusMap = {
    pending: ['Chờ ESP32 nhận', 'badge-amber'],
    downloading: ['Đang tải về ESP32', 'badge-blue'],
    printing: ['Đang in ra giấy...', 'badge-blue'],
    completed: ['Hoàn tất ✅', 'badge-cloud'],
    failed: ['Lỗi ❌', 'badge-gray'],
    canceled: ['Đã hủy', 'badge-gray'],
  };
  wrap.innerHTML = '';
  for (const job of state.jobs) {
    const [label, cls] = statusMap[job.status] || [job.status, 'badge-gray'];
    const latencyTag = job.dispatch_ms != null ? ` • ⚡ Nhận sau ${job.dispatch_ms} ms` : '';
    const totalTag = job.total_ms != null ? ` • Tổng ${(job.total_ms / 1000).toFixed(1)}s` : '';
    const div = document.createElement('div');
    div.className = 'job-item';
    div.innerHTML = `
      <div>
        <div class="job-name">${escapeHtml(job.name)}</div>
        <div class="job-meta">${fmtTime(job.created_at)} • ${job.paper} • ${job.dpi} DPI • ${job.pages} trang × ${job.copies} bản ${job.size ? `• ${fmtBytes(job.size)}` : ''}${latencyTag}${totalTag}</div>
        ${job.message ? `<div class="job-meta" style="color:#cbd5e1">${escapeHtml(job.message)}</div>` : ''}
      </div>
      <div class="row">
        <span class="badge ${cls}">${label}</span>
        ${job.status === 'pending' ? `<button class="btn btn-danger btn-sm" data-cancel="${escapeHtml(job.id)}" type="button">Hủy</button>` : ''}
      </div>
    `;
    wrap.appendChild(div);
  }
  wrap.querySelectorAll('[data-cancel]').forEach((btn) => {
    btn.addEventListener('click', () => cancelJob(btn.dataset.cancel));
  });
}

function stopRealtimeStream() {
  if (state.sse) {
    state.sse.close();
    state.sse = null;
  }
}

function startRealtimeStream() {
  stopRealtimeStream();
  if (!state.authenticated || !state.device.deviceId || !state.device.pin) return;
  const base = portalApiBase();
  if (state.backendMode === 'static' && !base) return;
  const tok = localStorage.getItem(STORAGE_REMOTE_TOKEN) || sessionStorage.getItem(STORAGE_REMOTE_TOKEN) || '';
  const qs = new URLSearchParams({
    device_id: state.device.deviceId,
    pin: state.device.pin,
    ...(tok ? { token: tok } : {}),
  });
  try {
    const es = new EventSource(`${base}/api/portal/stream?${qs.toString()}`);
    es.addEventListener('snapshot', (ev) => {
      try {
        const snap = JSON.parse(ev.data);
        state.deviceStatus = snap.device;
        state.jobs = snap.jobs || [];
        renderDeviceUI();
        renderJobsUI();
      } catch (_) {}
    });
    state.sse = es;
  } catch (_) {}
}

async function refreshDeviceAndJobs() {
  if (!state.authenticated || !state.device.deviceId || !state.device.pin) {
    stopRealtimeStream();
    state.deviceStatus = null;
    state.jobs = [];
    renderDeviceUI();
    renderJobsUI();
    return;
  }
  const base = portalApiBase();
  if (state.backendMode === 'static' && !base) return;
  try {
    const res = await fetch(`${base}/api/portal/device`, { headers: authHeaders() });
    if (res.status === 401) {
      stopRealtimeStream();
      state.authenticated = false;
      showLock(true);
      return;
    }
    if (res.status === 403) {
      $('topDeviceChip').className = 'status-chip warn';
      $('topDeviceText').textContent = `${state.device.deviceId} • Sai mã PIN`;
      return;
    }
    const data = await res.json();
    if (data.ok) {
      state.deviceStatus = data.device;
      state.jobs = data.jobs || [];
      renderDeviceUI();
      renderJobsUI();
    }
  } catch (_) {}
}

async function pairDevice(deviceId, pin) {
  const base = portalApiBase();
  if (state.backendMode === 'static' && !base) {
    saveDevice(deviceId, pin);
    toast('Đã lưu Device ID & PIN! Hãy cấu hình Cloud Server URL trong tab Tinh chỉnh để in từ xa.', 'ok');
    return;
  }
  const res = await fetch(`${base}/api/portal/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ device_id: deviceId, pin }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.detail || 'Ghép nối thất bại');
  saveDevice(deviceId, pin);
  state.deviceStatus = data.device;
  renderDeviceUI();
  toast(data.message || 'Ghép nối thành công!', 'ok');
  startRealtimeStream();
  await refreshDeviceAndJobs();
}

$('btnPairSave').addEventListener('click', async () => {
  const id = $('pairDeviceId').value.trim();
  const pin = $('pairDevicePin').value.trim();
  if (!id || !pin) return toast('Vui lòng nhập đầy đủ Device ID và Pair PIN.', 'err');
  try {
    await pairDevice(id, pin);
  } catch (err) {
    toast(err.message, 'err');
  }
});

$('btnPairUnlink').addEventListener('click', () => {
  saveDevice('', '');
  state.deviceStatus = null;
  state.jobs = [];
  renderDeviceUI();
  renderJobsUI();
  toast('Đã xóa thông tin ghép nối khỏi trình duyệt.');
});

$('btnRefreshDev').addEventListener('click', refreshDeviceAndJobs);
$('btnRefreshJobs').addEventListener('click', refreshDeviceAndJobs);

async function cancelJob(jobId) {
  const base = portalApiBase();
  try {
    const res = await fetch(`${base}/api/portal/jobs/${encodeURIComponent(jobId)}/cancel`, {
      method: 'POST',
      headers: authHeaders(),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.detail || 'Không hủy được lệnh.');
    toast('Đã hủy lệnh in.', 'ok');
    refreshDeviceAndJobs();
  } catch (err) {
    toast(err.message, 'err');
  }
}

$('btnClearJobs').addEventListener('click', async () => {
  if (!state.device.deviceId) return;
  const base = portalApiBase();
  try {
    const res = await fetch(`${base}/api/portal/jobs`, { method: 'DELETE', headers: authHeaders() });
    if (res.ok) {
      toast('Đã dọn lịch sử lệnh in cũ.');
      refreshDeviceAndJobs();
    }
  } catch (_) {}
});

$('btnRemoteTestPage').addEventListener('click', async () => {
  if (!state.device.deviceId || !state.device.pin) {
    switchTab('devices');
    return toast('Hãy ghép nối mạch ESP32-S3 trước khi in trang thử nghiệm.', 'err');
  }
  const base = portalApiBase();
  try {
    const res = await fetch(`${base}/api/portal/jobs/testpage`, { method: 'POST', headers: authHeaders() });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Không gửi được lệnh.');
    toast('🧪 Đã gửi lệnh In Trang Test từ xa tới Canon LBP 2900!', 'ok');
    refreshDeviceAndJobs();
  } catch (err) {
    toast(err.message, 'err');
  }
});

// ---------------------------------------------------------------------------
// Document Selection, Preview & Cloud Printing (Tab 1)

function getPrintOptions() {
  return {
    paper: $('optPaper').value,
    dpi: Number($('optDpi').value) || 600,
    fit: $('optFit').value,
    orientation: $('optOrient').value,
    pageMode: $('optPageMode').value,
    pageCustom: $('optPageCustom').value,
    copies: Math.max(1, Math.min(20, Number($('optCopies').value) || 1)),
    nup: Number($('optNup').value) || 1,
    darkness: Number($('optDarkness').value) || 0,
    contrast: Number($('optContrast').value) || 0,
    marginMode: 'normal',
  };
}

$('optPageMode').addEventListener('change', () => {
  $('optPageCustom').disabled = $('optPageMode').value !== 'custom';
});

function preRenderKey(src, opts, pages) {
  return JSON.stringify([
    src?.name || '',
    src?.pages?.length || 0,
    opts.paper,
    opts.dpi,
    opts.fit,
    opts.orientation,
    opts.copies,
    opts.nup,
    opts.darkness,
    opts.contrast,
    pages,
  ]);
}

function invalidatePreRender() {
  clearTimeout(state.preRender.timer);
  state.preRender.seq++;
  state.preRender.key = '';
  state.preRender.blob = null;
  const badge = $('preRenderBadge');
  if (badge) badge.classList.add('hidden');
}

function scheduleSpeculativePreRender() {
  invalidatePreRender();
  const src = state.source;
  if (!src || !src.pages || src.pages.length === 0 || src.pages.length > 6) return;
  const seq = state.preRender.seq;
  state.preRender.timer = setTimeout(async () => {
    if (seq !== state.preRender.seq || state.source !== src) return;
    const opts = getPrintOptions();
    const pages = parsePageSelection(opts.pageCustom, src.pages.length, opts.pageMode);
    if (!pages.length || pages.length > 6) return;
    const key = preRenderKey(src, opts, pages);
    const t0 = performance.now();
    try {
      const rendered = await renderSourceToUrf(src, { ...opts, pages });
      if (seq !== state.preRender.seq || state.source !== src) return;
      const ms = Math.round(performance.now() - t0);
      state.preRender = { ...state.preRender, key, blob: rendered.blob, sheets: rendered.sheets, totalSheets: rendered.totalSheets, ms };
      const badge = $('preRenderBadge');
      if (badge) {
        badge.textContent = `⚡ Bản in đã dựng sẵn trong RAM (${fmtBytes(rendered.blob.size)} • ${ms} ms) — Bấm IN sẽ gửi đi ngay 0 ms chờ!`;
        badge.classList.remove('hidden');
      }
    } catch (_) {}
  }, 280);
}

['optPaper', 'optDpi', 'optFit', 'optOrient', 'optPageMode', 'optPageCustom', 'optCopies', 'optNup', 'optDarkness', 'optContrast'].forEach((id) => {
  $(id).addEventListener('input', () => {
    $('darknessVal').textContent = $('optDarkness').value;
    $('contrastVal').textContent = $('optContrast').value;
    if (state.source) {
      updatePreview();
      scheduleSpeculativePreRender();
    }
  });
});

$('modeFileBtn').addEventListener('click', () => {
  state.inputMode = 'file';
  $('modeFileBtn').classList.add('active');
  $('modeTextBtn').classList.remove('active');
  $('fileInputPane').classList.remove('hidden');
  $('textInputPane').classList.add('hidden');
});

$('modeTextBtn').addEventListener('click', () => {
  state.inputMode = 'text';
  $('modeTextBtn').classList.add('active');
  $('modeFileBtn').classList.remove('active');
  $('textInputPane').classList.remove('hidden');
  $('fileInputPane').classList.add('hidden');
});

const dropzone = $('dropzone');
const fileInput = $('fileInput');
dropzone.addEventListener('click', () => fileInput.click());
dropzone.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropzone.classList.add('dragover');
});
dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
dropzone.addEventListener('drop', (e) => {
  e.preventDefault();
  dropzone.classList.remove('dragover');
  if (e.dataTransfer.files && e.dataTransfer.files[0]) handleSelectedFile(e.dataTransfer.files[0]);
});
fileInput.addEventListener('change', () => {
  if (fileInput.files && fileInput.files[0]) handleSelectedFile(fileInput.files[0]);
});

async function handleSelectedFile(file) {
  try {
    if (state.source && state.source.destroy) state.source.destroy();
    toast(`Đang mở "${file.name}"...`);
    state.source = await loadFileSource(file);
    state.previewPage = 0;
    $('loadedFileName').textContent = file.name;
    $('loadedFileMeta').textContent = `${state.source.pages.length} trang • ${fmtBytes(file.size)}`;
    $('loadedFileBar').classList.remove('hidden');
    await updatePreview();
    scheduleSpeculativePreRender();
  } catch (err) {
    toast(err.message || 'Không đọc được file.', 'err');
  }
}

$('btnClearFile').addEventListener('click', () => {
  invalidatePreRender();
  if (state.source && state.source.destroy) state.source.destroy();
  state.source = null;
  fileInput.value = '';
  $('loadedFileBar').classList.add('hidden');
  $('previewCanvas').classList.add('hidden');
  $('previewEmpty').classList.remove('hidden');
  $('previewPageInfo').textContent = '0 / 0';
  $('btnPrevPage').disabled = true;
  $('btnNextPage').disabled = true;
});

$('btnPreviewText').addEventListener('click', async () => {
  const title = $('quickTitle').value;
  const body = $('quickBody').value;
  if (!body.trim() && !title.trim()) return toast('Hãy nhập nội dung cần in trước.', 'err');
  if (state.source && state.source.destroy) state.source.destroy();
  state.source = createTextSource(title, body, $('optPaper').value);
  state.previewPage = 0;
  await updatePreview();
  scheduleSpeculativePreRender();
});

async function updatePreview() {
  if (!state.source || !state.source.pages.length) return;
  const total = state.source.pages.length;
  state.previewPage = Math.max(0, Math.min(total - 1, state.previewPage));
  $('previewPageInfo').textContent = `${state.previewPage + 1} / ${total}`;
  $('btnPrevPage').disabled = state.previewPage <= 0;
  $('btnNextPage').disabled = state.previewPage >= total - 1;
  $('previewEmpty').classList.add('hidden');
  const canvas = $('previewCanvas');
  canvas.classList.remove('hidden');
  await renderPreviewCanvas(state.source, state.previewPage, canvas, getPrintOptions());
}

$('btnPrevPage').addEventListener('click', () => {
  state.previewPage--;
  updatePreview();
});
$('btnNextPage').addEventListener('click', () => {
  state.previewPage++;
  updatePreview();
});

$('btnSendPrint').addEventListener('click', async () => {
  if (!state.device.deviceId || !state.device.pin) {
    switchTab('devices');
    return toast('Bạn chưa ghép nối thiết bị ESP32-S3! Hãy nhập Device ID và Pair PIN.', 'err');
  }

  let src = state.source;
  if (state.inputMode === 'text') {
    const title = $('quickTitle').value;
    const body = $('quickBody').value;
    if (!body.trim() && !title.trim()) return toast('Vui lòng nhập nội dung văn bản cần in.', 'err');
    src = createTextSource(title, body, $('optPaper').value);
    state.source = src;
    await updatePreview();
  }
  if (!src) return toast('Vui lòng chọn file PDF / Ảnh trước khi bấm in.', 'err');

  const opts = getPrintOptions();
  const pages = parsePageSelection(opts.pageCustom, src.pages.length, opts.pageMode);
  if (!pages.length) return toast('Không có trang nào khớp lựa chọn.', 'err');

  const btn = $('btnSendPrint');
  btn.disabled = true;
  $('printProgressBox').classList.remove('hidden');
  $('printProgressBar').style.width = '0%';
  $('printProgressLabel').textContent = '⚡ Đang chuẩn bị lệnh in tức thời...';
  $('printProgressPct').textContent = '0%';

  try {
    const tStart = performance.now();
    const cacheKey = preRenderKey(src, opts, pages);
    let rendered;
    if (state.preRender.blob && state.preRender.key === cacheKey) {
      rendered = { blob: state.preRender.blob, sheets: state.preRender.sheets, totalSheets: state.preRender.totalSheets };
      $('printProgressLabel').textContent = `⚡ Dùng bản dựng sẵn (0 ms render) — Đang đẩy lên Cloud (${fmtBytes(rendered.blob.size)})...`;
      $('printProgressBar').style.width = '85%';
      $('printProgressPct').textContent = '85%';
    } else {
      rendered = await renderSourceToUrf(
        src,
        { ...opts, pages },
        (frac, curSheet, totalSheets) => {
          const pct = Math.round(frac * 80);
          $('printProgressBar').style.width = `${pct}%`;
          $('printProgressPct').textContent = `${pct}%`;
          $('printProgressLabel').textContent = `Đang render trang ${curSheet}/${totalSheets} (${opts.dpi} DPI)...`;
        },
      );
      $('printProgressLabel').textContent = `⚡ Đang đẩy lên Cloud (${fmtBytes(rendered.blob.size)})...`;
      $('printProgressBar').style.width = '90%';
      $('printProgressPct').textContent = '90%';
    }

    const fd = new FormData();
    fd.append('file', rendered.blob, 'job.urf');
    fd.append('name', src.name || 'Tài liệu in từ xa');
    fd.append('pages', String(rendered.sheets));
    fd.append('copies', String(opts.copies));
    fd.append('paper', opts.paper);
    fd.append('dpi', String(opts.dpi));
    fd.append('doc_format', 'image/urf');

    const base = portalApiBase();
    const res = await fetch(`${base}/api/portal/jobs/upload`, {
      method: 'POST',
      headers: authHeaders(),
      body: fd,
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || `Lỗi upload HTTP ${res.status}`);

    const elapsedMs = Math.round(performance.now() - tStart);
    $('printProgressBar').style.width = '100%';
    $('printProgressPct').textContent = '100%';
    $('printProgressLabel').textContent = `⚡ Đã đẩy tức thời trong ${elapsedMs} ms — Canon LBP 2900 đang nhận lệnh!`;
    toast(`⚡ Đã đẩy lệnh in tức thời trong ${elapsedMs} ms!`, 'ok');
    refreshDeviceAndJobs();
  } catch (err) {
    toast(err.message || 'Lỗi gửi lệnh in.', 'err');
  } finally {
    btn.disabled = false;
  }
});

// ---------------------------------------------------------------------------
// ESP32-S3 Web Serial Flasher (Tab 2)

if (!EspWebFlasher.isSupported()) {
  $('webSerialWarn').classList.remove('hidden');
}

function appendTerm(termEl, line, cls = '') {
  const span = document.createElement('div');
  if (cls) span.className = `log-${cls}`;
  span.textContent = line;
  termEl.appendChild(span);
  termEl.scrollTop = termEl.scrollHeight;
}

const flasher = new EspWebFlasher({
  onLog: (line, cls) => appendTerm($('flashTerminal'), line, cls),
  onProgress: ({ overallPct, partName, partPct, written, total }) => {
    $('flashProgressWrap').classList.remove('hidden');
    $('flashProgressBar').style.width = `${overallPct}%`;
    $('flashProgressPct').textContent = `${overallPct}%`;
    $('flashProgressLabel').textContent = `Đang nạp ${partName} (${partPct}%) — ${fmtBytes(written)} / ${fmtBytes(total)}`;
  },
  onStateChange: ({ connected, flashing, chipName, macAddr, flashSizeKb }) => {
    $('flashChipBadge').textContent = connected ? chipName || 'Đã kết nối' : 'Chưa kết nối';
    $('flashChipBadge').className = connected ? 'badge badge-cloud' : 'badge badge-gray';
    $('btnConnectEsp').classList.toggle('hidden', connected);
    $('btnDisconnectEsp').classList.toggle('hidden', !connected);
    $('btnStartFlash').disabled = !connected || flashing;
    $('btnDisconnectEsp').disabled = flashing;

    $('chipInfoGrid').classList.toggle('hidden', !connected);
    if (connected) {
      $('ciChip').textContent = chipName || '-';
      $('ciFlash').textContent = flashSizeKb ? `${Math.round(flashSizeKb / 1024)} MB` : '-';
      $('ciMac').textContent = macAddr || '-';

      const isS3 = /ESP32-S3/i.test(chipName || '');
      const is16MB = !flashSizeKb || flashSizeKb >= 16384;
      const warn = $('chipMismatchBanner');
      if (!isS3 || !is16MB) {
        warn.innerHTML = `<strong>⚠️ Cảnh báo không tương thích phần cứng Canon LBP 2900:</strong>
          Mạch bạn đang cắm là <b>${escapeHtml(chipName || 'ESP32')}</b> (${flashSizeKb ? Math.round(flashSizeKb / 1024) + ' MB Flash' : 'chưa rõ Flash'}).
          Các gói Firmware Canon LBP 2900 yêu cầu mạch <b>ESP32-S3-N16R8 (16 MB Flash + 8 MB PSRAM + cổng USB OTG)</b> vì ESP32 thường không có phần cứng USB Host để giao tiếp máy in USB.
          Bạn vẫn có thể nạp file <code>.bin</code> riêng cho mạch này bằng tùy chọn <b>"Dùng file .bin tự chọn"</b> bên dưới.`;
        warn.classList.remove('hidden');
      } else {
        warn.classList.add('hidden');
      }
    } else {
      $('chipMismatchBanner').classList.add('hidden');
    }
  },
});

async function loadFirmwareCatalog() {
  const box = $('firmwareCatalog');
  box.innerHTML = '<div style="color:var(--muted);font-size:13px">Đang tải danh sách firmware...</div>';
  try {
    let profiles = [];
    if (state.backendMode === 'server') {
      const res = await fetch('./api/firmwares/catalog', { cache: 'no-store' });
      const data = await res.json();
      profiles = data.profiles || [];
    } else {
      const res = await fetch('./firmwares/catalog.json', { cache: 'no-store' });
      const data = await res.json();
      profiles = (data.profiles || []).map((p) => ({
        ...p,
        parts: (p.parts || []).map((pt) => ({
          ...pt,
          offset_hex: pt.offset_hex || '0x' + Number(pt.offset).toString(16),
          url: `./firmwares/${p.id}/${pt.file}`,
        })),
      }));
    }
    state.catalog = profiles;
    if (!state.catalog.length) {
      box.innerHTML = '<div class="alert alert-warn">Chưa có gói firmware sẵn. Bạn có thể chọn nạp file .bin riêng bên dưới.</div>';
      return;
    }
    if (!state.selectedProfileId || !state.catalog.some((p) => p.id === state.selectedProfileId)) {
      state.selectedProfileId = state.catalog[0].id;
    }
    renderCatalog();
  } catch (err) {
    box.innerHTML = `<div class="alert alert-warn">Không tải được danh sách firmware: ${escapeHtml(err.message)}</div>`;
  }
}

function renderCatalog() {
  const box = $('firmwareCatalog');
  box.innerHTML = '';
  for (const p of state.catalog) {
    const card = document.createElement('div');
    card.className = `fw-card ${p.id === state.selectedProfileId ? 'selected' : ''}`;
    const partsHtml = (p.parts || [])
      .map((pt) => `<span class="part-pill">${escapeHtml(pt.file)} @ ${escapeHtml(pt.offset_hex)}${pt.size ? ` (${fmtBytes(pt.size)})` : ''}</span>`)
      .join('');
    card.innerHTML = `
      <div class="row-between">
        <strong>${escapeHtml(p.name)}</strong>
        <span class="badge ${p.recommended ? 'badge-cloud' : 'badge-blue'}">${escapeHtml(p.badge || p.version)}</span>
      </div>
      <div class="job-meta" style="margin-top:6px;line-height:1.5">${escapeHtml(p.description)}</div>
      <div class="part-list">${partsHtml}</div>
    `;
    card.addEventListener('click', () => {
      state.selectedProfileId = p.id;
      $('useCustomBinToggle').checked = false;
      $('customBinPane').classList.add('hidden');
      renderCatalog();
    });
    box.appendChild(card);
  }
}

$('btnReloadCatalog').addEventListener('click', loadFirmwareCatalog);
$('useCustomBinToggle').addEventListener('change', (e) => {
  $('customBinPane').classList.toggle('hidden', !e.target.checked);
});
$('btnClearFlashLog').addEventListener('click', () => {
  $('flashTerminal').textContent = '';
});

$('btnConnectEsp').addEventListener('click', async () => {
  if (serialMon.connected) await serialMon.disconnect();
  try {
    await flasher.connect(Number($('flashBaud').value));
  } catch (err) {
    toast(err.message || 'Không kết nối được ESP32.', 'err');
    appendTerm($('flashTerminal'), `[Lỗi] ${err.message || err}`, 'err');
  }
});

$('btnDisconnectEsp').addEventListener('click', () => flasher.disconnect());

$('btnStartFlash').addEventListener('click', async () => {
  try {
    let parts = [];
    if ($('useCustomBinToggle').checked) {
      const inputs = [
        { el: $('customBin0'), offset: 0x0 },
        { el: $('customBin8000'), offset: 0x8000 },
        { el: $('customBinF000'), offset: 0xf000 },
        { el: $('customBin20000'), offset: 0x20000 },
      ];
      for (const item of inputs) {
        const f = item.el.files && item.el.files[0];
        if (f) {
          parts.push({ name: f.name, offset: item.offset, bytes: new Uint8Array(await f.arrayBuffer()) });
        }
      }
      if (!parts.length) return toast('Hãy chọn ít nhất 1 file .bin ở mục Tự chọn.', 'err');
    } else {
      if (!/ESP32-S3/i.test(flasher.chipName || '')) {
        return toast(`Chip đang cắm (${flasher.chipName}) không phải ESP32-S3-N16R8. Không thể nạp gói Firmware ESP32-S3 vào chip này!`, 'err');
      }
      const profile = state.catalog.find((p) => p.id === state.selectedProfileId);
      if (!profile) return toast('Chưa chọn gói firmware.', 'err');
      parts = profile.parts.map((pt) => ({ name: pt.file, offset: pt.offset, url: pt.url }));
    }

    await flasher.flashParts(parts, {
      eraseAll: $('flashEraseAll').checked,
      flashMode: $('flashMode').value,
      flashFreq: 'keep',
    });
    toast('🎉 Nạp Firmware ESP32-S3 thành công!', 'ok');
  } catch (err) {
    toast(err.message || 'Lỗi nạp Firmware.', 'err');
    appendTerm($('flashTerminal'), `[Lỗi nạp] ${err.message || err}`, 'err');
  }
});

// ---------------------------------------------------------------------------
// Serial Monitor & Improv Wi-Fi (Tab 3)

const serialMon = new SerialMonitorController({
  onLog: (line, cls) => appendTerm($('serialTerminal'), line, cls),
  onStateChange: ({ connected, rxBytes, txBytes }) => {
    $('serialStats').textContent = `${connected ? 'ONLINE' : 'OFFLINE'} • RX ${fmtBytes(rxBytes)} | TX ${fmtBytes(txBytes)}`;
    $('serialStats').className = connected ? 'badge badge-cloud' : 'badge badge-gray';
    $('btnSerialConnect').classList.toggle('hidden', connected);
    $('btnSerialDisconnect').classList.toggle('hidden', !connected);
    $('btnSerialReset').disabled = !connected;
    $('btnSerialBoot').disabled = !connected;
    $('btnSerialSend').disabled = !connected;
    $('btnSendImprov').disabled = !connected;
  },
  onCloudDetected: (info) => {
    state.detectedCloud = info;
    $('autoPairText').textContent = `Device ID: ${info.deviceId}  •  Pair PIN: ${info.pin}`;
    $('autoPairBanner').classList.remove('hidden');
  },
});

$('btnSerialConnect').addEventListener('click', async () => {
  if (flasher.connected) await flasher.disconnect();
  try {
    await serialMon.connect(Number($('serialBaud').value), false);
  } catch (err) {
    toast(err.message || 'Không mở được cổng Serial.', 'err');
  }
});
$('btnSerialDisconnect').addEventListener('click', () => serialMon.disconnect());
$('btnSerialReset').addEventListener('click', () => serialMon.resetBoard());
$('btnSerialBoot').addEventListener('click', () => serialMon.enterBootloader());
$('btnSerialClear').addEventListener('click', () => {
  serialMon.clear();
  $('serialTerminal').textContent = '';
});
$('btnSerialDownload').addEventListener('click', () => {
  const blob = new Blob([serialMon.exportLogText()], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `esp32-serial-${Date.now()}.log`;
  a.click();
});
$('btnSerialSend').addEventListener('click', async () => {
  const txt = $('serialInput').value;
  if (!txt) return;
  try {
    await serialMon.sendText(txt, 'crlf');
    $('serialInput').value = '';
  } catch (err) {
    toast(err.message, 'err');
  }
});
$('serialInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $('btnSerialSend').click();
});

$('btnSendImprov').addEventListener('click', async () => {
  const ssid = $('improvSsid').value.trim();
  const pass = $('improvPass').value;
  if (!ssid) return toast('Vui lòng nhập tên Wi-Fi (SSID).', 'err');
  try {
    await serialMon.sendImprovWifi(ssid, pass);
    toast(`Đã gửi Wi-Fi "${ssid}" qua USB tới ESP32-S3!`, 'ok');
  } catch (err) {
    toast(err.message, 'err');
  }
});

$('btnAutoPairNow').addEventListener('click', async () => {
  if (!state.detectedCloud) return;
  try {
    await pairDevice(state.detectedCloud.deviceId, state.detectedCloud.pin);
    switchTab('print');
  } catch (err) {
    toast(err.message, 'err');
  }
});

// ---------------------------------------------------------------------------
// Init

function onUnlocked() {
  syncDeviceInputs();
  checkUrlAutoPair();
  loadFirmwareCatalog();
  startRealtimeStream();
  refreshDeviceAndJobs();
}

initAuthAndSettings();
// Fallback sync every 25s (real-time updates arrive instantly via SSE /api/portal/stream)
setInterval(refreshDeviceAndJobs, 25000);
