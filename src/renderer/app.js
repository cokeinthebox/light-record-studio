const S = window.studio;
const $ = id => document.getElementById(id);
const form = $('composer');

let state = null, prompts = [], view = 'create', focusId = null, selectedPreset = null;
let libLimit = 80, lbList = [], lbIndex = -1;
const sig = {};
const changed = (key, value) => { const s = JSON.stringify(value); if (sig[key] === s) return false; sig[key] = s; return true; };

const STATUS = {queued: '대기', running: '생성 중', completed: '완료', failed: '실패', unknown: '확인 필요', paused: '일시 정지', cancelled: '취소', saved_unindexed: '원본 저장됨', missing_original: '원본 누락', pending: '접수 전', skipped: '기존 기록'};
const PHASE = {ready: '생성 대기', running: '생성 중', queued: '대기 중', waiting: '준비 중', paused: '일시 정지', completed: '완료', finished_with_errors: '일부 실패', attention: '확인 필요', cancelled: '취소'};
const MODEL_INFO = {'gpt-image-2.6-sunburst': ['Sunburst', '정밀한 디테일 · 편집'], 'gpt-image-2.6-flare': ['Flare', '빠른 반복 · 시안']};
const usd = (v, digits) => v == null || Number.isNaN(v) ? '—' : '$' + Number(v).toFixed(digits ?? (Math.abs(v) < 1 ? 3 : 2));
const when = iso => iso ? new Intl.DateTimeFormat('ko-KR', {month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'}).format(new Date(iso)) : '';
const media = rel => 'studio://media/' + rel.split('/').map(encodeURIComponent).join('/');
const ratio = (job) => job?.width ? job.width + '/' + job.height : ({'1024x1536': '2/3', '1536x1024': '3/2', '1024x1024': '1/1'})[job?.settings?.size] || '2/3';
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'text') el.textContent = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c.nodeType ? c : document.createTextNode(String(c)));
  return el;
}
const icon = name => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); const u = document.createElementNS('http://www.w3.org/2000/svg', 'use'); u.setAttribute('href', '#i-' + name); s.append(u); return s; };

let toastTimer;
function toast(text, {error = false, action} = {}) {
  const t = $('toast');
  t.replaceChildren(h('span', {}, text));
  if (action) t.append(' ', h('button', {class: 'link', onclick: () => { t.hidden = true; action.run(); }}, h('b', {}, action.label)));
  t.className = 'toast' + (error ? ' error' : ''); t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.hidden = true, action ? 9000 : error ? 7000 : 3500);
}
async function act(fn, ok) {
  try { const r = await fn(); if (ok) toast(typeof ok === 'function' ? ok(r) : ok); return r; }
  catch (e) { toast(e.message, {error: true}); return undefined; }
}

// ---------------- settings form ----------------
function currentSettings() {
  const fd = new FormData(form);
  const s = {model: fd.get('model') || state?.models?.[0], size: fd.get('size'), quality: fd.get('quality'), output_format: fd.get('output_format'), background: fd.get('background')};
  if (fd.get('complexity')) s.complexity = fd.get('complexity');
  return s;
}
const count = () => Number($('count').value || $('count').textContent) || 1;
function saveDraft() {
  localStorage.setItem('studio.settings', JSON.stringify({...currentSettings(), complexity: new FormData(form).get('complexity'), count: count()}));
  localStorage.setItem('studio.draft', $('prompt').value);
  localStorage.setItem('studio.title', $('title').value);
}
function restoreDraft() {
  try {
    const s = JSON.parse(localStorage.getItem('studio.settings') || 'null');
    if (s) {
      for (const name of ['size', 'quality', 'complexity']) { const r = form.querySelector(`[name=${name}][value="${s[name] ?? ''}"]`); if (r) r.checked = true; }
      for (const name of ['output_format', 'background']) if (s[name]) form.elements[name].value = s[name];
      if (s.count) $('count').textContent = s.count;
    }
    $('prompt').value = localStorage.getItem('studio.draft') || '';
    $('title').value = localStorage.getItem('studio.title') || '';
    $('auto-generate').checked = localStorage.getItem('studio.auto') !== 'false';
  } catch {}
  $('char-count').textContent = $('prompt').value.length.toLocaleString();
}

function renderModels() {
  if (!changed('models', state.models)) return;
  const saved = JSON.parse(localStorage.getItem('studio.settings') || '{}').model;
  const current = form.querySelector('[name=model]:checked')?.value || saved;
  $('models').replaceChildren(...state.models.map((id, i) => {
    const [name, desc] = MODEL_INFO[id] || [id.replace('gpt-image-2.6-', ''), id];
    return h('label', {class: 'model-card'}, h('input', {type: 'radio', name: 'model', value: id, checked: current ? current === id : i === 0}), h('span', {}, h('i'), h('b', {}, name), h('small', {}, desc)));
  }));
  if (!form.querySelector('[name=model]:checked')) form.querySelector('[name=model]').checked = true;
  $('model-list').replaceChildren(...state.models.map(id => h('span', {class: 'model-pill'}, id)));
}

let estimateTimer, lastEstimate = null;
function refreshEstimate() {
  clearTimeout(estimateTimer);
  estimateTimer = setTimeout(async () => {
    if (!state) return;
    let est; try { est = await S.estimate(currentSettings()); } catch {}
    const box = $('estimate'), n = count();
    if (!est) { box.querySelector('strong').textContent = '—'; box.querySelector('em').textContent = ''; return; }
    if (lastEstimate !== est.usd) { lastEstimate = est.usd; renderBalance(); }
    const total = est.usd * n;
    box.querySelector('strong').textContent = '약 ' + usd(total) + (n > 1 ? ` (${n}장)` : '');
    const basis = est.basis === 'history' ? `최근 ${est.samples}장 평균` : est.basis === 'scaled' ? '크기 환산 추정' : '첫 생성 전 추정';
    const remaining = displayRemaining();
    const short = remaining != null && remaining < total;
    box.classList.toggle('warn', short);
    box.querySelector('em').textContent = short ? '잔액이 부족할 수 있습니다' : basis;
    $('drop-settings').textContent = `위 설정으로 생성 · 장당 약 ${usd(est.usd)}${remaining != null ? ` · 잔액으로 약 ${imagesLeft(remaining).toLocaleString()}장` : ''}`;
    $('batch-each').textContent = '약 ' + usd(est.usd);
  }, 120);
}

// ---------------- batch settings (mirror of the composer controls) ----------------
const MIRROR_LABELS = {size: {'1024x1536': '세로 2:3', '1024x1024': '정사각 1:1', '1536x1024': '가로 3:2', auto: '자동'}, complexity: {'': '기본'}};
function composerOptions(name) {
  if (name === 'model') return (state?.models || []).map(id => [id, (MODEL_INFO[id] || [id])[0]]);
  const el = form.elements[name];
  if (el instanceof HTMLSelectElement) return [...el.options].map(o => [o.value, o.textContent]);
  return [...form.querySelectorAll(`[name=${name}]`)].map(r => [r.value, MIRROR_LABELS[name]?.[r.value] ?? r.parentElement.textContent.trim()]);
}
function syncBatchSettings() {
  const fd = new FormData(form);
  for (const sel of document.querySelectorAll('[data-mirror]')) {
    const name = sel.dataset.mirror, opts = composerOptions(name);
    if (changed('mirror-' + name, opts)) sel.replaceChildren(...opts.map(([v, t]) => h('option', {value: v}, t)));
    sel.value = fd.get(name) ?? '';
  }
}
$('batch-settings').addEventListener('change', e => {
  const name = e.target.dataset.mirror;
  if (!name) return;
  const el = form.elements[name];
  if (el instanceof HTMLSelectElement) el.value = e.target.value;
  else { const r = form.querySelector(`[name=${name}][value="${e.target.value}"]`); if (r) r.checked = true; }
  form.dispatchEvent(new Event('change'));
});

// ---------------- create view ----------------
function sessionJobs() {
  const active = state.jobs.filter(j => ['running', 'queued'].includes(j.status)).slice(0, 4);
  return active.concat(state.jobs.filter(j => !['running', 'queued', 'paused', 'cancelled'].includes(j.status) || j.id === focusId).filter(j => !active.includes(j)));
}
function focusJob() {
  if (focusId) { const j = state.jobs.find(j => j.id === focusId); if (j) return j; }
  return null;
}
let tick;
function renderCanvas() {
  const job = focusJob();
  const key = job ? [job.id, job.status, job.localImagePath, job.error, job.costUsd] : null;
  if (!changed('canvas', key)) return;
  clearInterval(tick);
  const canvas = $('canvas');
  if (!job) { canvas.replaceChildren($('canvas-empty') || buildEmpty()); return; }
  if (job.status === 'completed' || job.localImagePath) {
    const img = h('img', {src: media(job.localImagePath), alt: job.title, draggable: 'true', ondragstart: e => { e.preventDefault(); S.startDrag(job.id); }, ondblclick: () => openLightbox(job.id)});
    const frame = h('div', {class: 'frame'}, img, h('div', {class: 'overlay'},
      h('div', {class: 'overlay-meta'}, h('strong', {}, job.title), h('span', {class: 'num'}, metaLine(job))),
      h('div', {class: 'overlay-actions'},
        btnIcon('copy', '이미지 복사', () => act(() => S.copyImage(job.id), '이미지를 클립보드에 복사했습니다.')),
        btnIcon('text', '프롬프트 복사', () => act(() => S.copyText(job.prompt), '프롬프트를 복사했습니다.')),
        btnIcon('folder', '폴더에서 보기', () => act(() => S.showInFolder(job.id))),
        btnIcon('redo', '다시 생성', () => regenerate(job)),
        btnIcon('open', '자세히', () => openLightbox(job.id)))));
    frame.style.aspectRatio = ratio(job);
    canvas.replaceChildren(frame);
    return;
  }
  if (['queued', 'running', 'paused'].includes(job.status)) {
    const frame = h('div', {class: 'frame rendering'});
    frame.style.aspectRatio = ratio(job);
    const timer = h('span', {class: 'num'}, '00:00');
    const position = state.jobs.filter(j => j.status === 'queued').reverse().findIndex(j => j.id === job.id) + 1;
    const label = job.status === 'running' ? '이미지를 생성하는 중입니다' : job.status === 'paused' ? '대기열 정지됨' : `대기 중 · ${position}번째`;
    frame.append(h('div', {class: 'render-label'}, h('strong', {}, label), job.status === 'running' ? timer : null, job.status === 'running' ? h('div', {class: 'render-bar'}) : null, h('small', {}, job.title + ' · ' + (MODEL_INFO[job.settings.model]?.[0] || job.settings.model) + ' · ' + job.settings.quality)));
    canvas.replaceChildren(frame);
    if (job.status === 'running') {
      const start = Date.parse(job.startedAt || job.createdAt);
      const update = () => { const s = Math.max(0, Math.floor((Date.now() - start) / 1000)); timer.textContent = String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0'); };
      update(); tick = setInterval(update, 1000);
    }
    return;
  }
  canvas.replaceChildren(h('div', {class: 'frame failed'}, h('div', {}, h('strong', {}, STATUS[job.status] || job.status), h('p', {}, job.error || '이미지를 만들지 못했습니다.'), h('p', {}, h('button', {class: 'ghost sm', onclick: () => openLightbox(job.id)}, '기록 보기')))));
}
function buildEmpty() {
  return h('div', {class: 'canvas-empty', id: 'canvas-empty'}, h('div', {class: 'halo'}), h('h2', {}, '새 장면을 시작합니다'), h('p', {}, '왼쪽에 프롬프트를 쓰고 ', h('b', {}, '이미지 생성'), '을 누르세요.', h('br'), '완성된 이미지는 끌어서 다른 앱으로 바로 옮길 수 있습니다.'));
}
const btnIcon = (name, label, onclick) => h('button', {type: 'button', title: label, 'aria-label': label, onclick}, icon(name));
const metaLine = j => [MODEL_INFO[j.settings.model]?.[0] || j.settings.model, j.settings.quality, j.width ? j.width + '×' + j.height : j.settings.size, j.costUsd != null ? usd(j.costUsd) : null].filter(Boolean).join(' · ');

function renderFilmstrip() {
  const list = sessionJobs().slice(0, 16);
  if (!changed('film', [list.map(j => [j.id, j.status, j.localPreviewPath]), focusId])) return;
  $('filmstrip').replaceChildren(...list.map(j => {
    const cls = 'thumb' + (j.id === focusId ? ' selected' : '') + (j.status === 'running' ? ' running' : '') + (['failed', 'unknown'].includes(j.status) ? ' bad' : '');
    return h('button', {class: cls, title: j.title + ' · ' + (STATUS[j.status] || j.status), onclick: () => { focusId = j.id; renderCanvas(); renderFilmstrip(); }},
      j.localPreviewPath ? h('img', {src: media(j.localPreviewPath), alt: '', loading: 'lazy'}) : h('span', {class: 'state'}, STATUS[j.status] || j.status));
  }));
  if (!list.length) $('filmstrip').append(h('p', {class: 'muted small'}, '아직 생성한 이미지가 없습니다.'));
}

async function submit(allowDuplicate = false) {
  const prompt = $('prompt').value.trim();
  if (!prompt) { $('prompt').focus(); return toast('프롬프트를 입력하세요.', {error: true}); }
  if (!state.configured) { switchView('settings'); return toast('먼저 OpenAI API 키를 연결하세요.', {error: true}); }
  const same = selectedPreset && selectedPreset.prompt === prompt;
  $('generate').disabled = true;
  const jobs = await act(() => S.generate({...currentSettings(), prompt, title: $('title').value.trim() || (same ? selectedPreset.title : undefined), count: count(), allowDuplicate, promptId: same ? selectedPreset.id : undefined, personNumber: same ? selectedPreset.personNumber : undefined}));
  $('generate').disabled = false;
  if (!jobs?.length) return;
  focusId = jobs[0].id; renderCanvas(); renderFilmstrip();
  if (jobs[0].deduplicated) toast('같은 프롬프트·설정으로 만든 결과가 이미 있어 보여드립니다.', {action: {label: '그래도 새로 생성', run: () => submit(true)}});
  else toast(jobs.length > 1 ? `${jobs.length}장을 대기열에 넣었습니다.` : '생성을 시작했습니다.');
}
async function regenerate(job) {
  const j = await act(() => S.regenerate(job.id), '같은 설정으로 다시 생성합니다.');
  if (j) { focusId = j.id; if ($('lightbox').open) $('lightbox').close(); switchView('create'); }
}

// prompt library sheet
function renderPrompts() {
  const q = $('prompt-search').value.trim().toLowerCase();
  const list = prompts.filter(p => !q || (p.id + ' ' + p.title + ' ' + p.prompt).toLowerCase().includes(q)).slice(0, 400);
  $('prompt-list').replaceChildren(...list.map(p => h('button', {class: 'preset', type: 'button', onclick: () => {
    selectedPreset = p; $('prompt').value = p.prompt; $('title').value = p.title; $('char-count').textContent = p.prompt.length.toLocaleString(); saveDraft(); $('sheet').hidden = true; $('prompt').focus();
  }}, h('span', {class: 'num'}, String(p.id).padStart(3, '0')), h('b', {}, p.title), h('small', {}, p.prompt))));
  if (!list.length) $('prompt-list').append(h('p', {class: 'muted small'}, prompts.length ? '검색 결과가 없습니다.' : '저장된 프롬프트가 없습니다. MD 일괄 생성으로 불러온 프롬프트와 references 폴더의 MD 파일이 여기에 모입니다.'));
}

// ---------------- batch view ----------------
function renderBatches() {
  const imports = state.imports || [];
  const active = imports.filter(b => ['running', 'queued', 'waiting'].includes(b.phase)).length;
  $('batch-badge').hidden = !active; $('batch-badge').textContent = active;
  if (!changed('batches', [imports.map(b => [b.id, b.phase, b.counts, b.startRequested]), state.configured, view === 'batch'])) return;
  const open = new Set([...$('batches').querySelectorAll('details[open]')].map(d => d.dataset.id));
  if (!imports.length) { $('batches').replaceChildren(h('div', {class: 'empty'}, h('strong', {}, '아직 가져온 파일이 없습니다'), 'MD 파일을 넣으면 인식한 프롬프트 수와 진행 상황이 여기에 표시됩니다.')); return; }
  $('batches').replaceChildren(...imports.map(b => {
    const c = b.counts, done = c.completed + c.failed + c.unknown + c.skipped + c.cancelled;
    const bar = h('div', {class: 'bar'}, h('i')); bar.firstChild.style.width = (100 * done / Math.max(1, c.total)) + '%';
    const running = b.items.find(i => i.status === 'running');
    const note = running ? `지금 ${running.sourceNumber}번 · ${running.title}` : c.skipped === c.total ? '같은 설정의 기존 결과가 있어 새로 만들지 않았습니다.' : c.pending && !b.startRequested ? '인식 완료. 생성 시작을 누르면 이 파일에 저장된 설정으로 진행합니다.' : b.phase === 'completed' ? '모든 항목을 처리했습니다.' : b.phase === 'paused' ? '대기열을 재개하면 이어서 만듭니다.' : '';
    const actions = [];
    if (c.pending && !b.startRequested && !b.cancelled) actions.push(h('button', {class: 'primary sm', disabled: !state.configured, onclick: () => act(() => S.startImport(b.id), '생성을 시작했습니다.')}, '생성 시작 · 약 ' + usd(estimateFor(b.settings) * c.pending)));
    if (c.queued || c.pending || c.paused) actions.push(h('button', {class: 'ghost sm', onclick: () => act(() => S.cancelImport(b.id), '대기 작업을 취소했습니다. 진행 중인 한 장은 끝까지 만듭니다.')}, '대기 취소'));
    actions.push(h('button', {class: 'ghost sm', onclick: () => { libFilterIds = new Set(b.items.map(i => i.jobId).filter(Boolean)); libFilterName = b.name; switchView('library'); }}, '결과 보기'));
    const thumbs = b.items.filter(i => i.preview).slice(-8);
    const details = h('details', {'data-id': b.id, open: open.has(b.id)}, h('summary', {}, `프롬프트 ${c.total}개 보기`),
      h('div', {class: 'batch-items'}, ...b.items.slice(0, 300).map(i => h('div', {}, h('span', {class: 'num'}, i.sourceNumber), h('span', {}, i.title), h('span', {}, STATUS[i.status] || i.status)))));
    return h('article', {class: 'batch'},
      h('div', {class: 'batch-top'}, h('h3', {title: b.name}, b.name), h('span', {class: 'badge ' + b.phase}, PHASE[b.phase] || b.phase)),
      h('div', {class: 'batch-stats'}, ...[['인식', c.total], ['완료', c.completed], ['생성 중', c.running], ['대기', c.queued + c.pending + c.paused], ['기존', c.skipped], ['실패', c.failed + c.unknown]].map(([l, v]) => h('span', {}, h('b', {}, v), l))),
      bar,
      thumbs.length ? h('div', {class: 'mini-thumbs'}, ...thumbs.map(i => h('img', {src: media(i.preview), alt: i.title, loading: 'lazy'}))) : null,
      h('div', {class: 'batch-foot'}, h('p', {class: 'batch-note'}, note, ' ', h('span', {class: 'dim'}, `· ${(MODEL_INFO[b.settings.model] || [b.settings.model])[0]} ${b.settings.quality} ${b.settings.size}`)), ...actions),
      details);
  }));
}
const estimateCache = new Map();
function estimateFor(settings) {
  const key = JSON.stringify(settings);
  if (!estimateCache.has(key)) { estimateCache.set(key, 0); S.estimate(settings).then(e => { estimateCache.set(key, e?.usd || 0); sig.batches = null; renderBatches(); }).catch(() => {}); }
  return estimateCache.get(key);
}
let importing = false;
async function importFiles(files) {
  if (importing) return toast('앞서 넣은 파일을 읽는 중입니다.');
  importing = true; switchView('batch');
  try {
    for (const file of files) {
      if (!/\.(md|markdown)$/i.test(file.name)) throw Error('MD 파일만 넣을 수 있습니다.');
      const text = typeof file.text === 'function' ? await file.text() : file.text;
      const r = await S.importMarkdown({...currentSettings(), name: file.name, text, autoGenerate: $('auto-generate').checked});
      if (r.startError) toast(`${r.name} · ${r.counts.total}개 인식. ${r.startError}`, {error: true});
      else if (r.duplicate) toast('이미 가져온 파일입니다. 기존 진행 상황을 보여드립니다.');
      else toast(`${r.name} · ${r.counts.total}개 인식` + ($('auto-generate').checked ? ' · 순서대로 생성을 시작했습니다.' : ' · 생성 시작을 눌러주세요.'));
    }
  } catch (e) { toast(e.message, {error: true}); }
  finally { importing = false; }
}
async function chooseFiles() { const r = await act(() => S.chooseMarkdown()); if (r?.files) importFiles(r.files); }

// ---------------- library ----------------
let libFilterIds = null, libFilterName = null;
function libraryList() {
  const q = $('library-search').value.trim().toLowerCase();
  const f = form.ownerDocument.querySelector('[name=lf]:checked').value;
  return state.jobs.filter(j => (!libFilterIds || libFilterIds.has(j.id))
    && (f === 'all' ? !['paused', 'cancelled'].includes(j.status) : (f === 'completed' && j.status === 'completed') || (f === 'active' && ['queued', 'running', 'paused'].includes(j.status)) || (f === 'problem' && ['failed', 'unknown', 'saved_unindexed', 'missing_original'].includes(j.status)))
    && (!q || (j.title + ' ' + j.prompt + ' ' + (j.sourceNumber || '')).toLowerCase().includes(q)));
}
function renderLibrary() {
  if (view !== 'library') return;
  const list = libraryList();
  const done = state.jobs.filter(j => j.status === 'completed');
  $('library-sub').textContent = (libFilterName ? `‘${libFilterName}’ 결과 · ` : '') + `완료 ${done.length.toLocaleString()}장 · 누적 사용 ${usd(state.balance.totalUsd, 2)}`;
  if (!changed('library', [list.slice(0, libLimit).map(j => [j.id, j.status, j.localPreviewPath]), libFilterName])) return;
  lbList = list.map(j => j.id);
  $('masonry').replaceChildren(...list.slice(0, libLimit).map(j => {
    if (j.localPreviewPath) {
      const img = h('img', {src: media(j.localPreviewPath), alt: j.title, loading: 'lazy', draggable: 'true', ondragstart: e => { e.preventDefault(); S.startDrag(j.id); }});
      if (j.width) img.style.aspectRatio = j.width + '/' + j.height;
      return h('button', {class: 'tile', onclick: () => openLightbox(j.id)}, img, h('div', {class: 'tile-info'}, h('b', {}, j.title), h('span', {class: 'num'}, metaLine(j))));
    }
    return h('button', {class: 'tile nopic', onclick: () => openLightbox(j.id)}, h('span', {class: 'badge ' + j.status}, STATUS[j.status] || j.status), h('b', {}, j.title), h('p', {}, j.error || j.prompt.slice(0, 120)));
  }));
  if (!list.length) $('masonry').replaceChildren(h('div', {class: 'empty'}, h('strong', {}, '표시할 결과가 없습니다'), libFilterName ? h('button', {class: 'link', onclick: clearLibFilter}, '전체 결과 보기') : ''));
  $('more').hidden = list.length <= libLimit;
}
function clearLibFilter() { libFilterIds = null; libFilterName = null; sig.library = null; renderLibrary(); }

function openLightbox(id) {
  if (!lbList.includes(id)) lbList = state.jobs.map(j => j.id);
  lbIndex = lbList.indexOf(id);
  renderLightbox();
  if (!$('lightbox').open) $('lightbox').showModal();
}
function renderLightbox() {
  const job = state.jobs.find(j => j.id === lbList[lbIndex]);
  if (!job) return $('lightbox').close();
  const u = job.usage || {};
  const facts = [
    ['상태', STATUS[job.status] || job.status], ['모델', job.settings.model], ['품질', job.settings.quality + (job.settings.complexity ? ' · 기획 ' + job.settings.complexity : '')],
    ['크기', job.width ? job.width + ' × ' + job.height : job.settings.size], ['형식', (job.settings.output_format || '').toUpperCase() + ' · ' + job.settings.background],
    ['비용', job.costUsd != null ? usd(job.costUsd, 4) : '—'], ['토큰', u.total_tokens ? `입력 ${u.input_tokens} · 출력 ${u.output_tokens}` : '—'],
    ['만든 시각', when(job.finishedAt || job.createdAt)], ['프롬프트 번호', job.sourceNumber || job.promptId || '—'], ['요청 ID', job.requestId || '—'],
  ];
  const image = job.localImagePath ? h('img', {src: media(job.localImagePath), alt: job.title, draggable: 'true', ondragstart: e => { e.preventDefault(); S.startDrag(job.id); }}) : h('p', {class: 'muted'}, job.error || '이미지가 아직 없습니다.');
  const box = h('div', {class: 'lb'},
    h('div', {class: 'lb-image'}, image,
      lbIndex > 0 ? h('button', {class: 'lb-nav prev', 'aria-label': '이전', onclick: () => { lbIndex--; renderLightbox(); }}, icon('left')) : null,
      lbIndex < lbList.length - 1 ? h('button', {class: 'lb-nav next', 'aria-label': '다음', onclick: () => { lbIndex++; renderLightbox(); }}, icon('right')) : null),
    h('div', {class: 'lb-side'},
      h('div', {class: 'lb-head'}, h('h2', {}, job.title), h('button', {class: 'icon-btn', 'aria-label': '닫기', onclick: () => $('lightbox').close()}, icon('close'))),
      h('div', {class: 'lb-body'},
        h('div', {class: 'lb-prompt'}, job.prompt),
        job.error ? h('div', {class: 'warn-box'}, job.error) : null,
        job.galleryError ? h('div', {class: 'warn-box'}, job.galleryError, ' ', h('button', {class: 'link', onclick: () => act(() => S.syncGallery(job.id), '갤러리에 병합했습니다.')}, h('b', {}, '다시 병합'))) : null,
        h('dl', {class: 'facts'}, ...facts.flatMap(([k, v]) => [h('dt', {}, k), h('dd', {class: 'num'}, String(v))]))),
      h('div', {class: 'lb-actions'},
        h('button', {class: 'primary', onclick: () => regenerate(job)}, icon('redo'), '같은 설정으로 다시 생성'),
        h('button', {class: 'ghost sm', onclick: () => { $('prompt').value = job.prompt; $('title').value = job.title; selectedPreset = null; saveDraft(); $('lightbox').close(); switchView('create'); toast('프롬프트를 가져왔습니다. 수정한 뒤 새로 생성할 수 있습니다.'); }}, icon('text'), '프롬프트 편집'),
        h('button', {class: 'ghost sm', onclick: () => act(() => S.copyText(job.prompt), '프롬프트를 복사했습니다.')}, icon('copy'), '프롬프트 복사'),
        job.localImagePath ? h('button', {class: 'ghost sm', onclick: () => act(() => S.copyImage(job.id), '이미지를 복사했습니다.')}, icon('copy'), '이미지 복사') : null,
        job.localImagePath ? h('button', {class: 'ghost sm', onclick: () => act(() => S.showInFolder(job.id))}, icon('folder'), '폴더에서 보기') : null,
        job.localImagePath ? h('button', {class: 'ghost sm', onclick: () => act(() => S.openOriginal(job.id))}, icon('open'), '원본 열기') : null,
        ['queued', 'paused'].includes(job.status) ? h('button', {class: 'ghost sm', onclick: () => act(() => S.cancel(job.id), '대기 작업을 취소했습니다.')}, icon('close'), '대기 취소')
          : job.status !== 'running' ? h('button', {class: 'ghost sm danger-text', onclick: async () => { await act(() => S.hide(job.id), '목록에서 숨겼습니다. 원본 파일은 그대로 있습니다.'); $('lightbox').close(); }}, icon('trash'), '목록에서 숨기기') : null)));
  $('lightbox').replaceChildren(box);
}

// ---------------- balance ----------------
function displayRemaining() {
  const b = state?.balance;
  if (!b?.baseline) return null;
  return b.org && !b.org.error && b.org.remaining != null ? Math.min(b.org.remaining, b.remaining) : b.remaining;
}
// Cost of one image at the current settings, falling back to the lifetime average.
function perImage() {
  const b = state?.balance;
  return lastEstimate || (b?.totalCount ? b.totalUsd / b.totalCount : null);
}
function imagesLeft(remaining) {
  const each = perImage();
  return remaining == null || !each ? null : Math.max(0, Math.floor(Math.max(0, remaining) / each));
}
function renderBalance() {
  if (!state) return;
  const b = state.balance, pill = $('balance-pill'), remaining = displayRemaining(), left = imagesLeft(remaining);
  pill.classList.toggle('ok', remaining != null && remaining >= b.lowThreshold);
  pill.classList.toggle('low', remaining != null && remaining < b.lowThreshold);
  pill.classList.toggle('need', remaining == null);
  $('balance-label').textContent = remaining == null ? 'API 잔액 입력' : remaining < b.lowThreshold ? 'API 잔액 부족' : 'API 잔액';
  $('balance-value').textContent = remaining == null ? '' : usd(Math.max(0, remaining), 2);
  $('balance-images').textContent = left == null ? '' : `약 ${left.toLocaleString()}장`;
  pill.title = remaining == null ? 'OpenAI 결제 페이지의 Credit balance를 한 번 입력하면, 이후 생성 비용을 빼서 남은 잔액을 계속 보여드립니다.' : '입력한 기준 잔액에서 이후 실제 사용액을 뺀 값입니다. 장수는 현재 설정 기준입니다.';
  if (!$('balance-pop').hidden && !$('balance-pop').contains(document.activeElement)) renderPopover();
}
function renderPopover() {
  const b = state.balance, remaining = displayRemaining(), left = imagesLeft(remaining);
  const rows = [];
  if (left != null) rows.push(['현재 설정으로 생성 가능', `약 ${left.toLocaleString()}장 (장당 ${usd(perImage(), 3)})`]);
  if (b.baseline) rows.push(['기준 이후 사용 (이 앱)', usd(b.sinceUsd) + ` · ${b.sinceCount}장`]);
  if (b.org && !b.org.error) rows.push(['조직 전체 사용 (Costs API)', usd(b.org.usd)]);
  else if (b.org?.error) rows.push(['조직 사용액', '조회 실패']);
  rows.push(['오늘', usd(b.todayUsd) + ` · ${b.todayCount}장`], ['이번 달', usd(b.monthUsd)], ['장당 평균', b.totalCount ? usd(b.totalUsd / b.totalCount, 3) : '—']);
  const input = h('input', {inputmode: 'decimal', placeholder: b.baseline ? '새 기준 잔액 ($)' : '결제 페이지 잔액 ($)', 'aria-label': '기준 잔액'});
  $('balance-pop').replaceChildren(
    remaining != null
      ? h('div', {class: remaining < b.lowThreshold ? 'low' : ''}, h('div', {class: 'pop-big'}, h('strong', {}, usd(Math.max(0, remaining), 2)), h('span', {}, '남음 (추정)')), h('p', {class: 'pop-sub'}, `기준 ${usd(b.baseline.amount, 2)} · ${when(b.baseline.at)} 입력`))
      : h('div', {}, h('div', {class: 'pop-big'}, h('strong', {}, '$ —')), h('p', {class: 'pop-sub'}, 'OpenAI는 API 키로 잔액을 조회할 수 없게 막아 두었습니다. 결제 페이지의 Credit balance를 한 번만 입력하면, 이후 생성할 때마다 실제 사용액을 빼서 남은 잔액을 보여드립니다.')),
    h('div', {class: 'pop-rows'}, ...rows.flatMap(([k, v]) => [h('span', {}, k), h('b', {}, v)])),
    h('form', {class: 'pop-form', onsubmit: async e => { e.preventDefault(); if (await act(() => S.setBalance({amount: input.value}), '기준 잔액을 저장했습니다.')) input.value = ''; }}, input, h('button', {class: 'primary sm', type: 'submit'}, '저장')),
    h('div', {class: 'pop-links'}, h('button', {class: 'ghost sm', onclick: () => S.openBilling()}, icon('open'), '결제 페이지'), h('button', {class: 'ghost sm', onclick: () => S.openUsage()}, icon('open'), '사용량')),
    h('p', {class: 'pop-sub', style: null}, b.hasAdminKey ? '조직 사용액은 10분마다 갱신됩니다.' : '관리자 키를 설정하면 다른 앱 사용액까지 반영됩니다.'));
}
function togglePopover(force) {
  const pop = $('balance-pop'), open = force ?? pop.hidden;
  pop.hidden = !open; $('balance-pill').setAttribute('aria-expanded', String(open));
  if (open) { renderPopover(); if (!state.balance.baseline) pop.querySelector('input')?.focus(); }
}

// ---------------- queue chip ----------------
function renderQueue() {
  const q = state.queue, chip = $('queue-chip');
  const show = q.running || q.queued || q.paused || q.blocked;
  chip.hidden = !show;
  if (!show) return;
  chip.classList.toggle('paused', q.blocked);
  $('queue-text').textContent = q.blocked ? `정지됨 · 대기 ${q.queued + q.paused}` : `생성 중 ${q.running} · 대기 ${q.queued}`;
  chip.title = q.reason || '';
  $('queue-toggle').replaceChildren(icon(q.blocked ? 'play' : 'pause'));
  $('queue-toggle').title = q.blocked ? '대기열 재개' : '대기열 정지 (진행 중인 한 장은 완료)';
}

// ---------------- settings ----------------
function renderSettings() {
  const src = {env: '환경 변수 OPENAI_API_KEY 사용 중', stored: '앱에 암호화해 저장한 키 사용 중', file: '키 파일 연결됨 · ' + (state.keyFile || ''), 'broken-file': '키 파일을 읽지 못했습니다 · ' + (state.keyFile || '')}[state.keySource] || '연결된 키가 없습니다.';
  $('key-status').textContent = src;
  $('key-status').className = 'status-line ' + (state.configured ? 'ok' : 'bad');
  $('settings-badge').hidden = state.configured;
  $('storage-path').textContent = state.storageRoot;
  $('gallery-status').textContent = state.hasGallery ? '기존 누적 갤러리(index.html)를 찾았습니다. 완료 이미지를 자동으로 병합합니다.' : '일반 저장 폴더입니다. images/originals 와 thumbs 에 저장합니다.';
  const b = state.balance;
  $('balance-status').textContent = b.baseline ? `현재 기준: ${usd(b.baseline.amount, 2)} (${when(b.baseline.at)}) · 이후 사용 ${usd(b.sinceUsd)} · 남은 추정 ${usd(displayRemaining(), 2)}` : '아직 기준 잔액이 없습니다.';
  if (document.activeElement !== $('low-input')) $('low-input').value = b.lowThreshold;
  $('admin-status').textContent = !b.hasAdminKey ? '설정 안 함' : b.org?.error ? b.org.error : b.org ? `기준 이후 조직 사용 ${usd(b.org.usd)} · ${when(b.org.fetchedAt)} 갱신` : '기준 잔액을 저장하면 조회합니다.';
  $('admin-status').className = 'status-line ' + (b.org?.error ? 'bad' : b.org ? 'ok' : '');
  if (changed('prices', state.prices)) {
    const p = state.prices;
    $('price-table').replaceChildren(...[['텍스트 입력', p.text], ['캐시 텍스트', p.textCached], ['이미지 입력', p.image], ['캐시 이미지', p.imageCached], ['이미지 출력', p.output]].map(([k, v]) => h('div', {}, h('span', {}, k), h('b', {}, '$' + v.toFixed(2)))));
  }
}

// ---------------- wiring ----------------
function switchView(name) {
  view = name;
  for (const v of document.querySelectorAll('.view')) v.hidden = v.id !== 'view-' + name;
  for (const b of document.querySelectorAll('.rail-btn')) b.classList.toggle('active', b.dataset.view === name);
  if (name === 'library') { sig.library = null; renderLibrary(); }
  if (name === 'batch') { sig.batches = null; renderBatches(); }
}
function render(next) {
  state = next;
  $('prompt-count').textContent = next.promptCount ?? '';
  renderModels(); syncBatchSettings(); renderBalance(); renderQueue(); renderCanvas(); renderFilmstrip(); renderBatches(); renderLibrary(); renderSettings();
  if ($('lightbox').open && !$('lightbox').contains(document.activeElement)) { /* keep focus stable */ }
  $('generate').disabled = false;
  $('generate-label').textContent = count() > 1 ? `이미지 ${count()}장 생성` : '이미지 생성';
  refreshEstimate();
}

for (const b of document.querySelectorAll('[data-view]')) b.addEventListener('click', () => switchView(b.dataset.view));
document.querySelector('[data-goto=library]').addEventListener('click', () => { clearLibFilter(); switchView('library'); });
form.addEventListener('submit', e => { e.preventDefault(); submit(); });
form.addEventListener('change', () => { saveDraft(); refreshEstimate(); syncBatchSettings(); });
$('prompt').addEventListener('input', () => { $('char-count').textContent = $('prompt').value.length.toLocaleString(); saveDraft(); });
$('title').addEventListener('input', saveDraft);
for (const b of document.querySelectorAll('[data-step]')) b.addEventListener('click', () => {
  $('count').textContent = Math.min(4, Math.max(1, count() + Number(b.dataset.step)));
  $('generate-label').textContent = count() > 1 ? `이미지 ${count()}장 생성` : '이미지 생성';
  saveDraft(); refreshEstimate();
});
$('open-library').addEventListener('click', async () => {
  if (!prompts.length) prompts = await act(() => S.prompts()) || [];
  $('sheet').hidden = false; renderPrompts(); $('prompt-search').focus();
});
$('close-sheet').addEventListener('click', () => $('sheet').hidden = true);
$('prompt-search').addEventListener('input', renderPrompts);
$('dropzone').addEventListener('click', chooseFiles);
$('auto-generate').addEventListener('change', () => localStorage.setItem('studio.auto', String($('auto-generate').checked)));
for (const t of ['dragenter', 'dragover']) document.addEventListener(t, e => { if ([...(e.dataTransfer?.types || [])].includes('Files')) { e.preventDefault(); $('dropzone').classList.add('dragging'); } });
for (const t of ['dragleave', 'drop']) document.addEventListener(t, e => { e.preventDefault(); $('dropzone').classList.remove('dragging'); });
document.addEventListener('drop', e => { const files = [...(e.dataTransfer?.files || [])]; if (files.length) importFiles(files); });
$('library-search').addEventListener('input', () => { libLimit = 80; renderLibrary(); });
$('library-filter').addEventListener('change', () => { libLimit = 80; renderLibrary(); });
$('more').addEventListener('click', () => { libLimit += 80; renderLibrary(); });
$('lightbox').addEventListener('click', e => { if (e.target === $('lightbox')) $('lightbox').close(); });
$('balance-pill').addEventListener('click', e => { e.stopPropagation(); togglePopover(); });
document.addEventListener('click', e => { if (!$('balance-pop').hidden && !$('balance-pop').contains(e.target)) togglePopover(false); });
$('queue-toggle').addEventListener('click', () => state.queue.blocked ? act(() => S.resume(), '대기열을 재개했습니다.') : act(() => S.pause(), '대기열을 정지했습니다. 진행 중인 한 장은 완료됩니다.'));
$('queue-text').addEventListener('click', () => toast(state.queue.reason || '대기열이 동작 중입니다.', {action: state.queue.queued + state.queue.paused ? {label: '대기 모두 취소', run: () => confirm(`대기 중인 ${state.queue.queued + state.queue.paused}개 작업을 취소할까요? 진행 중인 한 장은 끝까지 만듭니다.`) && act(() => S.cancelWaiting(), n => n + '개 대기 작업을 취소했습니다.')} : null}));

$('key-form').addEventListener('submit', async e => { e.preventDefault(); if (await act(() => S.setApiKey($('key-input').value), 'API 키를 확인하고 저장했습니다.')) $('key-input').value = ''; });
$('key-file').addEventListener('click', () => act(() => S.chooseKeyFile(), r => r?.cancelled ? '' : '키 파일을 연결했습니다.'));
$('key-clear').addEventListener('click', () => confirm('저장한 API 키 연결을 해제할까요?') && act(() => S.clearApiKey(), '연결을 해제했습니다.'));
$('check-models').addEventListener('click', () => act(() => S.checkModels(), r => '사용 가능한 2.6 모델: ' + r.models.join(', ')));
$('balance-form').addEventListener('submit', async e => { e.preventDefault(); if (await act(() => S.setBalance({amount: $('balance-input').value, lowBalance: $('low-input').value}), '기준 잔액을 저장했습니다.')) $('balance-input').value = ''; });
$('low-input').addEventListener('change', () => state.balance.baseline && act(() => S.setBalance({amount: state.balance.baseline.amount, lowBalance: $('low-input').value})));
$('open-billing').addEventListener('click', () => S.openBilling());
$('open-usage').addEventListener('click', () => S.openUsage());
$('admin-form').addEventListener('submit', async e => { e.preventDefault(); if (await act(() => S.setAdminKey($('admin-input').value), r => r?.cleared ? '관리자 키를 지웠습니다.' : r?.error ? r.error : '관리자 키를 저장했습니다.')) $('admin-input').value = ''; });
$('open-storage').addEventListener('click', () => S.openStorage());
$('choose-storage').addEventListener('click', () => act(() => S.chooseStorage(), r => r?.cancelled ? '' : '저장 위치를 바꿨습니다.'));

document.addEventListener('keydown', e => {
  if (e.ctrlKey && e.key === 'Enter' && view === 'create') { e.preventDefault(); submit(); }
  else if (e.ctrlKey && ['1', '2', '3', '4'].includes(e.key)) { e.preventDefault(); switchView(['create', 'batch', 'library', 'settings'][Number(e.key) - 1]); }
  else if (e.key === 'Escape') { if (!$('balance-pop').hidden) togglePopover(false); else if (!$('sheet').hidden) $('sheet').hidden = true; }
  else if ($('lightbox').open && e.key === 'ArrowLeft' && lbIndex > 0) { lbIndex--; renderLightbox(); }
  else if ($('lightbox').open && e.key === 'ArrowRight' && lbIndex < lbList.length - 1) { lbIndex++; renderLightbox(); }
});
document.addEventListener('error', e => { if (e.target.tagName === 'IMG') e.target.classList.add('broken'); }, true);
S.onCommand(c => { if (c === 'import') chooseFiles(); });
S.onState(render);

restoreDraft();
S.state().then(s => {
  const latest = s.jobs.find(j => j.localImagePath) || s.jobs[0];
  if (latest) focusId = latest.id;
  render(s);
  if (!s.configured) { switchView('settings'); toast('OpenAI API 키를 연결하면 바로 시작할 수 있습니다.'); }
  else if (!s.balance.baseline) toast('API 잔액을 한 번 입력하면 남은 금액과 생성 가능 장수를 계속 보여드립니다.', {action: {label: '잔액 입력', run: () => togglePopover(true)}});
}).catch(e => toast(e.message, {error: true}));
