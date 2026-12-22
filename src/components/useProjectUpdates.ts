'use client';

import {createContext, useContext, useEffect, useEffectEvent, useRef, useState} from 'react';

type ProjectUpdates = {
  projectId:string;
  revision:number;
  mode:'connecting'|'streaming'|'polling';
  refresh:()=>void;
};
export const ProjectUpdateContext=createContext<ProjectUpdates|null>(null);

// A busy project can produce several signals before one read finishes. Keep
// that result and schedule one catch-up read. Only a context change (e.g. a
// new search or a different room) invalidates the request in flight.
export function useLiveRead(scope:string,revision:number,read:(current:()=>boolean,initial:boolean)=>Promise<void>,delay=0) {
  const run=useEffectEvent(read);
  const request=useRef<()=>void>(()=>{});
  const previous=useRef(revision);
  useEffect(()=>{
    let active=true,reading=false,again=false,initial=true;
    const current=()=>active;
    async function load(){
      if(reading){again=true;return;}
      reading=true;
      try {
        do {
          again=false;
          await run(current,initial);
          initial=false;
        } while(active&&again);
      } finally {reading=false;}
    }
    const start=()=>{
      request.current=()=>void load();
      void load();
    };
    const timer=delay?window.setTimeout(start,delay):undefined;
    if(!delay)start();
    return ()=>{active=false;request.current=()=>{};window.clearTimeout(timer);};
  },[scope,delay]);
  useEffect(()=>{
    if(previous.current!==revision){previous.current=revision;request.current();}
  },[revision]);
}

// Events are invalidations only. A reconnect, a restored tab and the periodic
// reconciliation all use the same authenticated read path.
export function useProjectUpdates(projectId:string,enabled=true):ProjectUpdates {
  const parent=useContext(ProjectUpdateContext);
  const shared=parent?.projectId===projectId;
  const [revision, setRevision] = useState(0);
  const [mode, setMode] = useState<'connecting'|'streaming'|'polling'>('connecting');
  const request=useRef<()=>void>(()=>{});
  useEffect(() => {
    if(!enabled||shared||!projectId)return;
    let stream:EventSource|undefined;
    let update:number|undefined;
    let timer:number|undefined,warning:number|undefined;
    let lastRead=Date.now(),lastAttempt=0;
    const refresh = () => {
      if (update!==undefined) return;
      update=window.setTimeout(()=>{
        update=undefined;
        lastRead=Date.now();
        setRevision(old=>old+1);
      },60);
    };
    const stop = () => {
      stream?.close();
      stream=undefined;
      window.clearTimeout(update);
      update=undefined;
      window.clearInterval(timer);
      window.clearTimeout(warning);
      warning=undefined;
    };
    request.current=refresh;
    function connect() {
      stop();
      if (document.hidden) return;
      if(lastAttempt)refresh();
      lastAttempt=Date.now();
      setMode('connecting');
      if (typeof EventSource==='function') {
        const source=new EventSource(`/api/admin/projects/${projectId}/live`);
        stream=source;
        source.onmessage=()=>{
          if (stream!==source) return;
          window.clearTimeout(warning);warning=undefined;
          setMode('streaming');
          refresh();
        };
        source.onerror=()=>{
          if(stream!==source)return;
          // EventSource reconnects on each normal 55-second renewal. Keep
          // polling underneath, but only interrupt the UI for a real outage.
          if(source.readyState===2)setMode('polling');
          else warning??=window.setTimeout(()=>{
            warning=undefined;
            if(stream===source&&source.readyState!==1)setMode('polling');
          },4000);
        };
      } else setMode('polling');
      timer=window.setInterval(()=>{
        if (stream?.readyState===2 && Date.now()-lastAttempt>=10000) { connect(); return; }
        if (Date.now()-lastRead>=(stream?.readyState===1?15000:900))refresh();
      },500);
    }
    connect();
    document.addEventListener('visibilitychange',connect);
    window.addEventListener('online',connect);
    return ()=>{
      stop();
      request.current=()=>{};
      document.removeEventListener('visibilitychange',connect);
      window.removeEventListener('online',connect);
    };
  },[projectId,enabled,shared]);
  return shared?parent:{projectId,revision,mode,refresh:()=>request.current()};
}
