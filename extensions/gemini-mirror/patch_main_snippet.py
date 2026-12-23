# Add to web/patch_main.py (anchor: createAgentStateSession / qda)
QDA_OLD = (
    'function qda(a,b,c,d){var f=new Sf,g=Gf(c),h="",k=new AbortController;'
    'pda(a,c,l=>{g=l;f.fire(l)},k,{...d,onSubscriberIdChanged:l=>{h=l;d?.onSubscriberIdChanged?.(l)}})'
    '.catch(l=>{k.signal.aborted||console.error("[createAgentStateSession] unexpected stream rejection:",String(l))});'
    'return{getState:()=>g,onDidChange:f.event,dispose:()=>{k.abort("disposed");f.dispose()},'
    'requestPageUpdate:async l=>b(kc(Ef.AgentStatePageUpdateRequestSchema,{conversationId:c,subscriberId:h,stepPageBounds:l}))}};'
)
QDA_NEW = (
    'function qda(a,b,c,d){var f=new Sf,g=Gf(c),r0=g,h="",k=new AbortController,'
    'H=window.__agyMirrorStateHook||(window.__agyMirrorStateHook={sessions:new Map,ext:new Map,pageMappers:new Map,proto:{kc,Ye,K,G,fca,Ef},'
    'merge(id,st){var fn=this.ext.get(id);if(typeof fn==="function")try{return fn(st,this.proto)||st}catch(e){console.warn("[agyMirrorHook]",e)}return st},'
    'mapPageBounds(id,bounds,raw){var fn=this.pageMappers&&this.pageMappers.get(id);if(typeof fn==="function")try{return fn(bounds,raw,this.proto)}catch(e){console.warn("[agyMirrorHook:page]",e)}return bounds},'
    'setPageMapper(id,fn){if(!this.pageMappers)this.pageMappers=new Map;fn?this.pageMappers.set(id,fn):this.pageMappers.delete(id)},'
    'refresh(id){var s=this.sessions.get(id);s&&s.reapply()},'
    'setMerger(id,fn){fn?this.ext.set(id,fn):this.ext.delete(id);this.refresh(id)}}),'
    'reapply=()=>{g=H.merge(c,r0);f.fire(g)};H.sessions.set(c,{reapply,getRaw:()=>r0});'
    'pda(a,c,l=>{r0=l;g=H.merge(c,l);f.fire(g)},k,{...d,onSubscriberIdChanged:l=>{h=l;d?.onSubscriberIdChanged?.(l)}})'
    '.catch(l=>{k.signal.aborted||console.error("[createAgentStateSession] unexpected stream rejection:",String(l))});'
    'return{getState:()=>g,onDidChange:f.event,dispose:()=>{H.sessions.get(c)?.reapply===reapply&&H.sessions.delete(c);k.abort("disposed");f.dispose()},'
    'requestPageUpdate:async l=>{var m=H.mapPageBounds?H.mapPageBounds(c,l,r0):l;if(m===null)return kc(Ef.AgentStatePageUpdateResponseSchema);'
    'return b(kc(Ef.AgentStatePageUpdateRequestSchema,{conversationId:c,subscriberId:h,stepPageBounds:m}))}}};'
)
content = must_replace(content, QDA_OLD, QDA_NEW, "mirror-state-hook (qda)")
