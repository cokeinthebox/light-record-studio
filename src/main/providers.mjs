// Model catalog and request adapters for every image provider the studio can call.
// Model ids: OpenAI ids are bare ("gpt-image-2.6-sunburst"); others carry a prefix ("google:…", "fal:…").
export const OPENAI_API = 'https://api.openai.com/v1';
export const GEMINI_API = 'https://generativelanguage.googleapis.com/v1beta';
export const GEMINI_REVISION = '2026-05-20';
export const FAL_RUN = 'https://fal.run';
export const FAL_PLATFORM = 'https://api.fal.ai/v1';

export const PROVIDERS = {
  openai: {label: 'OpenAI', short: 'OpenAI'},
  google: {label: 'Google Gemini', short: 'Google'},
  fal: {label: 'fal.ai', short: 'fal'},
};

// GPT Image family. Dated snapshots ("…-2026-09-08") are left out; /v1/models decides which of these the key can use.
export const OPENAI_INFO = {
  'gpt-image-2.6-sunburst': ['GPT Image 2.6 Sunburst', '정밀한 디테일 · 편집'],
  'gpt-image-2.6-flare': ['GPT Image 2.6 Flare', '빠른 반복 · 시안'],
  'gpt-image-2.5-sunburst': ['GPT Image 2.5 Sunburst', '이전 세대 · 정밀'],
  'gpt-image-2.5-flare': ['GPT Image 2.5 Flare', '이전 세대 · 빠름'],
  'gpt-image-2': ['GPT Image 2', '기본 모델'],
};
export const OPENAI_DEFAULT = Object.keys(OPENAI_INFO);
export const OPENAI_PATTERN = /^gpt-image-\d+(?:\.\d+)?(?:-[a-z]+)?$/;

// Google Nano Banana models on the Gemini API. USD per output image by size (Gemini API pricing, 2026-12).
export const GEMINI_MODELS = {
  'gemini-nano-banana-2.1': {label: 'Nano Banana 2.1', desc: 'Google 최신 · 추천', sizes: {'1K': 0.0336, '2K': 0.0504, '4K': 0.113}},
  'gemini-3.1-flash-image': {label: 'Nano Banana 2', desc: 'Google · 안정 버전', sizes: {'1K': 0.067, '2K': 0.101, '4K': 0.151}},
  'gemini-3.1-flash-lite-image': {label: 'Nano Banana 2 Lite', desc: 'Google · 가장 저렴', sizes: {'1K': 0.0336}},
  'gemini-3-pro-image': {label: 'Nano Banana Pro', desc: 'Google · 최고 품질', sizes: {'1K': 0.134, '2K': 0.134, '4K': 0.24}},
};

// Added automatically the first time a fal key is connected.
export const FAL_SUGGESTED = ['fal-ai/nano-banana-2', 'bytedance/seedream/v5.5/text-to-image', 'fal-ai/flux-2-pro', 'alibaba/qwen-image-3/text-to-image'];

export const providerOf = model => /^google:/.test(model) ? 'google' : /^fal:/.test(model) ? 'fal' : 'openai';
export const bareModel = model => String(model).replace(/^(google|fal):/, '');
export const modelSlug = model => String(model).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

// Which composer options a model understands. Options it does not take are dropped before the request.
export function capsOf(model, falInfo) {
  const provider = providerOf(model);
  if (provider === 'openai') return {quality: 'openai', complexity: /^gpt-image-2\.6/.test(model), background: true, formats: ['png', 'webp', 'jpeg']};
  if (provider === 'google') return {quality: 'resolution', complexity: false, background: false, formats: ['png', 'jpeg']};
  return {quality: null, complexity: false, background: false, formats: falInfo?.formats?.filter(f => ['png', 'webp', 'jpeg'].includes(f)) || []};
}

const ASPECT = {'1024x1536': '2:3', '1024x1024': '1:1', '1536x1024': '3:2'};
export function geminiResolution(model, quality) {
  const info = GEMINI_MODELS[bareModel(model)];
  const want = quality === 'high' ? '2K' : '1K';
  return info?.sizes[want] != null ? want : '1K';
}

export class HttpError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
export const redact = text => String(text || '').replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-***').replace(/AIza[0-9A-Za-z_-]{10,}/g, 'AIza***').slice(0, 300);

async function httpError(response) {
  const data = await response.json().catch(() => ({}));
  const err = data.error ?? data.detail ?? data;
  const code = String((typeof err === 'object' && (err.code || err.status || err.type)) || response.status);
  const message = typeof err === 'string' ? err
    : Array.isArray(err) ? err.map(d => d.msg || d.message).filter(Boolean).join('; ')
    : err?.message || '';
  return new HttpError(response.status, code, redact(message));
}

// Finds the first base64 image anywhere in a JSON response (Gemini's Interactions API nests it in steps).
function findImage(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 8) return null;
  if (node.output_image?.data) return {data: node.output_image.data, mime: node.output_image.mime_type || node.output_image.mimeType};
  if (typeof node.data === 'string' && (node.type === 'image' || (node.data.length > 200 && /^image\//.test(node.mime_type || node.mimeType || '')))) return {data: node.data, mime: node.mime_type || node.mimeType};
  if (node.inlineData?.data) return {data: node.inlineData.data, mime: node.inlineData.mimeType};
  for (const value of Array.isArray(node) ? node : Object.values(node)) { const hit = findImage(value, depth + 1); if (hit) return hit; }
  return null;
}

// ---------- adapters: each returns {bytes | url, mime, usage, costUsd, costPerMegapixel, requestId, actual} ----------
async function openaiGenerate({job, key, fetcher}) {
  const response = await fetcher(OPENAI_API + '/images/generations', {
    method: 'POST',
    headers: {Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', 'X-Client-Request-Id': job.id},
    body: JSON.stringify({...job.settings, prompt: job.prompt}),
    signal: AbortSignal.timeout(600000),
  });
  const requestId = response.headers.get('x-request-id');
  if (!response.ok) throw Object.assign(await httpError(response), {requestId});
  const data = await response.json();
  const item = data.data?.[0];
  if (!item?.b64_json) throw Error('이미지 데이터가 없는 응답입니다.');
  return {
    bytes: Buffer.from(item.b64_json, 'base64'), mime: 'image/' + (job.settings.output_format || 'png'), usage: data.usage || null, openaiUsage: true,
    requestId, url: item.url || null, revisedPrompt: item.revised_prompt || null, created: data.created,
    actual: {quality: data.quality ?? null, size: data.size ?? null, background: data.background ?? null, output_format: data.output_format ?? null},
  };
}

async function googleGenerate({job, key, fetcher}) {
  const model = bareModel(job.settings.model);
  const imageSize = geminiResolution(job.settings.model, job.settings.quality);
  const format = {type: 'image', mime_type: job.settings.output_format === 'jpeg' ? 'image/jpeg' : 'image/png', image_size: imageSize};
  if (ASPECT[job.settings.size]) format.aspect_ratio = ASPECT[job.settings.size];
  const response = await fetcher(GEMINI_API + '/interactions', {
    method: 'POST',
    headers: {'x-goog-api-key': key, 'Content-Type': 'application/json', 'Api-Revision': GEMINI_REVISION},
    body: JSON.stringify({model, input: job.prompt, response_format: format}),
    signal: AbortSignal.timeout(600000),
  });
  const requestId = response.headers.get('x-request-id') || response.headers.get('x-goog-request-id');
  if (!response.ok) throw Object.assign(await httpError(response), {requestId});
  const data = await response.json();
  const image = findImage(data);
  if (!image) throw Error('이미지 데이터가 없는 응답입니다.');
  return {
    bytes: Buffer.from(image.data, 'base64'), mime: image.mime || format.mime_type, requestId,
    usage: data.usage || data.usage_metadata || data.usageMetadata || data.interaction?.usage || null,
    costUsd: GEMINI_MODELS[model]?.sizes[imageSize] ?? null,
    actual: {size: format.aspect_ratio || 'auto', resolution: imageSize, output_format: format.mime_type.split('/')[1]},
  };
}

export function falInput(job, info) {
  const body = {prompt: job.prompt};
  const shape = {'1024x1536': 'portrait', '1024x1024': 'square', '1536x1024': 'landscape', auto: 'auto'}[job.settings.size] || 'portrait';
  if (info?.imageSizes?.length) {
    const prefs = {portrait: ['portrait_4_3', 'portrait_16_9'], square: ['square_hd', 'square'], landscape: ['landscape_4_3', 'landscape_16_9'], auto: ['auto_2K', 'auto']}[shape];
    const pick = prefs.find(v => info.imageSizes.includes(v)); if (pick) body.image_size = pick;
  } else if (info?.aspectRatios?.length) {
    const prefs = {portrait: ['2:3', '3:4', '9:16'], square: ['1:1'], landscape: ['3:2', '4:3', '16:9'], auto: ['auto']}[shape];
    const pick = prefs.find(v => info.aspectRatios.includes(v)); if (pick) body.aspect_ratio = pick;
  }
  if (info?.fields?.num_images) body.num_images = 1;
  if (info?.fields?.sync_mode) body.sync_mode = true;
  if (job.settings.output_format && info?.formats?.includes(job.settings.output_format)) body.output_format = job.settings.output_format;
  return body;
}

async function falGenerate({job, key, fetcher, falInfo}) {
  const endpoint = bareModel(job.settings.model);
  const info = falInfo(job.settings.model);
  const response = await fetcher(FAL_RUN + '/' + endpoint, {
    method: 'POST',
    headers: {Authorization: 'Key ' + key, 'Content-Type': 'application/json'},
    body: JSON.stringify(falInput(job, info)),
    signal: AbortSignal.timeout(600000),
  });
  const requestId = response.headers.get('x-fal-request-id');
  if (!response.ok) throw Object.assign(await httpError(response), {requestId});
  const data = await response.json();
  const image = data.images?.[0] || data.image;
  if (!image?.url) throw Error('이미지 데이터가 없는 응답입니다.');
  const units = Number(response.headers.get('x-fal-billable-units'));
  const price = info?.price;
  let costUsd = null, costPerMegapixel = null;
  if (price?.unit_price != null && /usd/i.test(price.currency || 'USD')) {
    if (Number.isFinite(units) && units > 0) costUsd = units * price.unit_price;
    else if (/image/i.test(price.unit)) costUsd = price.unit_price;
    else if (/megapixel/i.test(price.unit)) costPerMegapixel = price.unit_price;
  }
  const dataUri = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(image.url);
  return {
    bytes: dataUri ? Buffer.from(dataUri[3], dataUri[2] ? 'base64' : 'utf8') : null,
    url: dataUri ? null : image.url, mime: image.content_type || dataUri?.[1] || null, requestId,
    usage: Number.isFinite(units) && units > 0 ? {billable_units: units, unit: price?.unit || null} : null,
    costUsd, costPerMegapixel, actual: {seed: data.seed ?? null},
  };
}

export const ADAPTERS = {openai: openaiGenerate, google: googleGenerate, fal: falGenerate};

// ---------- fal.ai Platform API: search, schema, pricing ----------
const resolveRef = (schema, doc) => { let s = schema, guard = 0; while (s?.$ref && guard++ < 10) s = s.$ref.replace(/^#\//, '').split('/').reduce((o, k) => o?.[k], doc); return s || {}; };
function collectEnums(schema, doc, depth = 0) {
  const s = resolveRef(schema, doc);
  if (depth > 6) return [];
  const out = [...(s.enum || [])];
  for (const sub of [...(s.anyOf || []), ...(s.oneOf || []), ...(s.allOf || [])]) out.push(...collectEnums(sub, doc, depth + 1));
  return [...new Set(out.filter(v => typeof v === 'string'))];
}
export function falSchemaInfo(openapi) {
  let input = null;
  for (const ops of Object.values(openapi?.paths || {})) {
    const schema = ops?.post?.requestBody?.content?.['application/json']?.schema;
    if (schema) { input = resolveRef(schema, openapi); if (input.properties?.prompt) break; }
  }
  if (!input?.properties) {
    const comps = openapi?.components?.schemas || {};
    const name = Object.keys(comps).find(k => /input$/i.test(k) && comps[k].properties?.prompt);
    input = name ? comps[name] : {properties: {}};
  }
  const props = input.properties || {};
  return {
    imageSizes: props.image_size ? collectEnums(props.image_size, openapi) : [],
    aspectRatios: props.aspect_ratio ? collectEnums(props.aspect_ratio, openapi) : [],
    formats: props.output_format ? collectEnums(props.output_format, openapi) : [],
    fields: {num_images: !!props.num_images, sync_mode: !!props.sync_mode},
    hasPrompt: !!props.prompt,
  };
}

const falHeaders = key => key ? {Authorization: 'Key ' + key} : {};
export async function falSearch({q, key, fetcher = fetch}) {
  const url = new URL(FAL_PLATFORM + '/models');
  url.searchParams.set('category', 'text-to-image');
  url.searchParams.set('status', 'active');
  url.searchParams.set('limit', '40');
  if (q) url.searchParams.set('q', q);
  const response = await fetcher(url, {headers: falHeaders(key), signal: AbortSignal.timeout(30000)});
  if (!response.ok) throw Error('fal 모델 검색 실패 (HTTP ' + response.status + ').');
  const data = await response.json();
  return (data.models || []).map(m => ({endpoint: m.endpoint_id, label: m.metadata?.display_name || m.endpoint_id, desc: String(m.metadata?.description || '').slice(0, 140)}));
}

export async function falPricing({endpoints, key, fetcher = fetch}) {
  const url = new URL(FAL_PLATFORM + '/models/pricing');
  url.searchParams.set('endpoint_id', endpoints.join(','));
  const response = await fetcher(url, {headers: falHeaders(key), signal: AbortSignal.timeout(30000)});
  if (response.status === 401 || response.status === 403) throw Error('fal API 키를 확인하세요.');
  if (!response.ok) throw Error('fal 가격 조회 실패 (HTTP ' + response.status + ').');
  const data = await response.json();
  return Object.fromEntries((data.prices || []).map(p => [p.endpoint_id, {unit_price: Number(p.unit_price), unit: p.unit, currency: p.currency}]));
}

export async function falModelInfo({endpoint, key, fetcher = fetch}) {
  const url = new URL(FAL_PLATFORM + '/models');
  url.searchParams.set('endpoint_id', endpoint);
  url.searchParams.set('expand', 'openapi-3.0');
  const response = await fetcher(url, {headers: falHeaders(key), signal: AbortSignal.timeout(30000)});
  if (!response.ok) throw Error('fal 모델 정보를 불러오지 못했습니다 (HTTP ' + response.status + ').');
  const model = (await response.json()).models?.[0];
  if (!model) throw Error('fal에서 ' + endpoint + ' 모델을 찾지 못했습니다.');
  const schema = falSchemaInfo(model.openapi);
  if (!schema.hasPrompt) throw Error('프롬프트를 받는 텍스트→이미지 모델만 추가할 수 있습니다.');
  const prices = key ? await falPricing({endpoints: [endpoint], key, fetcher}).catch(() => ({})) : {};
  return {
    id: 'fal:' + endpoint, endpoint, label: model.metadata?.display_name || endpoint,
    imageSizes: schema.imageSizes, aspectRatios: schema.aspectRatios, formats: schema.formats, fields: schema.fields,
    price: prices[endpoint] || null, addedAt: new Date().toISOString(),
  };
}
