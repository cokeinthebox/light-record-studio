import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import sharp from 'sharp';
import {Studio, costOf, validate, organizationCosts} from '../src/main/engine.mjs';
import {importMarkdown, startImport, listImports} from '../src/main/imports.mjs';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const usage = {input_tokens: 186, input_tokens_details: {image_tokens: 0, text_tokens: 186}, output_tokens: 1132, output_tokens_details: {image_tokens: 1132, text_tokens: 0}, total_tokens: 1318};
const png = await sharp({create: {width: 16, height: 24, channels: 3, background: '#ffb547'}}).png().toBuffer();
const ok = () => new Response(JSON.stringify({created: 1, usage, quality: 'medium', size: '1024x1536', data: [{b64_json: png.toString('base64')}]}), {headers: {'x-request-id': 'req_test'}});

function setup(fetcher) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lr-studio-'));
  let changes = 0;
  const studio = new Studio({root, appRoot, fetcher, keyReader: () => 'sk-test', onChange: () => changes++, organize: false});
  return {root, studio, changes: () => changes};
}
async function idle(studio) {
  for (let i = 0; i < 500; i++) { await new Promise(r => setTimeout(r, 10)); if (!studio.busy && !studio.jobs().some(j => j.status === 'queued')) return; }
  throw Error('queue did not drain');
}

test('비용 계산은 2.6 토큰 단가를 따른다', () => {
  // 186 text * $5/1M + 1132 output * $30/1M
  assert.equal(costOf(usage), 0.03489);
  assert.equal(costOf(null), null);
});

test('모델별로 맞지 않는 옵션은 빼고 잘못된 조합을 막는다', () => {
  assert.throws(() => validate({model: 'dall-e-3'}), /지원하지 않는 모델/);
  assert.throws(() => validate({model: 'google:gemini-nano-banana-2.1'}), /Google Gemini 키/);
  assert.throws(() => validate({background: 'transparent', output_format: 'jpeg'}));
  assert.equal(validate({complexity: 'low'}).complexity, 'low');
  assert.equal('complexity' in validate({}), false);
  // complexity is a 2.6-only option; older GPT Image models are sent without it
  assert.equal('complexity' in validate({model: 'gpt-image-2.5-flare', complexity: 'low'}), false);
  const gem = validate({model: 'google:gemini-3-pro-image', output_format: 'webp', background: 'transparent', complexity: 'high'}, ['google:gemini-3-pro-image']);
  assert.deepEqual(gem, {model: 'google:gemini-3-pro-image', size: '1024x1536', quality: 'medium', output_format: 'png'});
  const fal = validate({model: 'fal:fal-ai/flux/schnell', quality: 'high'}, ['fal:fal-ai/flux/schnell'], () => ({formats: ['jpeg', 'png']}));
  assert.deepEqual(fal, {model: 'fal:fal-ai/flux/schnell', size: '1024x1536', output_format: 'png'});
});

test('Google·fal 모델도 같은 대기열로 생성하고 비용은 따로 집계한다', async () => {
  const calls = [];
  const fetcher = async (url, req = {}) => {
    url = String(url); calls.push({url, headers: req.headers || {}, body: req.body ? JSON.parse(req.body) : null});
    if (url.includes('/interactions')) return new Response(JSON.stringify({id: 'i1', steps: [{type: 'model_output', content: [{type: 'image', data: png.toString('base64'), mime_type: 'image/png'}]}]}));
    if (url.startsWith('https://fal.run/')) return new Response(JSON.stringify({images: [{url: 'https://v3.fal.media/files/x.png', content_type: 'image/png'}], seed: 7}), {headers: {'x-fal-request-id': 'fal_1', 'x-fal-billable-units': '1'}});
    if (url.startsWith('https://v3.fal.media/')) return new Response(png, {headers: {'content-type': 'image/png'}});
    return ok();
  };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lr-studio-'));
  const falInfo = {id: 'fal:fal-ai/flux/schnell', endpoint: 'fal-ai/flux/schnell', label: 'FLUX.1 [schnell]', imageSizes: ['square_hd', 'portrait_4_3', 'landscape_4_3'], aspectRatios: [], formats: ['jpeg', 'png'], fields: {num_images: true, sync_mode: false}, price: {unit_price: 0.003, unit: 'image', currency: 'USD'}};
  const studio = new Studio({root, appRoot, fetcher, keyReader: () => 'sk-test', keyFor: p => ({openai: 'sk-test', google: 'AIzaTEST', fal: 'fal-test-key'})[p], falModels: () => [falInfo], organize: false});
  assert.ok(studio.models.includes('google:gemini-nano-banana-2.1') && studio.models.includes('fal:fal-ai/flux/schnell'));
  const [g] = studio.enqueueMany({prompt: 'A lantern in fog', model: 'google:gemini-nano-banana-2.1', quality: 'high', size: '1536x1024'});
  const [f] = studio.enqueueMany({prompt: 'A lantern in fog', model: 'fal:fal-ai/flux/schnell', size: '1024x1024'});
  await idle(studio);
  const gj = studio.get(g.id), fj = studio.get(f.id);
  assert.equal(gj.status, 'completed', gj.detail || gj.error); assert.equal(fj.status, 'completed', fj.detail || fj.error);
  const gCall = calls.find(c => c.url.includes('/interactions'));
  assert.equal(gCall.headers['x-goog-api-key'], 'AIzaTEST');
  assert.deepEqual(gCall.body, {model: 'gemini-nano-banana-2.1', input: 'A lantern in fog', response_format: {type: 'image', mime_type: 'image/png', image_size: '2K', aspect_ratio: '3:2'}});
  assert.equal(gj.costUsd, 0.0504);
  const fCall = calls.find(c => c.url.startsWith('https://fal.run/'));
  assert.equal(fCall.url, 'https://fal.run/fal-ai/flux/schnell');
  assert.equal(fCall.headers.Authorization, 'Key fal-test-key');
  assert.deepEqual(fCall.body, {prompt: 'A lantern in fog', image_size: 'square_hd', num_images: 1, output_format: 'png'});
  assert.equal(fj.costUsd, 0.003);
  assert.match(fj.localImagePath, /^images\/originals\/fal-fal-ai-flux-schnell\/[\w-]+\.png$/);
  // the OpenAI balance only counts OpenAI images
  assert.equal(studio.spending(null, 'openai').totalCount, 0);
  assert.equal(studio.spending(null, 'google').totalUsd, 0.0504);
  assert.equal(studio.estimate({model: 'google:gemini-nano-banana-2.1', quality: 'medium'}).usd, 0.0336);
});

test('서비스가 요청을 거절하면 실패로 남기고 키 문제면 대기열을 멈춘다', async () => {
  const fetcher = async () => new Response(JSON.stringify({detail: 'Invalid key'}), {status: 401});
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lr-studio-'));
  const falInfo = {id: 'fal:fal-ai/x', endpoint: 'fal-ai/x', label: 'X', imageSizes: [], aspectRatios: ['1:1'], formats: [], fields: {}};
  const studio = new Studio({root, appRoot, fetcher, keyReader: () => 'sk-test', keyFor: p => p === 'fal' ? 'bad' : 'sk-test', falModels: () => [falInfo], organize: false});
  const [job] = studio.enqueueMany({prompt: 'x', model: 'fal:fal-ai/x'});
  await idle(studio);
  assert.equal(studio.get(job.id).status, 'failed');
  assert.match(studio.get(job.id).error, /fal\.ai API 키/);
  assert.equal(studio.blocked, true);
});

test('생성·저장·비용 기록·잔액 집계·예상 비용', async () => {
  const requests = [];
  const {root, studio, changes} = setup(async (url, req) => { requests.push(JSON.parse(req.body)); return ok(); });
  try {
    const [job] = studio.enqueueMany({prompt: 'A lantern in fog', model: 'gpt-image-2.6-flare', complexity: 'medium'});
    await idle(studio);
    const done = studio.get(job.id);
    assert.equal(done.status, 'completed');
    assert.equal(done.costUsd, 0.03489);
    assert.equal(requests[0].complexity, 'medium');
    assert.equal(requests[0].model, 'gpt-image-2.6-flare');
    assert.ok(fs.existsSync(path.join(root, done.localImagePath)));
    assert.ok(fs.existsSync(path.join(root, done.localPreviewPath)));
    assert.ok(changes() > 0);
    const spend = studio.spending(new Date(Date.now() - 60000).toISOString());
    assert.equal(spend.sinceCount, 1);
    assert.equal(spend.todayUsd, 0.03489);
    const est = studio.estimate({model: 'gpt-image-2.6-flare', complexity: 'medium'});
    assert.equal(est.basis, 'history');
    assert.equal(studio.estimate({model: 'gpt-image-2.6-flare', size: '1024x1024', complexity: 'medium'}).basis, 'scaled');
    // dedupe protects against double charges unless explicitly asked
    assert.equal(studio.enqueue({prompt: 'A lantern in fog', model: 'gpt-image-2.6-flare', complexity: 'medium'}).deduplicated, true);
    assert.equal(studio.enqueueMany({prompt: 'A lantern in fog', model: 'gpt-image-2.6-flare', complexity: 'medium', count: 2}).length, 2);
    await idle(studio);
    assert.equal(requests.length, 2, 'first of count:2 dedupes, second is new');
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});

test('크레딧 부족이면 대기열을 멈추고 재요청하지 않는다', async () => {
  let calls = 0;
  const {root, studio} = setup(async () => { calls++; return new Response(JSON.stringify({error: {code: 'insufficient_quota', message: 'You exceeded your current quota'}}), {status: 429}); });
  try {
    studio.enqueue({prompt: 'one'}); studio.enqueue({prompt: 'two'});
    await new Promise(r => setTimeout(r, 200));
    assert.equal(calls, 1);
    assert.equal(studio.blocked, true);
    assert.match(studio.blockReason, /크레딧/);
    assert.equal(studio.jobs().filter(j => j.status === 'paused').length, 1);
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});

test('MD 배치가 순서대로 생성된다', async () => {
  const order = [];
  const {root, studio} = setup(async (_u, req) => { order.push(JSON.parse(req.body).prompt); return ok(); });
  try {
    const md = '### 1. 첫째\nfirst prompt\n\n### 2. 둘째\nsecond prompt\n';
    const batch = importMarkdown(studio, {name: 'a.md', text: md, settings: validate({})});
    startImport(studio, batch.id);
    await idle(studio);
    assert.deepEqual(order, ['first prompt', 'second prompt']);
    assert.equal(listImports(studio)[0].counts.completed, 2);
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});

test('Costs API 합계와 페이지 이어받기', async () => {
  const pages = [{data: [{results: [{amount: {value: 1.25}}]}], has_more: true, next_page: 'p2'}, {data: [{results: [{amount: {value: 0.5}}, {amount: {value: 0.25}}]}], has_more: false}];
  let i = 0;
  const total = await organizationCosts({adminKey: 'sk-admin-x', since: new Date().toISOString(), fetcher: async () => new Response(JSON.stringify(pages[i++]))});
  assert.equal(total, 2);
});
