// Generation engine: queue, OpenAI Images API calls, storage, cost accounting and optional gallery merge.
// Runs inside the Electron main process; the renderer only talks to it through IPC.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {execFile} from 'node:child_process';
import sharp from 'sharp';
import {importedPrompts, feedImports, recoverImports, resumeImports, heldPrompts, cancelHeldImports} from './imports.mjs';
import {OPENAI_API, OPENAI_INFO, OPENAI_DEFAULT, OPENAI_PATTERN, GEMINI_MODELS, PROVIDERS, ADAPTERS, HttpError, providerOf, modelSlug, capsOf, geminiResolution, redact} from './providers.mjs';

export const API = OPENAI_API;
// OpenAI models offered before /v1/models answers; the live list replaces this when it loads.
export const FALLBACK_MODELS = [...OPENAI_DEFAULT];
export const SIZES = ['1024x1536', '1024x1024', '1536x1024', 'auto'];
export const QUALITIES = ['low', 'medium', 'high', 'auto'];
export const COMPLEXITIES = ['low', 'medium', 'high'];
export const FORMATS = ['png', 'webp', 'jpeg'];
export const BACKGROUNDS = ['opaque', 'transparent', 'auto'];
// USD per 1M tokens for the GPT Image family (2, 2.5 and 2.6 share one price list).
export const PRICES = {text: 5, textCached: 1.25, image: 8, imageCached: 2, output: 30};

const now = () => new Date().toISOString();

export function costOf(usage) {
  if (!usage) return null;
  const inDetails = usage.input_tokens_details || {};
  const textIn = inDetails.text_tokens ?? usage.input_tokens ?? 0;
  const imageIn = inDetails.image_tokens ?? 0;
  const cached = inDetails.cached_tokens ?? 0;
  const output = usage.output_tokens ?? 0;
  const uncachedText = Math.max(0, textIn - cached);
  const usd = (uncachedText * PRICES.text + Math.min(cached, textIn) * PRICES.textCached + imageIn * PRICES.image + output * PRICES.output) / 1e6;
  return Math.round(usd * 1e6) / 1e6;
}

export function atomic(file, data) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const temp = file + '.' + crypto.randomUUID() + '.tmp';
  fs.writeFileSync(temp, typeof data === 'string' ? data : JSON.stringify(data, null, 2));
  for (let attempt = 0; ; attempt++) {
    try { fs.renameSync(temp, file); break; } catch (error) {
      if (attempt >= 4 || !['EACCES', 'EPERM', 'EBUSY'].includes(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

export function parseReferencePrompts(text) {
  return [...text.matchAll(/^###\s+(\d+)\.\s+([^\r\n]+)\r?\n([\s\S]*?)(?=^##|$(?![\s\S]))/gm)]
    .map(m => ({id: Number(m[1]), title: m[2].trim(), prompt: m[3].trim()}));
}

// Checks composer input and keeps only the options the chosen model understands.
export function validate(input, models = FALLBACK_MODELS, falInfo = () => null) {
  const settings = {
    model: input.model || models[0],
    size: input.size || SIZES[0],
    quality: input.quality || 'medium',
    output_format: input.output_format || 'png',
    background: input.background || 'opaque',
    n: 1,
  };
  if (input.complexity) settings.complexity = input.complexity;
  const provider = providerOf(settings.model);
  if (!models.includes(settings.model)) {
    if (provider === 'openai' && !OPENAI_PATTERN.test(settings.model)) throw Error('지원하지 않는 모델입니다.');
    if (provider === 'openai') throw Error(settings.model + ' 모델을 이 API 키로 사용할 수 없습니다.');
    throw Error(PROVIDERS[provider].label + ' 키를 설정에서 연결해야 이 모델을 사용할 수 있습니다.');
  }
  if (!SIZES.includes(settings.size)) throw Error('지원하지 않는 이미지 크기입니다.');
  if (!QUALITIES.includes(settings.quality)) throw Error('지원하지 않는 품질입니다.');
  if (settings.complexity && !COMPLEXITIES.includes(settings.complexity)) throw Error('지원하지 않는 기획 깊이입니다.');
  if (!FORMATS.includes(settings.output_format)) throw Error('지원하지 않는 파일 형식입니다.');
  if (!BACKGROUNDS.includes(settings.background)) throw Error('지원하지 않는 배경 설정입니다.');
  const caps = capsOf(settings.model, falInfo(settings.model));
  if (!caps.complexity) delete settings.complexity;
  if (!caps.background) delete settings.background;
  if (!caps.quality) delete settings.quality;
  if (provider !== 'openai') delete settings.n;
  if (!caps.formats.length) delete settings.output_format;
  else if (!caps.formats.includes(settings.output_format)) settings.output_format = caps.formats[0];
  if (settings.background === 'transparent' && settings.output_format === 'jpeg') throw Error('투명 배경은 PNG 또는 WebP를 선택하세요.');
  return settings;
}

const sameSettings = (a, b) => {
  const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
  return [...keys].every(k => a?.[k] === b?.[k]);
};
const MIME_EXT = {'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/webp': 'webp'};

export class Studio {
  // keyFor(provider) returns that provider's key or null; keyReader is the OpenAI key reader (throws when missing).
  constructor({root, appRoot, fetcher = fetch, keyReader, keyFor, falModels = () => [], onChange = () => {}, organize = true}) {
    if (!root) throw Error('저장 위치가 지정되지 않았습니다.');
    this.root = path.resolve(root);
    this.appRoot = appRoot;
    this.fetcher = fetcher;
    this.keyReader = keyReader;
    this.keyFor = keyFor || (provider => { if (provider !== 'openai') return null; try { return keyReader(); } catch { return null; } });
    this.falModels = falModels;
    this.onChange = onChange;
    this.organize = organize;
    this.openaiModels = [...FALLBACK_MODELS];
    this.dir = path.join(this.root, 'data/openai-image-studio');
    fs.mkdirSync(this.dir, {recursive: true});
    this.busy = false;
    this.blocked = false;
    this.blockReason = null;
    this.blockKind = null; // 'auth' | 'credit' | 'permission' | 'limit' | 'server' | 'network', with the provider that caused it
    this.blockProvider = null;
    this.syncing = 0;
    this.cache = new Map();
    for (const file of fs.readdirSync(this.dir)) {
      if (!/^[\w-]+\.json$/.test(file)) continue;
      try { const job = JSON.parse(fs.readFileSync(path.join(this.dir, file), 'utf8')); this.cache.set(job.id, job); } catch {}
    }
    this.prompts = this.loadPrompts();
    this.galleryBackupPath = path.join(this.root, '_backups/openai-image-studio', 'session-' + crypto.randomUUID() + '.html');
    for (const job of this.jobs()) {
      if (['queued', 'running'].includes(job.status)) {
        job.status = job.status === 'running' ? 'unknown' : 'paused';
        job.error = '이전 실행이 중단되었습니다. 중복 과금을 막기 위해 자동으로 다시 요청하지 않습니다.';
        this.save(job);
      }
    }
    recoverImports(this);
    if (this.jobs().some(job => job.status === 'paused')) { this.blocked = true; this.blockReason = '이전 실행에서 남은 대기 작업이 있습니다. 확인 후 재개하세요.'; }
  }

  loadPrompts() {
    const dir = path.join(this.appRoot, 'references');
    const list = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => /\.md$/i.test(f)).flatMap(f => parseReferencePrompts(fs.readFileSync(path.join(dir, f), 'utf8'))) : [];
    const seen = new Set();
    return list.concat(importedPrompts(this.root)).filter(p => !seen.has(p.id) && seen.add(p.id)).sort((a, b) => a.id - b.id);
  }

  hasGallery() {
    return ['index.html', 'data/gallery-data.json', 'tools/organize-gallery.cjs'].every(rel => fs.existsSync(path.join(this.root, rel)));
  }

  changed() { this.onChange(); }
  jobs() { return [...this.cache.values()].sort((a, b) => (b.queueSequence || Date.parse(b.createdAt) * 1000) - (a.queueSequence || Date.parse(a.createdAt) * 1000)); }
  save(job) { job.updatedAt = now(); atomic(path.join(this.dir, job.id + '.json'), job); this.cache.set(job.id, job); this.changed(); }
  get(id) { const job = this.cache.get(id); if (!job) throw Error('작업을 찾을 수 없습니다.'); return job; }
  people() {
    try { return JSON.parse(fs.readFileSync(path.join(this.root, 'data/gallery-data.json'), 'utf8')).people || []; } catch { return []; }
  }
  catalog() {
    const people = this.people();
    const byPrompt = new Map(people.map(p => [String(p.prompt || '').trim(), p.number]));
    return this.prompts.map(p => ({...p, personNumber: byPrompt.get(p.prompt) || null}));
  }

  async fetchModels() {
    const response = await this.fetcher(API + '/models', {headers: {Authorization: 'Bearer ' + this.keyReader()}, signal: AbortSignal.timeout(30000)});
    if (!response.ok) throw Object.assign(Error(response.status === 401 ? 'OpenAI가 이 API 키를 거절했습니다. 설정에서 새 키로 바꾼 뒤 재개하세요.' : 'API 연결 확인 실패 (HTTP ' + response.status + ').'), {status: response.status});
    const data = await response.json();
    const found = (data.data || []).map(m => m.id).filter(id => OPENAI_PATTERN.test(id));
    if (found.length) this.openaiModels = FALLBACK_MODELS.filter(id => found.includes(id)).concat(found.filter(id => !FALLBACK_MODELS.includes(id)).sort().reverse());
    this.changed();
    return {models: this.openaiModels, checkedAt: now()};
  }

  hasKey(provider) { try { return !!this.keyFor(provider); } catch { return false; } }
  requireKey(model) {
    const provider = providerOf(model);
    if (provider === 'openai') return this.keyReader();
    const key = this.keyFor(provider);
    if (!key) throw Error(PROVIDERS[provider].label + ' API 키가 연결되지 않았습니다. 설정에서 키를 입력하세요.');
    return key;
  }
  falInfo(model) { return this.falModels().find(m => m.id === model) || null; }
  // Every model the connected keys can use, grouped by provider, with the options each one takes.
  modelCatalog() {
    const list = this.openaiModels.map(id => ({id, provider: 'openai', label: OPENAI_INFO[id]?.[0] || id, desc: OPENAI_INFO[id]?.[1] || 'OpenAI'}));
    if (this.hasKey('google')) list.push(...Object.entries(GEMINI_MODELS).map(([id, m]) => ({id: 'google:' + id, provider: 'google', label: m.label, desc: m.desc + ' · 1K ' + '$' + m.sizes['1K']})));
    if (this.hasKey('fal')) list.push(...this.falModels().map(m => ({id: m.id, provider: 'fal', label: m.label, desc: m.price ? `$${m.price.unit_price} / ${m.price.unit}` : m.endpoint})));
    return list.map(m => ({...m, caps: capsOf(m.id, this.falInfo(m.id))}));
  }
  get models() { return this.modelCatalog().map(m => m.id); }
  validate(input) { return validate(input, this.models, id => this.falInfo(id)); }

  // Work a stopped queue is holding back: paused or queued jobs plus batch prompts not queued yet.
  waiting() { return this.jobs().filter(j => ['queued', 'paused'].includes(j.status)).length + heldPrompts(this); }
  // A stop only protects waiting work. With nothing left waiting, a new request may start on its own.
  releaseIdleBlock() {
    if (!this.blocked || this.waiting()) return;
    this.unblock(); this.changed();
  }

  enqueue(input) {
    this.releaseIdleBlock();
    if (this.blocked) throw Error(this.blockReason || '대기열이 정지되어 있습니다. 재개한 뒤 다시 시도하세요.');
    const settings = this.validate(input);
    this.requireKey(settings.model);
    const source = input.promptId ? this.prompts.find(p => p.id === Number(input.promptId)) : null;
    if (input.promptId && !source) throw Error('프롬프트 번호를 확인하세요.');
    const prompt = (input.prompt ?? source?.prompt ?? '').trim();
    if (!prompt || prompt.length > 32000) throw Error('프롬프트는 1~32,000자로 입력하세요.');
    const people = this.people();
    const personNumber = input.personNumber ? Number(input.personNumber) : (people.find(p => String(p.prompt || '').trim() === prompt)?.number || null);
    const existing = this.jobs().find(j => j.prompt === prompt && sameSettings(j.settings, settings) && ['queued', 'running', 'completed', 'unknown', 'paused', 'missing_original'].includes(j.status));
    if (existing && !input.allowDuplicate) return {...existing, deduplicated: true};
    if (this.jobs().filter(j => j.status === 'queued').length >= 100) throw Error('대기열은 최대 100개입니다.');
    this.queueSequence = Math.max((this.queueSequence || 0) + 1, Date.now() * 1000);
    const job = {
      id: crypto.randomUUID(), createdAt: now(), queueSequence: this.queueSequence, status: 'queued',
      title: (input.title || source?.title || '직접 작성').slice(0, 120), prompt,
      promptId: source?.id || null, sourceNumber: source?.sourceNumber || source?.id || null, sourceFile: source?.sourceFile || null,
      importBatchId: input.importBatchId || null, personNumber, settings,
      fingerprint: crypto.createHash('sha256').update(JSON.stringify({prompt, settings, personNumber})).digest('hex'),
      provider: providerOf(settings.model), producer: PROVIDERS[providerOf(settings.model)].label + ' API',
    };
    this.save(job);
    setImmediate(() => this.pump());
    return job;
  }

  enqueueMany(input) {
    const count = Math.min(4, Math.max(1, Number(input.count) || 1));
    const jobs = [];
    for (let i = 0; i < count; i++) jobs.push(this.enqueue({...input, allowDuplicate: input.allowDuplicate || i > 0}));
    return jobs;
  }

  cancel(id) { const j = this.get(id); if (!['queued', 'paused'].includes(j.status)) throw Error('아직 요청하지 않은 대기 작업만 취소할 수 있습니다.'); j.status = 'cancelled'; this.save(j); this.releaseIdleBlock(); return j; }
  // Cancels everything not requested yet, including batch prompts that would refill the queue.
  cancelWaiting() {
    const waiting = j => ['queued', 'paused'].includes(j.status);
    const total = this.waiting();
    cancelHeldImports(this);
    for (const j of this.jobs().filter(waiting)) this.cancel(j.id);
    this.releaseIdleBlock();
    return total;
  }
  unblock() { this.blocked = false; this.blockReason = this.blockKind = this.blockProvider = null; }
  pause(reason, kind = null, provider = null) {
    this.blocked = true; this.blockReason = reason || '사용자가 대기열을 정지했습니다.';
    this.blockKind = kind; this.blockProvider = provider;
    for (const j of this.jobs().filter(j => j.status === 'queued')) { j.status = 'paused'; this.save(j); }
    this.changed();
    return {paused: true};
  }
  // Asks OpenAI whether it still takes the key before waiting OpenAI work is released. Only a clear refusal stops the resume.
  async checkKey() {
    if (!this.jobs().some(j => ['queued', 'paused'].includes(j.status) && (j.provider || providerOf(j.settings.model)) === 'openai')) return;
    try { await this.fetchModels(); } catch (error) {
      if (error.status !== 401) return;
      this.pause(error.message, 'auth', 'openai'); throw error;
    }
  }
  resume() {
    this.unblock();
    for (const j of this.jobs().filter(j => j.status === 'paused')) { j.status = 'queued'; delete j.error; this.save(j); }
    resumeImports(this); feedImports(this); setImmediate(() => this.pump());
    this.changed();
    return {resumed: true};
  }
  remove(id) {
    const j = this.get(id);
    if (['queued', 'running'].includes(j.status)) throw Error('진행 중인 작업은 목록에서 숨길 수 없습니다.');
    j.hidden = true; this.save(j); return j;
  }

  async pump() {
    if (this.busy || (this.blocked && !this.galleryPending().length)) return;
    this.busy = true; this.changed();
    try {
      let job;
      const next = () => !this.blocked && (job = this.jobs().filter(j => j.status === 'queued').at(-1));
      do {
        feedImports(this);
        while (next()) { await this.run(job); feedImports(this); }
        await this.flushGallery();
      } while (next());
    } finally { this.busy = false; this.changed(); }
  }

  async run(job) {
    job.status = 'running'; job.startedAt = now(); this.save(job);
    let received = false;
    const provider = job.provider || providerOf(job.settings.model);
    const label = PROVIDERS[provider].label;
    try {
      const result = await ADAPTERS[provider]({job, key: this.requireKey(job.settings.model), fetcher: this.fetcher, falInfo: id => this.falInfo(id)});
      job.requestId = result.requestId || null; job.httpStatus = 200;
      let bytes = result.bytes;
      if (!bytes && result.url) {
        // fal returns a link: remember it first so a failed download can still be recovered by hand.
        job.originalUrl = result.url; this.save(job);
        const download = await this.fetcher(result.url, {signal: AbortSignal.timeout(120000)});
        if (!download.ok) throw Error('생성된 이미지를 내려받지 못했습니다 (HTTP ' + download.status + ').');
        bytes = Buffer.from(await download.arrayBuffer());
        result.mime ||= download.headers.get('content-type');
      }
      const ext = MIME_EXT[String(result.mime || '').split(';')[0]] || {jpeg: 'jpg', png: 'png', webp: 'webp'}[job.settings.output_format] || 'png';
      const model = modelSlug(job.settings.model);
      const relative = 'images/originals/' + model + '/' + job.id + '.' + ext;
      const original = path.join(this.root, relative);
      fs.mkdirSync(path.dirname(original), {recursive: true});
      fs.writeFileSync(original, bytes, {flag: 'wx'});
      received = true;
      job.localImagePath = relative; job.localFileRole = 'generation_original'; job.originalUrl = result.url || null;
      job.usage = result.usage || null;
      job.costUsd = result.openaiUsage ? costOf(result.usage) : result.costUsd ?? null;
      job.actualSettings = result.actual || null;
      job.revisedPrompt = result.revisedPrompt || null; job.apiCreated = result.created || null; job.finishedAt = now();
      this.save(job);
      const meta = await sharp(bytes).metadata();
      job.width = meta.width; job.height = meta.height; job.format = meta.format;
      if (job.costUsd == null && result.costPerMegapixel != null) job.costUsd = Math.round(result.costPerMegapixel * Math.ceil(meta.width * meta.height / 1e6) * 1e6) / 1e6;
      job.localPreviewPath = 'thumbs/' + model + '/' + job.id + '.jpg';
      fs.mkdirSync(path.dirname(path.join(this.root, job.localPreviewPath)), {recursive: true});
      await sharp(bytes).resize({width: 640, height: 960, fit: 'inside', withoutEnlargement: true}).flatten({background: '#111114'}).jpeg({quality: 84}).toFile(path.join(this.root, job.localPreviewPath));
      // The gallery page is one large file, so it is updated once when the queue empties (see flushGallery).
      if (this.hasGallery()) job.galleryPending = true;
      job.status = 'completed'; job.finishedAt = now(); this.save(job);
    } catch (error) {
      if (error instanceof HttpError) {
        // The provider refused the request, so nothing was generated or charged.
        // When the account is at fault rather than the prompt, the job goes back to its place in line.
        job.requestId = error.requestId || null; job.httpStatus = error.status;
        job.errorCode = error.code;
        const credit = error.status === 402 || /insufficient_quota|billing|balance|credit|payment/i.test(error.code + ' ' + error.message);
        const kind = credit ? 'credit' : {401: 'auth', 403: 'permission', 429: 'limit'}[error.status] || (error.status >= 500 ? 'server' : null);
        job.status = kind === 'server' ? 'unknown' : kind ? 'paused' : 'failed';
        if (kind && kind !== 'server') delete job.startedAt;
        job.error = credit ? label + ' 크레딧이 부족합니다. 충전한 뒤 재개하세요.'
          : ({401: label + ' API 키가 거절되었습니다. 설정에서 새 키로 바꾼 뒤 재개하세요.', 403: label + ' 모델 사용 권한 또는 계정 인증을 확인하세요.', 429: label + ' 요청 한도에 걸렸습니다. 잠시 후 재개하세요.'})[error.status]
          || (error.message ? label + ': ' + error.message : label + ' API 요청이 거절되었습니다 (HTTP ' + error.status + ').');
        this.save(job);
        if (kind) this.pause(job.error, kind, provider);
        return;
      }
      job.status = received ? 'saved_unindexed' : 'unknown';
      job.error = received ? '원본은 저장했습니다. 미리보기 생성 또는 병합을 확인하세요.'
        : job.originalUrl ? '생성은 끝났지만 이미지를 내려받지 못했습니다. 원본 링크로 직접 받으세요.'
        : '응답을 확인하지 못했습니다. 중복 과금을 막기 위해 자동으로 다시 요청하지 않습니다.';
      if (!received && error.message) job.detail = redact(error.message);
      this.save(job);
      if (!received) this.pause('통신이 끊겼습니다. ' + label + ' 사용량 화면을 확인한 뒤 재개하세요.', 'network', provider);
    }
  }

  galleryPending() { return this.jobs().filter(j => j.galleryPending && j.status === 'completed').reverse(); }
  // Adds every finished image the gallery does not have yet. The mark is saved with each job,
  // so images from a run that was cut short are added after the next start.
  async flushGallery() {
    const jobs = this.galleryPending();
    if (!jobs.length || !this.hasGallery()) return;
    this.syncing = jobs.length; this.changed();
    try { await this.mergeAll(jobs); } catch {
      for (const job of jobs) if (job.galleryPending) { job.galleryError = '이미지는 저장했지만 기존 갤러리 병합에 실패했습니다. 다음 생성이 끝나면 다시 시도합니다.'; this.save(job); }
    } finally { this.syncing = 0; this.changed(); }
  }

  async merge(job) { await this.mergeAll([job]); return job; }

  async mergeAll(jobs) {
    if (jobs.some(job => job.status !== 'completed')) throw Error('완료한 작업만 병합할 수 있습니다.');
    if (!this.hasGallery()) throw Error('저장 위치에 기존 갤러리(index.html, data/gallery-data.json)가 없습니다.');
    const lock = path.join(this.root, 'data/openai-gallery.lock');
    let fd;
    // A lock this old was left by a run that was cut off.
    try { if (Date.now() - fs.statSync(lock).mtimeMs > 10 * 60 * 1000) fs.rmSync(lock, {force: true}); } catch {}
    try { fd = fs.openSync(lock, 'wx'); } catch { throw Error('다른 병합이 진행 중입니다. 잠시 후 다시 시도하세요.'); }
    try {
      const file = path.join(this.root, 'index.html');
      const html = fs.readFileSync(file, 'utf8');
      const start = html.indexOf('const DATA=') + 11;
      const end = html.indexOf(";\n'use strict';", start);
      if (start < 11 || end < start) throw Error('갤러리 DATA를 찾지 못했습니다.');
      const data = JSON.parse(html.slice(start, end));
      const known = new Set(data.jobs.map(j => j.assetKey));
      const missing = jobs.filter(job => !known.has('openai-api-' + job.id));
      const added = [], broken = new Set();
      for (const job of missing) {
        let preview;
        try { preview = (await sharp(path.join(this.root, job.localPreviewPath)).resize({width: 384, height: 512, fit: 'inside'}).jpeg({quality: 82}).toBuffer()).toString('base64'); } catch {
          // One unreadable preview must not keep the others out of the gallery.
          broken.add(job); delete job.galleryPending;
          job.galleryError = '미리보기 파일을 읽지 못해 갤러리에 넣지 못했습니다.'; this.save(job);
          continue;
        }
        added.push(job);
        let person = data.people.find(p => p.number === job.personNumber) || data.people.find(p => String(p.prompt).trim() === job.prompt);
        if (!person) {
          person = {number: Math.max(0, ...data.people.map(p => p.number)) + 1, name: job.title, handle: 'openai_' + job.id.slice(0, 8), prompt: job.prompt, sourceBatch: job.importBatchId ? 'markdownImport' : 'openaiLocalStudio', sourceNumber: job.sourceNumber || job.promptId, sourceFile: job.sourceFile, categoryKey: 'real-human', categoryLabel: 'Real Human', availableModelKeys: []};
          data.people.push(person);
        }
        job.personNumber = person.number;
        const modelKey = modelSlug(job.settings.model);
        if (!data.models.some(m => m.key === modelKey)) data.models.push({key: modelKey, label: job.settings.model, displayName: job.settings.model + ' · ' + (job.producer || 'OpenAI API')});
        person.availableModelKeys = [...new Set([...(person.availableModelKeys || []), modelKey])];
        data.embeddedImages ||= {};
        data.embeddedImages['openai-api-' + job.id] = 'data:image/jpeg;base64,' + preview;
        data.jobs.push({number: person.number, modelKey, assetKey: 'openai-api-' + job.id, generationId: job.id, producer: job.producer || 'OpenAI API', generationMode: 'text-to-image', prompt: job.prompt, settings: job.settings, actualSettings: job.actualSettings, status: 'completed', saved: true, localImagePath: job.localImagePath, localPreviewPath: job.localPreviewPath, localFileRole: 'generation_original', originalUrl: job.originalUrl, width: job.width, height: job.height, format: job.format, requestId: job.requestId, usage: job.usage, createdAt: job.createdAt});
      }
      if (broken.size === jobs.length) throw Error('미리보기 파일을 읽지 못해 갤러리에 넣지 못했습니다.');
      if (added.length) {
        data.updatedAt = now();
        fs.mkdirSync(path.dirname(this.galleryBackupPath), {recursive: true});
        if (!fs.existsSync(this.galleryBackupPath)) fs.copyFileSync(file, this.galleryBackupPath, fs.constants.COPYFILE_EXCL);
        atomic(file, html.slice(0, start) + JSON.stringify(data) + html.slice(end));
      }
      if (this.organize) {
        await new Promise((resolve, reject) => execFile(process.execPath, [path.join(this.root, 'tools/organize-gallery.cjs')], {cwd: this.root, windowsHide: true, maxBuffer: 4 * 1024 * 1024, env: {...process.env, ELECTRON_RUN_AS_NODE: '1'}}, error => error ? reject(error) : resolve()));
      }
      for (const job of jobs.filter(j => !broken.has(j))) { delete job.galleryError; delete job.galleryPending; job.gallerySyncedAt = now(); this.save(job); }
    } finally { fs.closeSync(fd); fs.rmSync(lock, {force: true}); }
  }

  // Spending since a moment, from the usage the API itself reported for each image.
  // With a provider, only that provider's images count (each provider bills from its own balance).
  spending(since, provider) {
    const from = since ? Date.parse(since) : 0;
    const day = new Date(); day.setHours(0, 0, 0, 0);
    const month = new Date(day.getFullYear(), day.getMonth(), 1);
    let sinceUsd = 0, sinceCount = 0, todayUsd = 0, todayCount = 0, monthUsd = 0, totalUsd = 0, totalCount = 0;
    for (const j of this.cache.values()) {
      const jobProvider = j.provider || providerOf(j.settings?.model || '');
      if (provider && jobProvider !== provider) continue;
      const cost = j.costUsd ?? (jobProvider === 'openai' ? costOf(j.usage) : null);
      if (cost == null) continue;
      const at = Date.parse(j.finishedAt || j.updatedAt || j.createdAt);
      totalUsd += cost; totalCount++;
      if (at >= from) { sinceUsd += cost; sinceCount++; }
      if (at >= day.getTime()) { todayUsd += cost; todayCount++; }
      if (at >= month.getTime()) monthUsd += cost;
    }
    return {sinceUsd, sinceCount, todayUsd, todayCount, monthUsd, totalUsd, totalCount};
  }

  // Estimated price of one image with these settings: average of recent real results, else a pixel-scaled guess.
  estimate(input) {
    let settings;
    try { settings = this.validate(input); } catch { return null; }
    const provider = providerOf(settings.model);
    if (provider !== 'openai') {
      const past = this.jobs().filter(j => j.status === 'completed' && j.costUsd != null && j.settings?.model === settings.model && j.settings?.size === settings.size && j.settings?.quality === settings.quality).slice(0, 20);
      if (past.length) return {usd: past.reduce((s, j) => s + j.costUsd, 0) / past.length, basis: 'history', samples: past.length};
      if (provider === 'google') return {usd: GEMINI_MODELS[settings.model.slice(7)]?.sizes[geminiResolution(settings.model, settings.quality)] ?? null, basis: 'price', samples: 0};
      const price = this.falInfo(settings.model)?.price;
      if (!price) return {usd: null, basis: 'unknown', samples: 0};
      return {usd: /megapixel/i.test(price.unit) ? price.unit_price * 2 : price.unit_price, basis: /megapixel/i.test(price.unit) ? 'price-mp' : 'price', samples: 0};
    }
    const done = this.jobs().filter(j => j.status === 'completed' && j.usage && j.settings?.model === settings.model && j.settings?.quality === settings.quality);
    const exact = done.filter(j => j.settings.size === settings.size).slice(0, 20);
    if (exact.length) return {usd: exact.reduce((s, j) => s + (j.costUsd ?? costOf(j.usage)), 0) / exact.length, basis: 'history', samples: exact.length};
    const px = s => s === 'auto' ? 1024 * 1536 : s.split('x').reduce((a, b) => a * b, 1);
    if (done.length) {
      const ref = done[0];
      const outputs = (ref.usage.output_tokens || 0) * px(settings.size) / px(ref.settings.size);
      return {usd: (outputs * PRICES.output + 250 * PRICES.text) / 1e6, basis: 'scaled', samples: 1};
    }
    const factor = {low: 0.3, medium: 1, high: 3.6, auto: 1}[settings.quality];
    const outputs = 1132 * factor * px(settings.size) / (1024 * 1536);
    return {usd: (outputs * PRICES.output + 250 * PRICES.text) / 1e6, basis: 'guess', samples: 0};
  }
}

// Organization costs from the Admin API (needs an admin key with api.usage.read). Returns USD since `since`.
export async function organizationCosts({adminKey, since, fetcher = fetch}) {
  const start = Math.floor(Date.parse(since) / 1000);
  let page = null, total = 0;
  for (let i = 0; i < 20; i++) {
    const url = new URL(API + '/organization/costs');
    url.searchParams.set('start_time', String(start));
    url.searchParams.set('bucket_width', '1d');
    url.searchParams.set('limit', '180');
    if (page) url.searchParams.set('page', page);
    const response = await fetcher(url, {headers: {Authorization: 'Bearer ' + adminKey}, signal: AbortSignal.timeout(30000)});
    if (!response.ok) throw Error(response.status === 401 || response.status === 403 ? '관리자 키 권한(api.usage.read)을 확인하세요.' : '사용액 조회 실패 (HTTP ' + response.status + ').');
    const data = await response.json();
    for (const bucket of data.data || []) for (const r of bucket.results || []) total += Number(r.amount?.value || 0);
    if (!data.has_more || !data.next_page) break;
    page = data.next_page;
  }
  return total;
}
