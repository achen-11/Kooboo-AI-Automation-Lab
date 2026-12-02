import { createServer } from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { AutomationStore } from './store.js';
import type { Vault } from '../lib/vault.js';
import type { UsageObservation, UsageStage } from '../../shared/billing.js';
import { resolveEvaluationModel } from '../../shared/automation.js';
import { geminiBaseUrl } from './agy-client.js';
import { ModelBudgetExceeded, RequestBudget, type RequestBudgetPolicy } from './request-budget.js';
import { optimizationBudgetReason } from './optimization.js';
import { setTimeout as delay } from 'node:timers/promises';

class ClientDisconnectedBeforeSlot extends Error {}

function maskSensitive(rawDetail: string, secrets: string[]): string {
  let clean = rawDetail;
  for (const secret of secrets) {
    if (secret) clean = clean.replaceAll(secret, '[已隐藏]');
  }
  return clean
    .replace(/Bearer\s+\S+/gi, 'Bearer [已隐藏]')
    .replace(/(x-goog-api-key['":\s]+)[^\s"',;}]+/gi, '$1[已隐藏]')
    .trim()
    .slice(0, 200);
}

/** Per-run loopback relay: SSE bytes pass through unchanged. Only usage is retained. */
export async function usageCapture(taskId:string,stage:UsageStage,store:AutomationStore,vault:Vault,signal:AbortSignal,policy?:RequestBudgetPolicy){
  const runtime=vault.get(),settings=vault.automation();
  const frozen=store.task(taskId)?.model;
  const resolved=resolveEvaluationModel(settings,runtime.model.endpoint,frozen);
  const budget=policy?new RequestBudget(store.db,policy):undefined,limitController=new AbortController();
  const runSignal=AbortSignal.any([signal,limitController.signal]);
  let requests=0,requestError:Error|undefined;

  if(resolved.backend==='agy'&&resolved.authMode==='oauth'){
    const endpoint='agy://oauth';
    return {
      signal:runSignal,
      get error(){return limitController.signal.reason as ModelBudgetExceeded|undefined||requestError;},
      env:{} as Record<string,string>,
      fallback(raw:Record<string,unknown>,startedAt:number){
        const observation:UsageObservation={id:randomUUID(),source:'agy',stage,model:resolved.name,endpoint,startedAt,endedAt:Date.now(),status:'completed',basis:'sdk-turn',raw};
        store.db.transaction(()=>{
          store.usage.record(taskId,observation,null);
          if(budget)budget.recordDirectTurn(observation.id,raw);
        });
        if(budget){
          const state=budget.state(),task=store.task(taskId),cost=task?optimizationBudgetReason(task,store):'';
          if(cost||state.requests>budget.policy.maxRequests||state.spent>budget.policy.maxTokens){
            const reason=new ModelBudgetExceeded(cost||(state.requests>budget.policy.maxRequests?'本次 Agent 已达到模型请求次数上限。':'累计模型 token 已达到预算上限。'));
            requestError??=reason;
            limitController.abort(reason);
          }
        }
      },
      async close(){},
    };
  }

  const isGemini=resolved.backend==='agy';
  const endpoint=isGemini
    ?geminiBaseUrl(resolved.endpoint)
    :resolved.endpoint.replace(/\/(?:responses|chat\/completions)\/?$/,'').replace(/\/$/,'');
  const upstreamApiKey=isGemini?(runtime.agyAuth?.geminiApiKey||''):runtime.model.apiKey;
  if(isGemini&&!upstreamApiKey.trim())throw new Error('已选择 Gemini API Key 认证模式，但尚未配置 Gemini API Key');
  const source=isGemini?'agy':'codex';
  const maxRequestBytes=(stage==='followup'?32:128)*1024*1024;
  const token=randomUUID()+randomUUID(),active=new Set<Promise<void>>(),controllers=new Set<AbortController>();
  const closeController=new AbortController(),queueSignal=AbortSignal.any([runSignal,closeController.signal]);
  const maxConcurrent=budget?(policy?.maxConcurrent??1):0,maxQueue=Math.max(32,maxConcurrent*8);
  let inFlight=0;
  const slotWaiters:Array<{grant:()=>boolean}>=[];
  const acquireSlot=(res:import('node:http').ServerResponse):Promise<boolean>=>{
    if(!budget)return Promise.resolve(false);
    if(res.destroyed||res.writableEnded)return Promise.reject(new ClientDisconnectedBeforeSlot());
    if(queueSignal.aborted)return Promise.reject(queueSignal.reason);
    if(inFlight<maxConcurrent&&slotWaiters.length===0){inFlight++;return Promise.resolve(true);}
    if(slotWaiters.length>=maxQueue)return Promise.reject(new ModelBudgetExceeded('同一预算并发排队请求过多，请稍后重试。'));
    return new Promise<boolean>((resolve,reject)=>{
      let settled=false;
      const onAbort=()=>{if(settled)return;settled=true;cleanup();reject(queueSignal.reason);};
      const onClose=()=>{if(settled||res.writableEnded)return;settled=true;cleanup();reject(new ClientDisconnectedBeforeSlot());};
      const cleanup=()=>{
        queueSignal.removeEventListener('abort',onAbort);
        res.off('close',onClose);
        const idx=slotWaiters.indexOf(waiter);
        if(idx!==-1)slotWaiters.splice(idx,1);
      };
      const waiter={grant:()=>{
        if(settled||res.destroyed||res.writableEnded||queueSignal.aborted)return false;
        settled=true;cleanup();resolve(true);return true;
      }};
      queueSignal.addEventListener('abort',onAbort,{once:true});
      res.on('close',onClose);
      slotWaiters.push(waiter);
    });
  };
  const releaseSlot=()=>{
    while(slotWaiters.length){const next=slotWaiters.shift()!;if(next.grant())return;}
    inFlight=Math.max(0,inFlight-1);
  };
  const server=createServer((req,res)=>{
    const work=(async()=>{
      const authHeader=isGemini?String(req.headers['x-goog-api-key']||''):String(req.headers.authorization||'');
      const expectedHeader=isGemini?token:('Bearer '+token);
      const a=Buffer.from(authHeader),b=Buffer.from(expectedHeader);
      if(a.length!==b.length||!timingSafeEqual(a,b)){res.writeHead(401).end();return;}
      let parsedUrl:URL;
      try{parsedUrl=new URL(req.url||'','http://127.0.0.1');}catch{res.writeHead(400).end();return;}
      const forwardPath=parsedUrl.pathname+parsedUrl.search;
      const validRoute=isGemini
        ?(req.method==='POST'&&parsedUrl.pathname.startsWith('/v1beta/'))
        :(req.method==='POST'&&['/responses','/responses/compact'].includes(parsedUrl.pathname)&&parsedUrl.search==='');
      if(!validRoute){res.writeHead(404).end();return;}
      const tooLarge=()=>{res.writeHead(413,{'content-type':'application/json'}).end(JSON.stringify({error:{code:'automation_request_too_large',message:`Model request exceeds the local ${maxRequestBytes/1024/1024} MiB image-context limit; restart the evaluation session and reuse saved evidence.`}}));};
      if(Number(req.headers['content-length'])>maxRequestBytes){tooLarge();req.resume();return;}
      const chunks:Buffer[]=[];let bytes=0;
      for await(const part of req){bytes+=part.length;if(bytes>maxRequestBytes){tooLarge();return;}chunks.push(part);}
      let body:Buffer=Buffer.concat(chunks,bytes);
      let model=resolved.name;
      try{
        const parsed=JSON.parse(body.toString());
        if(isGemini){
          const urlModel=/\/models\/([^/:?]+)/.exec(parsedUrl.pathname)?.[1];
          model=urlModel||model;
        }else{
          if(parsed.model!==undefined&&typeof parsed.model!=='string')throw new Error('Invalid model');
          model=parsed.model||model;
        }
      }catch{res.writeHead(400).end();return;}
      const isGeminiCountTokens=isGemini&&/^\/v1beta\/models\/[^/]+:countTokens$/.test(parsedUrl.pathname);
      if(isGeminiCountTokens){
        const ctController=new AbortController();controllers.add(ctController);
        const onCtClose=()=>{if(!res.writableEnded)ctController.abort(new Error('SDK connection closed'));};
        res.on('close',onCtClose);
        try{
          const upstream=await fetch(endpoint+forwardPath,{method:'POST',headers:{'Content-Type':'application/json',Accept:req.headers.accept||'application/json','x-goog-api-key':upstreamApiKey},body:new Uint8Array(body),signal:AbortSignal.any([runSignal,ctController.signal]),redirect:'error'});
          const payload=Buffer.from(await upstream.arrayBuffer());
          if(!res.destroyed){res.writeHead(upstream.status,{'content-type':upstream.headers.get('content-type')||'application/json','cache-control':'no-store'});res.end(payload);}
        }catch{
          if(!res.headersSent&&!res.destroyed)res.writeHead(502,{'content-type':'application/json'});
          if(!res.destroyed)res.end(JSON.stringify({error:{message:'countTokens 上游连接失败'}}));
        }finally{res.off('close',onCtClose);controllers.delete(ctController);}
        return;
      }
      let slotAcquired=false;
      try{
      try{slotAcquired=await acquireSlot(res);}catch(error){
        if(error instanceof ClientDisconnectedBeforeSlot)return;
        if(closeController.signal.aborted&&!runSignal.aborted){if(!res.headersSent&&!res.destroyed)res.writeHead(503).end();return;}
        const reason=requestError||(error instanceof ModelBudgetExceeded?error:new ModelBudgetExceeded(error instanceof Error?error.message:'模型预算不可用'));
        if(!res.headersSent&&!res.destroyed)res.writeHead(429,{'content-type':'application/json'}).end(JSON.stringify({error:{code:'automation_budget_exceeded',message:reason.message}}));
        limitController.abort(reason);return;
      }
      let observation:UsageObservation={id:randomUUID(),source,stage,model,endpoint,startedAt:Date.now(),endedAt:Date.now(),status:'unknown',basis:'request',raw:null};
      let price=isGemini?null:store.usage.price(endpoint,model,observation.startedAt);
      try{
        runSignal.throwIfAborted();
        if(requestError)throw requestError;
        const task=store.task(taskId),cost=task?optimizationBudgetReason(task,store):'';
        if(cost)throw new ModelBudgetExceeded(cost);
        store.db.transaction(()=>{if(budget){
          if(!isGemini&&parsedUrl.pathname==='/responses/compact'){const parsed=JSON.parse(body.toString());parsed.__compact=true;body=Buffer.from(JSON.stringify(parsed));}
          body=budget.reserve(observation.id,body,isGemini?'gemini':'responses');
        }store.usage.record(taskId,observation,price);});
      }catch(error){
        const reason=requestError||(error instanceof ModelBudgetExceeded?error:new ModelBudgetExceeded(error instanceof Error?error.message:'模型预算不可用'));
        res.writeHead(429,{'content-type':'application/json'}).end(JSON.stringify({error:{code:'automation_budget_exceeded',message:reason.message}}));
        limitController.abort(reason);return;
      }
      requests++;
      const controller=new AbortController();controllers.add(controller);const combined=AbortSignal.any([runSignal,controller.signal]);
      const disconnected=()=>controller.abort(new Error('SDK connection closed'));res.on('close',disconnected);
      let pending='',streaming=false,responseCompleted=false;
      const observe=(json:string)=>{
        try{
          const item=JSON.parse(json);
          if(isGemini){
            if(typeof item.modelVersion==='string')observation.responseModel=item.modelVersion;
            if(typeof item.responseId==='string')observation.responseId=item.responseId;
            if(item.error)observation.status='failed';
            if(item.usageMetadata&&typeof item.usageMetadata==='object')observation.raw=item.usageMetadata;
            return;
          }
          if(typeof item.response?.model==='string')observation.responseModel=item.response.model;
          if(typeof item.response?.id==='string')observation.responseId=item.response.id;
          if(item.type==='response.failed'||item.type==='error'||item.response?.status==='failed')observation.status='failed';
          if(item.type==='response.completed'&&item.response?.status!=='failed')responseCompleted=true;
          const usage=item.response?.usage||item.usage;
          if(usage&&typeof usage==='object')observation.raw=usage;
        }catch{}
      };
      try{
        let upstream:Response,reader:ReadableStreamDefaultReader<Uint8Array>|undefined,first:ReadableStreamReadResult<Uint8Array>|undefined;
        for(let attempt=0;;attempt++){
          try{
            const upstreamHeaders:Record<string,string>={
              'Content-Type':'application/json',
              Accept:req.headers.accept||'text/event-stream',
              ...(isGemini?{'x-goog-api-key':upstreamApiKey}:{Authorization:'Bearer '+upstreamApiKey}),
            };
            upstream=await fetch(endpoint+forwardPath,{method:'POST',headers:upstreamHeaders,body:new Uint8Array(body),signal:combined,redirect:'error'});
            if(['evaluation','planning','followup'].includes(stage)&&upstream.ok&&upstream.body){reader=upstream.body.getReader();first=await reader.read();}
            break;
          }catch(error){
            const code=(error as {cause?:{code?:unknown}})?.cause?.code;
            // Only retry independent read-only evaluation/planning/followup before any response
            // bytes reach the SDK. Never replay a partial stream or an action.
            if(!['evaluation','planning','followup'].includes(stage)||attempt>=2||combined.aborted||!['UND_ERR_SOCKET','UND_ERR_CONNECT_TIMEOUT','ECONNRESET','ETIMEDOUT'].includes(String(code)))throw error;
            await reader?.cancel().catch(()=>{});reader=undefined;first=undefined;
            observation.status='failed';observation.endedAt=Date.now();observation.note=`模型连接在首段响应前断开（${code}）；保留未知用量，有限重试 ${attempt+1}/2。`;
            budget?.complete(observation.id,null);store.usage.complete(taskId,observation,price);
            store.event(taskId,observation.note);
            await delay(300,undefined,{signal:combined});
            const next:UsageObservation={id:randomUUID(),source,stage,model,endpoint,startedAt:Date.now(),endedAt:Date.now(),status:'unknown',basis:'request',raw:null},nextPrice=isGemini?null:store.usage.price(endpoint,model,next.startedAt);
            try{runSignal.throwIfAborted();const task=store.task(taskId),cost=task?optimizationBudgetReason(task,store):'';if(cost)throw new ModelBudgetExceeded(cost);store.db.transaction(()=>{if(budget)body=budget.reserve(next.id,body,isGemini?'gemini':'responses');store.usage.record(taskId,next,nextPrice);});}
            catch(reason){requestError=reason instanceof Error?reason:new Error('评测重试预算不可用');limitController.abort(requestError);throw reason;}
            observation=next;price=nextPrice;requests++;
          }
        }
        streaming=Boolean(upstream.headers.get('content-type')?.includes('text/event-stream'));
        const baseHttpError=!upstream.ok?new Error(upstream.status===402?'模型服务拒绝请求（HTTP 402）；请检查模型账户余额、额度及服务配置后恢复。':`模型服务返回 HTTP ${upstream.status}；请在模型服务恢复后重试。`):undefined;
        if(baseHttpError){requestError??=baseHttpError;observation.note=baseHttpError.message;}
        res.writeHead(upstream.status,{'content-type':upstream.headers.get('content-type')||'application/json','cache-control':'no-store'});
        if(upstream.body){const decoder=new TextDecoder(),bodyReader=reader||upstream.body.getReader();while(true){const next=first||await bodyReader.read();first=undefined;if(next.done)break;const chunk=next.value;
          if(!res.destroyed)res.write(chunk);
          pending+=decoder.decode(chunk,{stream:true});
          if(pending.length>8*1024*1024)pending=pending.slice(-1024*1024);
          if(streaming){
            let match:RegExpExecArray|null;while((match=/\r?\n\r?\n/.exec(pending))){const event=pending.slice(0,match.index).replaceAll('\r','');pending=pending.slice(match.index+match[0].length);const data=event.split('\n').filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trimStart()).join('\n');observe(data);}
          }
          // Responses completion is the protocol boundary. The SDK may close
          // its HTTP body here while a provider keeps the SSE transport open.
          // Do not turn that normal close into a sticky error for the next turn.
          if(!isGemini&&responseCompleted){await bodyReader.cancel();break;}
        }pending+=decoder.decode();observe(pending);}
        if(baseHttpError){
          try{
            const parsed=JSON.parse(pending) as {error?:{message?:unknown};message?:unknown};
            const rawDetail=typeof parsed?.error?.message==='string'?parsed.error.message:typeof parsed?.message==='string'?parsed.message:'';
            const cleanDetail=maskSensitive(rawDetail,[upstreamApiKey]);
            if(cleanDetail){
              const withDetail=`${baseHttpError.message}（${cleanDetail}）`;
              baseHttpError.message=withDetail;
              observation.note=withDetail;
            }
          }catch{}
        }
        observation.status=upstream.ok&&observation.status!=='failed'?'completed':'failed';
      }catch(error){
        if(!isGemini&&responseCompleted&&observation.status!=='failed'){
          observation.status='completed';
        }else{
        observation.status='failed';
        const code=typeof (error as {cause?:{code?:unknown}})?.cause?.code==='string'?String((error as {cause:{code:string}}).cause.code):'';
        // Keep only machine codes; provider messages, URLs, headers and bodies can contain credentials.
        const safeCode=/^[A-Z][A-Z0-9_]{0,63}$/.test(code)?code:'';
        const reason=runSignal.aborted?'本轮已取消或达到活动时间上限':controller.signal.aborted?'SDK 已关闭模型连接':safeCode==='UND_ERR_CONNECT_TIMEOUT'?'连接模型服务超时':safeCode==='ENOTFOUND'?'模型域名解析失败':'模型上游连接失败';
        const failure=new Error(`${reason}${safeCode?'（'+safeCode+'）':''}；未返回的用量无法推断，预占保留。`);requestError??=failure;observation.note||=failure.message;
        if(!res.headersSent)res.writeHead(502,{'content-type':'application/json'});
        if(!res.destroyed){const value=JSON.stringify({error:{message:requestError.message}});res.write(streaming?'data: '+JSON.stringify({type:'error',message:requestError.message})+'\n\n':value);}
        }
      }
      finally{
        res.off('close',disconnected);controllers.delete(controller);observation.endedAt=Date.now();budget?.complete(observation.id,observation.raw);store.usage.complete(taskId,observation,price&&(!observation.responseModel||price.models.some(model=>model.toLowerCase()===observation.responseModel!.toLowerCase()))?price:null);if(!res.destroyed)res.end();
      }
      }finally{if(slotAcquired)releaseSlot();}
    })();active.add(work);void work.catch(()=>{if(!res.destroyed)res.destroy();}).finally(()=>active.delete(work));
  });
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const address=server.address();if(!address||typeof address==='string')throw new Error('Usage relay unavailable');
  const env:Record<string,string>=isGemini
    ?{AUTOMATION_GEMINI_BASE_URL:`http://127.0.0.1:${address.port}`,AUTOMATION_GEMINI_KEY:token}
    :{AUTOMATION_RESPONSES_URL:`http://127.0.0.1:${address.port}`,EVALUATOR_MODEL_KEY:token};
  return {
    signal:runSignal,
    get error(){return limitController.signal.reason as ModelBudgetExceeded|undefined||requestError;},
    env,
    fallback(raw:Record<string,unknown>,startedAt:number){if(!requests)store.usage.record(taskId,{id:randomUUID(),source,stage,model:resolved.name,endpoint,startedAt,endedAt:Date.now(),status:'completed',basis:'sdk-turn',raw});},
    async close(){closeController.abort(new Error('Relay closed'));for(const controller of controllers)controller.abort();server.closeAllConnections();await Promise.allSettled([...active]);await new Promise<void>(r=>server.close(()=>r()));},
  };
}
