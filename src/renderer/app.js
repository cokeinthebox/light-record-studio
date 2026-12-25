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

// A stopped queue that still holds work: ask before resuming, because that work is generated (and charged) too.
async function ensureRunning() {
  const q = state.queue;
  if (!q.blocked || !q.waiting) return true;
  if (!confirm(`대기열이 정지되어 있습니다.\n${q.reason || ''}\n\n재개하면 앞서 멈춘 ${q.waiting}개도 함께 생성합니다. 재개하고 시작할까요?`)) return false;
  return !!await act(() => S.resume());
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

// ---------------- models (several providers) ----------------
const PROVIDER_LABEL = {openai: 'OpenAI', google: 'Google', fal: 'fal.ai'};
let activeProvider = null;
const modelEntry = id => state?.modelInfo?.find(m => m.id === id);
const providerOf = id => /^google:/.test(id) ? 'google' : /^fal:/.test(id) ? 'fal' : 'openai';
function modelName(id) {
  if (!id) return '';
  const m = modelEntry(id);
  if (m) return m.provider === 'openai' ? m.label.replace(/^GPT Image /, '') : m.label;
  return (MODEL_INFO[id]?.[0]) || id.replace(/^(google|fal):/, '').split('/').slice(-2).join('/');
}
function renderModels() {
  if (!changed('models', state.modelInfo)) return;
  const saved = JSON.parse(localStorage.getItem('studio.settings') || '{}').model;
  let current = form.querySelector('[name=model]:checked')?.value || saved;
  if (!state.modelInfo.some(m => m.id === current)) current = state.modelInfo[0]?.id;
  $('models').replaceChildren(...state.modelInfo.map(m =>
    h('label', {class: 'model-card', 'data-provider': m.provider}, h('input', {type: 'radio', name: 'model', value: m.id, checked: m.id === current}), h('span', {}, h('i'), h('b', {}, m.label), h('small', {}, m.desc)))));
  const providers = [...new Set(state.modelInfo.map(m => m.provider))];
  $('provider-tabs').hidden = providers.length < 2;
  $('provider-tabs').replaceChildren(...providers.map(p => h('button', {type: 'button', role: 'tab', 'data-provider': p, onclick: () => selectProvider(p, true)}, PROVIDER_LABEL[p], h('em', {class: 'num'}, String(state.modelInfo.filter(m => m.provider === p).length)))));
  $('more-models').hidden = providers.length > 1;
  $('model-list').replaceChildren(...state.modelInfo.filter(m => m.provider === 'openai').map(m => h('span', {class: 'model-pill'}, m.id)));
  selectProvider(providerOf(current || ''), false);
}
// Shows one provider's model cards. When the user picks a tab, its first (or last used) model is selected.
function selectProvider(provider, pick) {
  activeProvider = provider;
  for (const b of $('provider-tabs').children) b.setAttribute('aria-selected', String(b.dataset.provider === provider));
  for (const card of $('models').children) card.hidden = card.dataset.provider !== provider;
  if (pick && providerOf(form.querySelector('[name=model]:checked')?.value || '') !== provider) {
    const remembered = localStorage.getItem('studio.model.' + provider);
    const radio = form.querySelector(`[name=model][value="${CSS.escape(remembered || '')}"]`) || [...form.querySelectorAll('[name=model]')].find(r => providerOf(r.value) === provider);
    if (radio) { radio.checked = true; form.dispatchEvent(new Event('change')); }
  }
  applyCaps();
}
// Dims the options the selected model does not take; the engine drops them anyway.
function applyCaps() {
  const id = form.querySelector('[name=model]:checked')?.value;
  const caps = modelEntry(id)?.caps || {quality: 'openai', complexity: true, background: true, formats: ['png', 'webp', 'jpeg']};
  if (id) localStorage.setItem('studio.model.' + providerOf(id), id);
  $('f-quality').classList.toggle('na', !caps.quality);
  $('quality-hint').textContent = caps.quality === 'resolution' ? 'Low·Medium·자동 = 1K, High = 2K' : caps.quality ? '' : '이 모델은 품질 옵션이 없습니다';
  $('f-complexity').classList.toggle('na', !caps.complexity);
  $('f-background').classList.toggle('na', !caps.background);
  $('f-format').classList.toggle('na', !caps.formats.length);
  for (const o of form.elements.output_format.options) o.disabled = caps.formats.length > 0 && !caps.formats.includes(o.value);
  const m = modelEntry(id);
  $('model-hint').textContent = m ? (m.provider === 'openai' ? 'OpenAI 잔액에서 차감' : PROVIDER_LABEL[m.provider] + ' 계정에서 별도 청구') : '';
}

let estimateTimer, lastEstimate = null;
function refreshEstimate() {
  clearTimeout(estimateTimer);
  estimateTimer = setTimeout(async () => {
    if (!state) return;
    let est; try { est = await S.estimate(currentSettings()); } catch {}
    const box = $('estimate'), n = count();
    if (!est || est.usd == null) {
      box.querySelector('strong').textContent = '—'; box.querySelector('em').textContent = est ? '가격 정보 없음' : '';
      $('batch-each').textContent = '—'; $('drop-settings').textContent = '위 설정으로 생성'; return;
    }
    const openai = providerOf(currentSettings().model || '') === 'openai';
    if (openai && lastEstimate !== est.usd) { lastEstimate = est.usd; renderBalance(); }
    const total = est.usd * n;
    box.querySelector('strong').textContent = '약 ' + usd(total) + (n > 1 ? ` (${n}장)` : '');
    const basis = {history: `최근 ${est.samples}장 평균`, scaled: '크기 환산 추정', price: '공시 가격 기준', 'price-mp': '메가픽셀 단가 추정'}[est.basis] || '첫 생성 전 추정';
    const remaining = openai ? displayRemaining() : null;
    const short = remaining != null && remaining < total;
    box.classList.toggle('warn', short);
    box.querySelector('em').textContent = short ? '잔액이 부족할 수 있습니다' : openai ? basis : basis + ' · 별도 청구';
    $('drop-settings').textContent = `위 설정으로 생성 · 장당 약 ${usd(est.usd)}${remaining != null ? ` · 잔액으로 약 ${imagesLeft(remaining).toLocaleString()}장` : ''}`;
    $('batch-each').textContent = '약 ' + usd(est.usd);
  }, 120);
}

// ---------------- batch settings (mirror of the composer controls) ----------------
const MIRROR_LABELS = {size: {'1024x1536': '세로 2:3', '1024x1024': '정사각 1:1', '1536x1024': '가로 3:2', auto: '자동'}, complexity: {'': '기본'}};
function composerOptions(name) {
  if (name === 'model') return (state?.modelInfo || []).map(m => [m.id, PROVIDER_LABEL[m.provider] + ' · ' + modelName(m.id)]);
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
    frame.append(h('div', {class: 'render-label'}, h('strong', {}, label), job.status === 'running' ? timer : null, job.status === 'running' ? h('div', {class: 'render-bar'}) : null, h('small', {}, [job.title, modelName(job.settings.model), job.settings.quality].filter(Boolean).join(' · '))));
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
const metaLine = j => [modelName(j.settings.model), j.settings.quality, j.width ? j.width + '×' + j.height : j.settings.size, j.costUsd != null ? usd(j.costUsd) : null].filter(Boolean).join(' · ');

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
  if (!await ensureRunning()) return;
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
  if (!await ensureRunning()) return;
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
  if (!changed('batches', [imports.map(b => [b.id, b.phase, b.counts, b.startRequested]), state.configured, view === 'batch', state.queue.reason])) return;
  const open = new Set([...$('batches').querySelectorAll('details[open]')].map(d => d.dataset.id));
  if (!imports.length) { $('batches').replaceChildren(h('div', {class: 'empty'}, h('strong', {}, '아직 가져온 파일이 없습니다'), 'MD 파일을 넣으면 인식한 프롬프트 수와 진행 상황이 여기에 표시됩니다.')); return; }
  $('batches').replaceChildren(...imports.map(b => {
    const c = b.counts, done = c.completed + c.failed + c.unknown + c.skipped;
    const redo = b.items.filter(i => i.disposition === 'new' && ['failed', 'unknown'].includes(i.status));
    const bar = h('div', {class: 'bar'}, h('i')); bar.firstChild.style.width = (100 * done / Math.max(1, c.total)) + '%';
    const running = b.items.find(i => i.status === 'running');
    const note = running ? `지금 ${running.sourceNumber}번 · ${running.title}` : c.skipped === c.total ? '같은 설정의 기존 결과가 있어 새로 만들지 않았습니다.' : c.pending && !b.startRequested ? '인식 완료. 생성 시작을 누르면 이 파일에 저장된 설정으로 진행합니다.' : b.phase === 'completed' ? '모든 항목을 처리했습니다.' : b.phase === 'paused' ? (state.queue.blocked && state.queue.reason) || '대기열을 재개하면 이어서 만듭니다.' : c.cancelled ? `취소된 ${c.cancelled}개가 남아 있습니다.` : '';
    const actions = [];
    if (c.pending && !b.startRequested && !b.cancelled) actions.push(h('button', {class: 'primary sm', disabled: !state.configured, onclick: async () => { if (await ensureRunning()) act(() => S.startImport(b.id), '생성을 시작했습니다.'); }}, '생성 시작 · 약 ' + usd(estimateFor(b.settings) * c.pending)));
    if (c.cancelled) actions.push(h('button', {class: 'primary sm', disabled: !state.configured, onclick: async () => { if (await ensureRunning()) act(() => S.continueImport(b.id), `남은 ${c.cancelled}개를 이어서 만듭니다.`); }}, `남은 ${c.cancelled}개 이어서 만들기 · 약 ` + usd(estimateFor(b.settings) * c.cancelled)));
    if (redo.length) actions.push(h('button', {class: 'ghost sm', disabled: !state.configured, title: redo.slice(0, 20).map(i => i.sourceNumber + '번 ' + (STATUS[i.status] || i.status)).join(', '), onclick: async () => {
      const unsure = redo.filter(i => i.status === 'unknown').length;
      if (!confirm(`${redo.length}개를 다시 생성할까요? 약 ${usd(estimateFor(b.settings) * redo.length)}` + (unsure ? `\n\n이 중 ${unsure}개는 응답을 받지 못한 항목이라 이전 요청의 요금이 이미 청구됐을 수 있습니다. 다시 만들면 새로 청구됩니다.` : ''))) return;
      if (await ensureRunning()) act(() => S.continueImport(b.id, {retry: true}), `${redo.length}개를 다시 생성합니다.`);
    }}, `실패·확인 필요 ${redo.length}개 다시 생성`));
    if (c.queued || c.pending || c.paused) actions.push(h('button', {class: 'ghost sm', onclick: () => act(() => S.cancelImport(b.id), '대기 작업을 취소했습니다. 진행 중인 한 장은 끝까지 만듭니다.')}, '대기 취소'));
    actions.push(h('button', {class: 'ghost sm', onclick: () => { libFilterIds = new Set(b.items.map(i => i.jobId).filter(Boolean)); libFilterName = b.name; switchView('library'); }}, '결과 보기'));
    const thumbs = b.items.filter(i => i.preview).slice(-8);
    const details = h('details', {'data-id': b.id, open: open.has(b.id)}, h('summary', {}, `프롬프트 ${c.total}개 보기`),
      h('div', {class: 'batch-items'}, ...b.items.slice(0, 300).map(i => h('div', {}, h('span', {class: 'num'}, i.sourceNumber), h('span', {}, i.title), h('span', {}, STATUS[i.status] || i.status)))));
    return h('article', {class: 'batch'},
      h('div', {class: 'batch-top'}, h('h3', {title: b.name}, b.name), h('span', {class: 'badge ' + b.phase}, PHASE[b.phase] || b.phase)),
      h('div', {class: 'batch-stats'}, ...[['인식', c.total], ['완료', c.completed], ['생성 중', c.running], ['대기', c.queued + c.pending + c.paused], ['기존', c.skipped], ['실패', c.failed + c.unknown], ...(c.cancelled ? [['취소', c.cancelled]] : [])].map(([l, v]) => h('span', {}, h('b', {}, v), l))),
      bar,
      thumbs.length ? h('div', {class: 'mini-thumbs'}, ...thumbs.map(i => h('img', {src: media(i.preview), alt: i.title, loading: 'lazy'}))) : null,
      h('div', {class: 'batch-foot'}, h('p', {class: 'batch-note'}, note, ' ', h('span', {class: 'dim'}, '· ' + [modelName(b.settings.model), b.settings.quality, b.settings.size].filter(Boolean).join(' '))), ...actions),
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
    const auto = $('auto-generate').checked && await ensureRunning();
    for (const file of files) {
      if (!/\.(md|markdown)$/i.test(file.name)) throw Error('MD 파일만 넣을 수 있습니다.');
      const text = typeof file.text === 'function' ? await file.text() : file.text;
      const r = await S.importMarkdown({...currentSettings(), name: file.name, text, autoGenerate: auto});
      if (r.startError) toast(`${r.name} · ${r.counts.total}개 인식. ${r.startError}`, {error: true});
      else if (r.duplicate) toast('이미 가져온 파일입니다. 기존 진행 상황을 보여드립니다.');
      else toast(`${r.name} · ${r.counts.total}개 인식` + (auto ? ' · 순서대로 생성을 시작했습니다.' : ' · 생성 시작을 눌러주세요.'));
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
  $('library-sub').textContent = (libFilterName ? `‘${libFilterName}’ 결과 · ` : '') + `완료 ${done.length.toLocaleString()}장 · 누적 사용 ${usd(state.balance.totalUsd + Object.values(state.balance.others || {}).reduce((s, o) => s + o.totalUsd, 0), 2)}`;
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
    ['상태', STATUS[job.status] || job.status], ['모델', (PROVIDER_LABEL[providerOf(job.settings.model)] || '') + ' · ' + job.settings.model.replace(/^(google|fal):/, '')], ['품질', [job.settings.quality || '—', job.settings.complexity ? '기획 ' + job.settings.complexity : ''].filter(Boolean).join(' · ')],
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
  rows.push(['오늘 (OpenAI)', usd(b.todayUsd) + ` · ${b.todayCount}장`], ['이번 달 (OpenAI)', usd(b.monthUsd)], ['장당 평균', b.totalCount ? usd(b.totalUsd / b.totalCount, 3) : '—']);
  for (const [p, o] of Object.entries(b.others || {})) if (o.totalCount) rows.push([`이번 달 (${PROVIDER_LABEL[p]}, 별도 청구)`, usd(o.monthUsd)]);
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

// ---------------- why the queue stopped ----------------
function openKeySettings() { switchView('settings'); $('key-input').scrollIntoView({block: 'center'}); $('key-input').focus(); }
const resumeQueue = () => act(() => S.resume(), '대기열을 재개했습니다.');
function renderStop() {
  const q = state.queue, el = $('stop-banner');
  el.hidden = !(q.blocked && (q.waiting || q.kind));
  if (!changed('stop', [el.hidden, q.reason, q.kind, q.provider, q.waiting]) || el.hidden) return;
  const openai = q.provider === 'openai', actions = [];
  if (q.kind === 'auth') {
    if (openai) actions.push(h('button', {class: 'ghost sm', onclick: () => S.openKeys()}, icon('open'), '새 키 발급'));
    actions.push(h('button', {class: 'primary sm', onclick: openai ? openKeySettings : () => switchView('settings')}, '키 바꾸기'));
  } else {
    if (q.kind === 'credit' && openai) actions.push(h('button', {class: 'ghost sm', onclick: () => S.openBilling()}, icon('open'), '결제 페이지'));
    if (q.waiting) actions.push(h('button', {class: 'primary sm', onclick: resumeQueue}, `재개 · ${q.waiting}개`));
  }
  el.replaceChildren(h('p', {}, h('b', {}, '생성이 멈췄습니다' + (q.waiting ? ` · 대기 ${q.waiting}개` : '')), q.reason || ''), ...actions);
}

// ---------------- queue chip ----------------
function renderQueue() {
  const q = state.queue, chip = $('queue-chip');
  const show = q.running || q.queued || q.paused || q.blocked || q.syncing;
  chip.hidden = !show;
  if (!show) return;
  chip.classList.toggle('paused', q.blocked);
  $('queue-text').textContent = q.syncing && !q.blocked ? `갤러리 저장 중 · ${q.syncing}장` : q.blocked ? `정지됨 · 대기 ${q.waiting}` : `생성 중 ${q.running} · 대기 ${q.waiting}`;
  chip.title = q.reason || '';
  $('queue-toggle').replaceChildren(icon(q.blocked ? 'play' : 'pause'));
  $('queue-toggle').title = q.blocked ? '대기열 재개' : '대기열 정지 (진행 중인 한 장은 완료)';
}

// ---------------- settings ----------------
function renderProviders() {
  const p = state.providers || {};
  const line = (id, info, ok) => { $(id).textContent = info; $(id).className = 'status-line ' + (ok ? 'ok' : ''); };
  line('google-status', p.google?.configured ? (p.google.fromEnv ? '환경 변수 GEMINI_API_KEY 사용 중' : '연결됨 · Nano Banana 4개 모델 사용 가능') : '연결된 키가 없습니다.', p.google?.configured);
  const falModels = p.fal?.models || [];
  line('fal-status', p.fal?.configured ? (p.fal.fromEnv ? '환경 변수 FAL_KEY 사용 중' : '연결됨') + ` · 모델 ${falModels.length}개` : '연결된 키가 없습니다.', p.fal?.configured);
  $('fal-card').hidden = !p.fal?.configured;
  $('fal-count').textContent = falModels.length + '개';
  if (changed('fal-models', falModels)) {
    $('fal-models').replaceChildren(...falModels.map(m => h('div', {class: 'fal-row'},
      h('div', {}, h('b', {}, m.label), h('small', {class: 'num'}, m.endpoint)),
      h('span', {class: 'num dim'}, m.price ? `$${m.price.unit_price} / ${m.price.unit}` : '가격 미확인'),
      h('button', {class: 'ghost sm danger-text', type: 'button', onclick: () => act(() => S.falRemove(m.id), '모델을 뺐습니다.')}, '빼기'))));
    if (!falModels.length) $('fal-models').replaceChildren(h('p', {class: 'muted small'}, '추가한 모델이 없습니다. 아래에서 검색해 추가하세요.'));
  }
}
function renderSettings() {
  renderProviders();
  const src = {env: '환경 변수 OPENAI_API_KEY 사용 중', stored: '앱에 암호화해 저장한 키 사용 중', file: '키 파일 연결됨 · ' + (state.keyFile || ''), 'broken-file': '키 파일을 읽지 못했습니다 · ' + (state.keyFile || '')}[state.keySource] || '연결된 키가 없습니다.';
  $('key-status').textContent = src;
  $('key-status').className = 'status-line ' + (state.configured ? 'ok' : 'bad');
  $('settings-badge').hidden = state.configured;
  $('storage-path').textContent = state.storageRoot;
  $('gallery-status').textContent = state.hasGallery ? '기존 누적 갤러리(index.html)를 찾았습니다. 생성이 모두 끝나면 완료 이미지를 한 번에 병합합니다.' : '일반 저장 폴더입니다. images/originals 와 thumbs 에 저장합니다.';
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
  renderModels(); syncBatchSettings(); renderBalance(); renderQueue(); renderStop(); renderCanvas(); renderFilmstrip(); renderBatches(); renderLibrary(); renderSettings();
  if ($('lightbox').open && !$('lightbox').contains(document.activeElement)) { /* keep focus stable */ }
  $('generate').disabled = false;
  $('generate-label').textContent = count() > 1 ? `이미지 ${count()}장 생성` : '이미지 생성';
  refreshEstimate();
}

for (const b of document.querySelectorAll('[data-view]')) b.addEventListener('click', () => switchView(b.dataset.view));
document.querySelector('[data-goto=library]').addEventListener('click', () => { clearLibFilter(); switchView('library'); });
form.addEventListener('submit', e => { e.preventDefault(); submit(); });
form.addEventListener('change', () => {
  const p = providerOf(form.querySelector('[name=model]:checked')?.value || '');
  if (p !== activeProvider) selectProvider(p, false); else applyCaps();
  saveDraft(); refreshEstimate(); syncBatchSettings();
});
for (const [provider, input] of [['google', 'google-input'], ['fal', 'fal-input']]) {
  $(provider + '-form').addEventListener('submit', async e => {
    e.preventDefault();
    const r = await act(() => S.setProviderKey({provider, key: $(input).value}), r => provider === 'fal' && r?.added ? `fal 키를 저장하고 추천 모델 ${r.added}개를 추가했습니다.` : '키를 저장했습니다. 직접 입력 화면에서 모델을 고를 수 있습니다.');
    if (r) $(input).value = '';
  });
}
for (const b of document.querySelectorAll('[data-provider-link]')) b.addEventListener('click', () => { const [provider, page] = b.dataset.providerLink.split(':'); S.openProvider({provider, page}); });
for (const b of document.querySelectorAll('[data-provider-clear]')) b.addEventListener('click', () => confirm('이 서비스의 키 연결을 해제할까요?') && act(() => S.clearProviderKey(b.dataset.providerClear), '연결을 해제했습니다.'));
$('fal-prices').addEventListener('click', () => act(() => S.falRefreshPrices(), r => `가격 ${r.updated}개를 새로 받았습니다.`));
async function addFal(endpoint, button) {
  if (button) button.disabled = true;
  const m = await act(() => S.falAdd(endpoint), x => x.label + ' 모델을 추가했습니다.');
  if (button) { if (m) button.replaceWith(h('span', {class: 'dim small'}, '추가됨')); else button.disabled = false; }
  return m;
}
$('fal-search-form').addEventListener('submit', async e => {
  e.preventDefault();
  const q = $('fal-search').value.trim();
  if (/^[\w.-]+(\/[\w.-]+)+$/.test(q)) { if (await addFal(q)) $('fal-search').value = ''; return; }
  $('fal-results').replaceChildren(h('p', {class: 'muted small'}, '검색 중입니다…'));
  const list = await act(() => S.falSearch(q)) || [];
  const have = new Set((state.providers?.fal?.models || []).map(m => m.endpoint));
  $('fal-results').replaceChildren(...list.map(m => h('div', {class: 'fal-row'},
    h('div', {}, h('b', {}, m.label), h('small', {class: 'num'}, m.endpoint), m.desc ? h('small', {}, m.desc) : null),
    h('span'),
    have.has(m.endpoint) ? h('span', {class: 'dim small'}, '추가됨') : h('button', {class: 'ghost sm', type: 'button', onclick: ev => addFal(m.endpoint, ev.currentTarget)}, '추가'))));
  if (!list.length) $('fal-results').replaceChildren(h('p', {class: 'muted small'}, '검색 결과가 없습니다.'));
});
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
$('queue-toggle').addEventListener('click', () => state.queue.blocked ? resumeQueue() : act(() => S.pause(), '대기열을 정지했습니다. 진행 중인 한 장은 완료됩니다.'));
$('queue-text').addEventListener('click', () => toast(state.queue.reason || '대기열이 동작 중입니다.', {action: state.queue.waiting ? {label: '대기 모두 취소', run: () => confirm(`대기 중인 ${state.queue.waiting}개 작업을 취소할까요? 진행 중인 한 장은 끝까지 만듭니다.`) && act(() => S.cancelWaiting(), n => n + '개 대기 작업을 취소했습니다.')} : null}));

$('key-form').addEventListener('submit', async e => { e.preventDefault(); if (!await act(() => S.setApiKey($('key-input').value), 'API 키를 확인하고 저장했습니다.')) return; $('key-input').value = ''; if (state.queue.blocked && state.queue.waiting) toast('API 키를 확인하고 저장했습니다.', {action: {label: `멈춘 ${state.queue.waiting}개 이어서 만들기`, run: resumeQueue}}); });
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
