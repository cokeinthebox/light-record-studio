import fs from 'node:fs';import path from 'node:path';import crypto from 'node:crypto';
const base=root=>path.join(root,'data/openai-image-studio-imports');
const read=(file,fallback)=>{try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch{return fallback;}};
function write(file,value){fs.mkdirSync(path.dirname(file),{recursive:true});const tmp=file+'.'+crypto.randomUUID()+'.tmp';fs.writeFileSync(tmp,JSON.stringify(value,null,2));fs.renameSync(tmp,file);}
const batches=root=>{const dir=path.join(base(root),'batches');return fs.existsSync(dir)?fs.readdirSync(dir).filter(n=>n.endsWith('.json')).map(n=>read(path.join(dir,n),null)).filter(Boolean).sort((a,b)=>a.createdAt.localeCompare(b.createdAt)):[];};
const save=(root,batch)=>write(path.join(base(root),'batches',batch.id+'.json'),batch);
export const importedPrompts=root=>read(path.join(base(root),'catalog.json'),[]);
export function parseMarkdown(text){
 if(typeof text!=='string'||Buffer.byteLength(text)>4*1024*1024)throw Error('MD 파일은 4MB 이하여야 합니다.');
 const lines=text.replace(/^\uFEFF/,'').replace(/\r\n/g,'\n').split('\n');const result=[];
 for(let i=0;i<lines.length;i++){
  const header=/^(#{2,4})\s+(?:Prompt\s*)?(\d+)[.\):]\s*(.*)$/i.exec(lines[i]);if(!header)continue;
  const content=[];for(i++;i<lines.length;i++){const next=/^(#{1,6})\s/.exec(lines[i]);if(next&&next[1].length<=header[1].length){i--;break;}content.push(lines[i]);}
  let prompt=content.join('\n').trim();const fenced=/^```(?:text|prompt|plaintext)?\s*\n([\s\S]*?)\n```$/i.exec(prompt);if(fenced)prompt=fenced[1].trim();
  result.push({sourceNumber:Number(header[2]),title:header[3].trim()||'프롬프트 '+header[2],prompt});
 }
 if(!result.length){for(const block of text.matchAll(/^```(?:text|prompt|plaintext)?\s*\r?\n([\s\S]*?)^```\s*$/gm))result.push({sourceNumber:result.length+1,title:'프롬프트 '+(result.length+1),prompt:block[1].trim()});}
 if(!result.length)throw Error('번호 제목(### 001. 제목) 또는 text 코드 블록의 프롬프트를 찾지 못했습니다.');
 if(result.length>1000)throw Error('한 파일에서 최대 1,000개의 프롬프트를 읽을 수 있습니다.');
 for(const item of result)if(!item.prompt||item.prompt.length>32000)throw Error(item.sourceNumber+'번 프롬프트는 1~32,000자로 작성하세요.');
 return result;
}
const equal=(a,b)=>Object.keys(b).every(key=>a?.[key]===b[key]);
const samePrompt=(a,b)=>a.replace(/\r\n/g,'\n').trim()===b.replace(/\r\n/g,'\n').trim();
export function importMarkdown(studio,{name,text,settings}){
 if(typeof name!=='string'||!/^.+\.(md|markdown)$/i.test(name))throw Error('MD 파일을 선택하세요.');
 const parsed=parseMarkdown(text),hash=crypto.createHash('sha256').update(text).digest('hex');
 const previous=batches(studio.root).find(b=>b.sha256===hash&&equal(b.settings,settings));if(previous)return {...summarize(previous,studio.jobs()),duplicate:true};
 const id=crypto.randomUUID(),filename=path.basename(name.replaceAll('\\','/')).replace(/[^\p{L}\p{N}_. -]/gu,'_').slice(0,100);
 const archived='references/openai-imports/'+id+'-'+filename;fs.mkdirSync(path.dirname(path.join(studio.root,archived)),{recursive:true});fs.writeFileSync(path.join(studio.root,archived),text,{flag:'wx'});
 const registry=importedPrompts(studio.root);let nextId=Math.max(0,...studio.prompts.map(p=>p.id));
 const items=parsed.map(item=>{let known=studio.prompts.find(p=>samePrompt(p.prompt,item.prompt));if(!known){known={id:++nextId,title:item.title,prompt:item.prompt,sourceNumber:item.sourceNumber,sourceFile:archived,sourceName:filename};registry.push(known);studio.prompts.push(known);}return {...item,catalogId:known.id};});
 write(path.join(base(studio.root),'catalog.json'),registry);const batch={id,name:filename,sourceFile:archived,sha256:hash,createdAt:new Date().toISOString(),settings,items,startRequested:false};save(studio.root,batch);return summarize(batch,studio.jobs());
}
function summarize(batch,jobs){
 const byId=new Map(jobs.map(j=>[j.id,j]));const counts={total:batch.items.length,completed:0,failed:0,unknown:0,queued:0,running:0,paused:0,cancelled:0,skipped:0,pending:0};
 const items=batch.items.map(item=>{const job=byId.get(item.jobId);let status;
  if(item.disposition==='existing'){counts.skipped++;status='skipped';}
  else if(item.disposition==='cancelled'){counts.cancelled++;status='cancelled';}
  else if(job){status=job.status;if(counts[status]!==undefined)counts[status]++;else counts.unknown++;}
  else{status='pending';counts.pending++;}
  return {...item,status,personNumber:job?.personNumber||null,previousStatus:item.disposition==='existing'?job?.status:undefined,error:job?.error,preview:job?.localPreviewPath};
 });
 let phase=counts.running?'running':counts.queued?'queued':counts.paused||batch.paused?'paused':counts.pending?(batch.startRequested?'waiting':'ready'):counts.unknown?'attention':counts.failed?'finished_with_errors':batch.cancelled||counts.cancelled?'cancelled':'completed';
 return {...batch,items,counts,phase};
}
export function listImports(studio){const jobs=studio.jobs();return batches(studio.root).map(b=>summarize(b,jobs)).reverse();}
export function startImport(studio,id){const batch=batches(studio.root).find(b=>b.id===id);if(!batch)throw Error('가져온 파일을 찾을 수 없습니다.');studio.releaseIdleBlock();if(studio.blocked)throw Error('앞서 멈춘 대기 작업이 있습니다. 위쪽 ▶ 버튼으로 재개하거나 대기를 모두 취소한 뒤 시작하세요.');batch.startRequested=true;batch.paused=false;batch.cancelled=false;save(studio.root,batch);feedImports(studio);setImmediate(()=>studio.pump());return summarize(read(path.join(base(studio.root),'batches',id+'.json'),batch),studio.jobs());}
// Puts the unfinished prompts of a batch back in line: cancelled ones, or with retry the ones that failed or got no answer.
export function continueImport(studio,id,{retry=false}={}){
 const batch=batches(studio.root).find(b=>b.id===id);if(!batch)throw Error('가져온 파일을 찾을 수 없습니다.');
 studio.releaseIdleBlock();if(studio.blocked)throw Error('앞서 멈춘 대기 작업이 있습니다. 위쪽 ▶ 버튼으로 재개하거나 대기를 모두 취소한 뒤 시작하세요.');
 const byId=new Map(studio.jobs().map(j=>[j.id,j]));let count=0;
 for(const item of batch.items){const status=item.disposition==='new'?byId.get(item.jobId)?.status:item.disposition;
  if(!(retry?item.disposition==='new'&&['failed','unknown'].includes(status):status==='cancelled'))continue;
  delete item.jobId;delete item.disposition;if(retry)item.retry=true;count++;
 }
 if(!count)throw Error(retry?'다시 생성할 항목이 없습니다.':'이어서 만들 항목이 없습니다.');
 save(studio.root,batch);return startImport(studio,id);
}
export function feedImports(studio){
 if(studio.blocked)return;const jobs=studio.jobs();let slots=Math.max(0,100-jobs.filter(j=>j.status==='queued').length);
 for(const batch of batches(studio.root).filter(b=>b.startRequested&&!b.cancelled)){
  let changed=false;
  for(const item of batch.items){if(item.jobId||item.disposition)continue;
   const existing=!item.retry&&jobs.find(j=>j.status!=='cancelled'&&samePrompt(j.prompt,item.prompt)&&equal(j.settings,batch.settings));
   if(existing){item.jobId=existing.id;item.disposition='existing';changed=true;continue;}
   if(!slots)break;
   const job=studio.enqueue({...batch.settings,promptId:item.catalogId,importBatchId:batch.id,allowDuplicate:item.retry});item.jobId=job.id;item.disposition='new';delete item.retry;jobs.push(job);slots--;changed=true;
  }
  if(batch.items.every(i=>i.jobId||i.disposition)){batch.startRequested=false;changed=true;}
  if(changed)save(studio.root,batch);
 }
}
// Started or interrupted batches that still have prompts not yet sent to the queue.
const held=batch=>!batch.cancelled&&(batch.startRequested||batch.paused);
const pendingItems=batch=>batch.items.filter(i=>!i.jobId&&!i.disposition).length;
export const heldPrompts=studio=>batches(studio.root).filter(held).reduce((n,b)=>n+pendingItems(b),0);
export function cancelHeldImports(studio){let n=0;for(const batch of batches(studio.root).filter(held)){n+=pendingItems(batch);cancelImport(studio,batch.id);}return n;}
export function recoverImports(studio){for(const batch of batches(studio.root)){if(batch.startRequested){batch.startRequested=false;batch.paused=true;save(studio.root,batch);}}}
export function resumeImports(studio){for(const batch of batches(studio.root)){if(batch.paused&&!batch.cancelled){batch.paused=false;batch.startRequested=true;save(studio.root,batch);}}}
export function cancelImport(studio,id){const batch=batches(studio.root).find(b=>b.id===id);if(!batch)throw Error('가져온 파일을 찾을 수 없습니다.');const jobs=studio.jobs();for(const item of batch.items){if(!item.jobId){item.disposition='cancelled';continue;}const job=jobs.find(j=>j.id===item.jobId);if(item.disposition==='new'&&job&&['queued','paused'].includes(job.status))studio.cancel(job.id);}batch.startRequested=false;batch.paused=false;batch.cancelled=true;save(studio.root,batch);studio.releaseIdleBlock();return summarize(batch,studio.jobs());}
