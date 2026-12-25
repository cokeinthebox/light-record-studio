import {app, BrowserWindow, Menu, Notification, clipboard, dialog, ipcMain, nativeImage, net, protocol, safeStorage, shell} from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {Studio, SIZES, QUALITIES, COMPLEXITIES, FORMATS, BACKGROUNDS, PRICES, organizationCosts, atomic} from './engine.mjs';
import {importMarkdown, startImport, listImports, cancelImport, continueImport} from './imports.mjs';
import {PROVIDERS, FAL_SUGGESTED, falSearch, falModelInfo, falPricing} from './providers.mjs';

const PROVIDER_LINKS = {
  google: {keys: 'https://aistudio.google.com/apikey', usage: 'https://aistudio.google.com/usage'},
  fal: {keys: 'https://fal.ai/dashboard/keys', usage: 'https://fal.ai/dashboard/usage-billing/credits'},
};

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BILLING_URL = 'https://platform.openai.com/settings/organization/billing/overview';
const USAGE_URL = 'https://platform.openai.com/usage';
app.setName('빛의 기록 Studio');
app.setPath('userData', process.env.STUDIO_USER_DATA || path.join(app.getPath('appData'), 'Light Record Studio'));
protocol.registerSchemesAsPrivileged([{scheme: 'studio', privileges: {standard: true, secure: true, supportFetchAPI: true, stream: true}}]);

if (!app.requestSingleInstanceLock()) app.quit();

let win, studio, settings, orgCost = null, orgCostTimer, lastCompleted = new Set(), quitting = false;
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };

// ---------- settings & secrets ----------
function loadSettings() {
  let value = readJson(settingsFile());
  if (!value) {
    // First run: pick up the connection the previous Image Studio already used.
    const previous = readJson(path.join(app.getPath('appData'), 'OpenAI Image Studio', 'config.local.json')) || {};
    value = {keyFile: previous.keyFile || null, storageRoot: previous.galleryRoot && fs.existsSync(previous.galleryRoot) ? previous.galleryRoot : null};
  }
  value.storageRoot ||= path.join(app.getPath('pictures'), '빛의 기록 Studio');
  return value;
}
function saveSettings() { atomic(settingsFile(), settings); }
const seal = text => safeStorage.isEncryptionAvailable() ? {enc: safeStorage.encryptString(text).toString('base64')} : {plain: text};
const unseal = box => box?.enc ? safeStorage.decryptString(Buffer.from(box.enc, 'base64')) : box?.plain || null;

function readKey() {
  if (process.env.OPENAI_API_KEY?.trim()) return process.env.OPENAI_API_KEY.trim();
  const stored = unseal(settings.apiKey);
  if (stored) return stored;
  if (settings.keyFile) {
    let content;
    try { content = fs.readFileSync(settings.keyFile, 'utf8'); } catch { throw Error('API 키 파일을 읽을 수 없습니다. 설정에서 키를 다시 연결하세요.'); }
    const key = content.match(/sk-[A-Za-z0-9_-]{20,}/)?.[0];
    if (key) return key;
  }
  throw Error('API 키가 연결되지 않았습니다. 설정에서 키를 입력하세요.');
}
function keySource() {
  if (process.env.OPENAI_API_KEY?.trim()) return 'env';
  if (settings.apiKey) return 'stored';
  if (settings.keyFile) { try { readKey(); return 'file'; } catch { return 'broken-file'; } }
  return null;
}
// Keys for the other providers: environment variable first, then the key sealed in settings.
const PROVIDER_ENV = {google: 'GEMINI_API_KEY', fal: 'FAL_KEY'};
function keyFor(provider) {
  if (provider === 'openai') { try { return readKey(); } catch { return null; } }
  const env = process.env[PROVIDER_ENV[provider]]?.trim();
  if (env) return env;
  try { return unseal(settings.providerKeys?.[provider]) || null; } catch { return null; }
}
function providerState() {
  return Object.fromEntries(['google', 'fal'].map(p => [p, {
    configured: !!keyFor(p), fromEnv: !!process.env[PROVIDER_ENV[p]]?.trim(),
    ...(p === 'fal' ? {models: (settings.falModels || []).map(m => ({id: m.id, endpoint: m.endpoint, label: m.label, price: m.price}))} : {}),
  }]));
}

// ---------- state broadcast ----------
let pushTimer;
function push() {
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => {
    if (!win || win.isDestroyed()) return;
    const state = snapshot();
    win.webContents.send('studio:state', state);
    progressAndNotify(state);
  }, 120);
}
function slimJob(j) {
  const {fingerprint, endpoint, revisedPrompt, ...rest} = j;
  return rest;
}
function balance() {
  const b = settings.balance;
  const spend = studio.spending(b?.at, 'openai');
  const others = Object.fromEntries(['google', 'fal'].map(p => { const s = studio.spending(null, p); return [p, {monthUsd: s.monthUsd, totalUsd: s.totalUsd, totalCount: s.totalCount}]; }));
  return {
    others,
    baseline: b || null,
    remaining: b ? b.amount - spend.sinceUsd : null,
    org: orgCost && b ? {...orgCost, remaining: b.amount - orgCost.usd} : orgCost,
    hasAdminKey: !!settings.adminKey,
    lowThreshold: settings.lowBalance ?? 2,
    ...spend,
  };
}
function snapshot() {
  const jobs = studio.jobs().filter(j => !j.hidden).map(slimJob);
  return {
    configured: !!keySource(), keySource: keySource(), keyFile: settings.keyFile || null,
    storageRoot: studio.root, hasGallery: studio.hasGallery(),
    models: studio.models, modelInfo: studio.modelCatalog(), providers: providerState(), options: {sizes: SIZES, qualities: QUALITIES, complexities: COMPLEXITIES, formats: FORMATS, backgrounds: BACKGROUNDS}, prices: PRICES,
    queue: {blocked: studio.blocked, reason: studio.blockReason, kind: studio.blockKind, provider: studio.blockProvider, busy: studio.busy, queued: jobs.filter(j => j.status === 'queued').length, paused: jobs.filter(j => j.status === 'paused').length, running: jobs.filter(j => j.status === 'running').length, waiting: studio.waiting(), syncing: studio.syncing},
    jobs, imports: listImports(studio), balance: balance(), version: app.getVersion(), promptCount: studio.prompts.length,
  };
}
function progressAndNotify(state) {
  const active = state.jobs.filter(j => ['queued', 'running'].includes(j.status)).length;
  const runningBatch = state.imports.find(b => ['running', 'queued', 'waiting'].includes(b.phase));
  if (runningBatch) { const c = runningBatch.counts; win.setProgressBar((c.completed + c.failed + c.skipped + c.cancelled + c.unknown) / Math.max(1, c.total)); }
  else win.setProgressBar(active ? 2 : -1); // 2 = indeterminate
  const completed = state.jobs.filter(j => j.status === 'completed');
  const fresh = completed.filter(j => !lastCompleted.has(j.id));
  if (lastCompleted.size && fresh.length && !win.isFocused() && Notification.isSupported() && !active) {
    new Notification({title: fresh.length > 1 ? fresh.length + '장 생성 완료' : '이미지 생성 완료', body: fresh[0].title, silent: false}).show();
  }
  lastCompleted = new Set(completed.map(j => j.id));
}

async function refreshOrgCost() {
  clearTimeout(orgCostTimer);
  if (!settings.adminKey || !settings.balance) { orgCost = null; return null; }
  try {
    const usd = await organizationCosts({adminKey: unseal(settings.adminKey), since: settings.balance.at});
    orgCost = {usd, fetchedAt: new Date().toISOString()};
  } catch (error) { orgCost = {error: error.message, fetchedAt: new Date().toISOString()}; }
  orgCostTimer = setTimeout(refreshOrgCost, 10 * 60 * 1000);
  push();
  return orgCost;
}

// ---------- engine ----------
function startStudio() {
  fs.mkdirSync(settings.storageRoot, {recursive: true});
  studio = new Studio({root: settings.storageRoot, appRoot, keyReader: readKey, keyFor, falModels: () => settings.falModels || [], onChange: push});
  if (keySource()) studio.fetchModels().catch(() => {});
  // Finish the gallery update of a run that was cut short.
  const current = studio;
  setTimeout(() => { if (studio === current) current.pump(); }, 5000);
}
function jobFile(id, which = 'original') {
  const job = studio.get(id);
  const rel = which === 'preview' ? job.localPreviewPath : job.localImagePath;
  if (!rel) throw Error('저장된 파일이 없습니다.');
  const file = path.resolve(studio.root, rel);
  if (!file.startsWith(path.resolve(studio.root) + path.sep) || !fs.existsSync(file)) throw Error('원본 파일을 찾을 수 없습니다.');
  return file;
}

const handlers = {
  state: () => snapshot(),
  prompts: () => studio.catalog(),
  estimate: (_e, input) => studio.estimate(input),
  generate: (_e, input) => studio.enqueueMany(input),
  regenerate: (_e, id) => { const j = studio.get(id); return studio.enqueue({...j.settings, prompt: j.prompt, title: j.title, personNumber: j.personNumber, allowDuplicate: true}); },
  cancel: (_e, id) => studio.cancel(id),
  hide: (_e, id) => studio.remove(id),
  pause: () => studio.pause(),
  cancelWaiting: () => studio.cancelWaiting(),
  resume: async () => { await studio.checkKey(); return studio.resume(); },
  checkModels: () => studio.fetchModels(),
  importMarkdown: (_e, input) => {
    const {autoGenerate, name, text, ...rest} = input;
    const batchSettings = studio.validate(rest);
    let result = importMarkdown(studio, {name, text, settings: batchSettings});
    if (autoGenerate && !result.duplicate) {
      try { studio.requireKey(batchSettings.model); result = startImport(studio, result.id); } catch (error) { result.startError = error.message; }
    }
    push();
    return result;
  },
  chooseMarkdown: async () => {
    const picked = await dialog.showOpenDialog(win, {title: '프롬프트 MD 파일 선택', properties: ['openFile', 'multiSelections'], filters: [{name: 'Markdown', extensions: ['md', 'markdown']}]});
    if (picked.canceled) return {cancelled: true};
    return {files: picked.filePaths.map(file => {
      if (fs.statSync(file).size > 4 * 1024 * 1024) throw Error(path.basename(file) + ' · 4MB 이하 파일만 읽을 수 있습니다.');
      return {name: path.basename(file), text: fs.readFileSync(file, 'utf8')};
    })};
  },
  startImport: (_e, id) => {
    const model = listImports(studio).find(b => b.id === id)?.settings?.model;
    if (model) studio.requireKey(model); else readKey();
    const r = startImport(studio, id); push(); return r;
  },
  continueImport: (_e, id, options) => {
    const model = listImports(studio).find(b => b.id === id)?.settings?.model;
    if (model) studio.requireKey(model); else readKey();
    const r = continueImport(studio, id, {retry: !!options?.retry}); push(); return r;
  },
  cancelImport: (_e, id) => { const r = cancelImport(studio, id); push(); return r; },
  syncGallery: (_e, id) => studio.merge(studio.get(id)),
  openOriginal: async (_e, id) => { const error = await shell.openPath(jobFile(id)); if (error) throw Error('파일을 열지 못했습니다.'); return true; },
  showInFolder: (_e, id) => { shell.showItemInFolder(jobFile(id)); return true; },
  copyImage: (_e, id) => { clipboard.writeImage(nativeImage.createFromPath(jobFile(id))); return true; },
  copyText: (_e, text) => { clipboard.writeText(String(text).slice(0, 40000)); return true; },
  openStorage: async () => { await shell.openPath(studio.root); return true; },
  openKeys: () => shell.openExternal('https://platform.openai.com/api-keys'),
  openBilling: () => shell.openExternal(BILLING_URL),
  openUsage: () => shell.openExternal(USAGE_URL),
  setBalance: async (_e, {amount, lowBalance}) => {
    const value = Number(String(amount).replace(/[$,\s]/g, ''));
    if (!Number.isFinite(value) || value < 0 || value > 1e6) throw Error('잔액은 0 이상의 달러 금액으로 입력하세요.');
    settings.balance = {amount: value, at: new Date().toISOString()};
    if (lowBalance !== undefined && Number.isFinite(Number(lowBalance))) settings.lowBalance = Number(lowBalance);
    saveSettings(); await refreshOrgCost(); push(); return balance();
  },
  clearBalance: () => { delete settings.balance; orgCost = null; saveSettings(); push(); return true; },
  setApiKey: async (_e, key) => {
    const value = String(key || '').trim();
    if (!/^sk-[A-Za-z0-9_-]{20,}$/.test(value)) throw Error('sk- 로 시작하는 OpenAI API 키를 붙여넣으세요.');
    const previous = settings.apiKey;
    settings.apiKey = seal(value); saveSettings();
    try { await studio.fetchModels(); } catch (error) { settings.apiKey = previous; saveSettings(); throw error.status === 401 ? Error('OpenAI가 이 키를 거절했습니다. 새로 발급한 키를 전체 복사해 붙여넣으세요.') : error; }
    if (studio.blockKind === 'auth' && studio.blockProvider === 'openai') { studio.blockKind = studio.blockProvider = null; studio.blockReason = '새 API 키를 확인했습니다. 재개하면 이어서 생성합니다.'; }
    push(); return {saved: true};
  },
  chooseKeyFile: async () => {
    const picked = await dialog.showOpenDialog(win, {title: 'API 키 파일 선택', properties: ['openFile'], filters: [{name: '키 파일', extensions: ['txt', 'env', 'local', 'key']}, {name: '모든 파일', extensions: ['*']}]});
    if (picked.canceled) return {cancelled: true};
    if (!/sk-[A-Za-z0-9_-]{20,}/.test(fs.readFileSync(picked.filePaths[0], 'utf8'))) throw Error('선택한 파일에서 API 키를 찾지 못했습니다.');
    settings.keyFile = picked.filePaths[0]; delete settings.apiKey; saveSettings();
    studio.fetchModels().catch(() => {}); push(); return {saved: true};
  },
  clearApiKey: () => { delete settings.apiKey; delete settings.keyFile; saveSettings(); push(); return true; },
  setAdminKey: async (_e, key) => {
    const value = String(key || '').trim();
    if (!value) { delete settings.adminKey; orgCost = null; saveSettings(); push(); return {cleared: true}; }
    if (!/^sk-admin-[A-Za-z0-9_-]{10,}$/.test(value)) throw Error('sk-admin- 으로 시작하는 관리자 키만 사용할 수 있습니다.');
    settings.adminKey = seal(value); saveSettings();
    const result = await refreshOrgCost();
    return result || {saved: true};
  },
  refreshCosts: () => refreshOrgCost(),
  setProviderKey: async (_e, {provider, key}) => {
    if (!['google', 'fal'].includes(provider)) throw Error('지원하지 않는 서비스입니다.');
    const value = String(key || '').trim();
    if (value.length < 20 || /\s/.test(value)) throw Error(PROVIDERS[provider].label + ' API 키를 그대로 붙여넣으세요.');
    if (provider === 'google' && !/^AIza[0-9A-Za-z_-]{20,}$/.test(value)) throw Error('Google AI Studio 키는 AIza 로 시작합니다.');
    if (provider === 'fal') {
      // The pricing endpoint needs a valid key, so it doubles as the key check.
      await falPricing({endpoints: [FAL_SUGGESTED[0]], key: value});
    }
    settings.providerKeys = {...settings.providerKeys, [provider]: seal(value)}; saveSettings();
    let added = 0;
    if (provider === 'fal' && !(settings.falModels || []).length) {
      const infos = await Promise.allSettled(FAL_SUGGESTED.map(endpoint => falModelInfo({endpoint, key: value})));
      settings.falModels = infos.filter(r => r.status === 'fulfilled').map(r => r.value); added = settings.falModels.length; saveSettings();
    }
    push(); return {saved: true, added};
  },
  clearProviderKey: (_e, provider) => { if (settings.providerKeys) delete settings.providerKeys[provider]; saveSettings(); push(); return true; },
  openProvider: (_e, {provider, page}) => { const url = PROVIDER_LINKS[provider]?.[page]; if (url) shell.openExternal(url); return !!url; },
  falSearch: (_e, q) => falSearch({q: String(q || '').slice(0, 80), key: keyFor('fal')}),
  falAdd: async (_e, endpoint) => {
    const id = String(endpoint || '').trim().replace(/^https?:\/\/(fal\.run|fal\.ai\/models)\//, '').replace(/\/+$/, '');
    if (!/^[\w.-]+(\/[\w.-]+)+$/.test(id)) throw Error('fal 엔드포인트 ID를 확인하세요 (예: fal-ai/flux/dev).');
    if ((settings.falModels || []).some(m => m.endpoint === id)) throw Error('이미 추가한 모델입니다.');
    if ((settings.falModels || []).length >= 24) throw Error('fal 모델은 24개까지 추가할 수 있습니다.');
    const info = await falModelInfo({endpoint: id, key: keyFor('fal')});
    settings.falModels = [...(settings.falModels || []), info]; saveSettings(); push();
    return info;
  },
  falRemove: (_e, id) => { settings.falModels = (settings.falModels || []).filter(m => m.id !== id && m.endpoint !== id); saveSettings(); push(); return true; },
  falRefreshPrices: async () => {
    const list = settings.falModels || [];
    if (!list.length) return {updated: 0};
    const prices = await falPricing({endpoints: list.map(m => m.endpoint), key: keyFor('fal')});
    for (const m of list) if (prices[m.endpoint]) m.price = prices[m.endpoint];
    saveSettings(); push(); return {updated: Object.keys(prices).length};
  },
  chooseStorage: async () => {
    if (studio.busy || studio.jobs().some(j => ['queued', 'running'].includes(j.status))) throw Error('생성이 끝난 뒤 저장 위치를 바꾸세요.');
    const picked = await dialog.showOpenDialog(win, {title: '이미지 저장 위치 선택', properties: ['openDirectory', 'createDirectory']});
    if (picked.canceled) return {cancelled: true};
    settings.storageRoot = picked.filePaths[0]; saveSettings(); startStudio(); push();
    return {storageRoot: studio.root};
  },
};

function setupIpc() {
  for (const [name, handler] of Object.entries(handlers)) {
    ipcMain.handle('studio:' + name, async (event, ...args) => {
      if (event.senderFrame?.url && !event.senderFrame.url.startsWith('file:')) return {error: '허용되지 않은 요청입니다.'};
      try { return {ok: await handler(event, ...args)}; }
      catch (error) { return {error: /^[가-힣0-9A-Za-z]/.test(error.message || '') ? error.message : '요청을 처리하지 못했습니다.'}; }
    });
  }
  // Drag a finished image out of the app into Explorer, Photoshop, chat apps…
  ipcMain.on('studio:drag', (event, id) => {
    try { const file = jobFile(id); const icon = nativeImage.createFromPath(jobFile(id, 'preview')).resize({width: 96}); event.sender.startDrag({file, icon}); } catch {}
  });
}

function setupProtocol() {
  protocol.handle('studio', request => {
    const url = new URL(request.url);
    const rel = decodeURIComponent(url.pathname.replace(/^\//, ''));
    if (url.host !== 'media' || !/^(images\/originals|thumbs)\/[\w.-]+\/[\w-]+\.(png|jpg|jpeg|webp)$/.test(rel)) return new Response('forbidden', {status: 403});
    const file = path.resolve(studio.root, rel);
    if (!file.startsWith(path.resolve(studio.root) + path.sep)) return new Response('forbidden', {status: 403});
    return net.fetch(pathToFileURL(file).toString());
  });
}

function reveal() { if (win && !win.isDestroyed() && !win.isVisible() && !process.argv.includes('--smoke')) win.show(); }
function createWindow() {
  win = new BrowserWindow({
    width: 1480, height: 960, minWidth: 1080, minHeight: 700, show: false,
    title: '빛의 기록 Studio', backgroundColor: '#0b0b0e',
    icon: path.join(appRoot, 'build/icon.png'),
    titleBarStyle: 'hidden',
    titleBarOverlay: {color: '#0b0b0e', symbolColor: '#a1a1aa', height: 48},
    webPreferences: {preload: path.join(appRoot, 'src/main/preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false},
  });
  win.webContents.setWindowOpenHandler(({url}) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return {action: 'deny'}; });
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.webContents.session.setPermissionRequestHandler((_c, permission, callback) => callback(permission === 'clipboard-sanitized-write'));
  // The first-paint signal can come very late or not at all while the PC is busy, so the window never waits long for it.
  win.once('ready-to-show', reveal);
  setTimeout(reveal, 2500);
  win.on('close', async event => {
    if (quitting) return;
    const active = studio.jobs().some(j => ['running', 'queued'].includes(j.status));
    if (!active) {
      if (!studio.syncing) return;
      // The gallery page is being rewritten: close as soon as it is safely on disk.
      event.preventDefault();
      const timer = setInterval(() => { if (!studio.syncing) { clearInterval(timer); quitting = true; win.close(); } }, 300);
      return;
    }
    event.preventDefault();
    const answer = await dialog.showMessageBox(win, {type: 'question', title: '생성 중', message: '아직 생성 중인 이미지가 있습니다.', detail: '지금 닫으면 진행 중인 한 장의 결과를 받지 못할 수 있습니다(요금은 청구될 수 있음). 대기 작업은 다음 실행 때 일시 정지 상태로 남습니다.', buttons: ['계속 사용', '그래도 종료'], defaultId: 0, cancelId: 0});
    if (answer.response === 1) { quitting = true; win.close(); }
  });
  win.loadFile(path.join(appRoot, 'src/renderer/index.html'));
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {label: '파일', submenu: [
      {label: 'MD 가져오기…', accelerator: 'CmdOrCtrl+O', click: () => win.webContents.send('studio:command', 'import')},
      {label: '저장 폴더 열기', click: () => shell.openPath(studio.root)},
      {type: 'separator'}, {role: 'quit', label: '종료'}]},
    {label: '보기', submenu: [{role: 'reload', label: '새로고침'}, {role: 'toggleDevTools', label: '개발자 도구'}, {type: 'separator'}, {role: 'resetZoom', label: '기본 크기'}, {role: 'zoomIn', label: '확대'}, {role: 'zoomOut', label: '축소'}, {role: 'togglefullscreen', label: '전체 화면'}]},
  ]));
}

app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); reveal(); win.focus(); } });
app.whenReady().then(async () => {
  settings = loadSettings(); saveSettings();
  startStudio(); setupProtocol(); setupIpc(); createWindow();
  refreshOrgCost();
  if (process.argv.includes('--smoke')) {
    await new Promise(r => win.webContents.once('did-finish-load', r));
    await new Promise(r => setTimeout(r, 2500));
    const report = await win.webContents.executeJavaScript(`({title: document.title, bridge: !!window.studio, nodeExposed: typeof require !== 'undefined', cards: document.querySelectorAll('.tile').length, balance: document.querySelector('#balance-pill')?.innerText, model: document.querySelector('[name=model]:checked')?.value, keyLeak: /sk-[A-Za-z0-9]{10}/.test(document.body.innerHTML)})`);
    const dir = process.env.STUDIO_SMOKE_DIR;
    if (dir) {
      fs.writeFileSync(path.join(dir, 'smoke.json'), JSON.stringify(report, null, 2));
      for (const [name, script] of [['create', ''], ['models', "document.querySelector('#provider-tabs [data-provider=google]')?.click()"], ['popover', "document.querySelector('#balance-pill').click()"], ['library', "document.querySelector('#balance-pill').click();document.querySelector('[data-view=library]').click()"], ['lightbox', "document.querySelector('.tile')?.click()"], ['batch', "document.querySelector('#lightbox').close();document.querySelector('[data-view=batch]').click()"], ['settings', "document.querySelector('[data-view=settings]').click()"]]) {
        if (script) await win.webContents.executeJavaScript(script);
        await new Promise(r => setTimeout(r, 1200));
        fs.writeFileSync(path.join(dir, 'view-' + name + '.png'), (await win.webContents.capturePage()).toPNG());
      }
    }
    quitting = true; app.quit();
  }
}).catch(error => { dialog.showErrorBox('빛의 기록 Studio 실행 오류', error.message); app.quit(); });
app.on('window-all-closed', () => app.quit());
