"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useV1Shell } from "../shell/V1ShellContext";
import {
  samples, calculate, initial, key, restore, remaining,
  type Deal, type Hub,
} from "./playground-mock-data";
import "./playground.css";

const days = [0,1,2,3];
const tabs = [0,1,2];
const darkQuery = "(prefers-color-scheme: dark)";

function subscribeToScheme(notify: () => void) {
  const query = window.matchMedia(darkQuery);
  query.addEventListener("change", notify);
  return () => query.removeEventListener("change", notify);
}

export default function PlaygroundClient() {
  const { userId, workspace } = useV1Shell();
  return <Studio key={userId + workspace.id} scope={userId + "/" + workspace.id} />;
}

function Studio({scope}: {scope:string}) {
  const { locale, theme, messages: { playground: m } } = useV1Shell();
  const systemDark = useSyncExternalStore(
    subscribeToScheme,
    () => window.matchMedia(darkQuery).matches,
    () => false
  );
  const [session,setSession] = useState<{state:Hub; hash:string; now:number}>();
  const [error,setError] = useState("");
  const [expanded, expand] = useState(-1);
  const [calc, toggleCalc] = useState(false);
  const [amount,setAmount] = useState("10000");
  const [rate,setRate] = useState("3");
  const [net,setNet] = useState(false);
  const [vat,setVat] = useState(1);
  const [mode, setMode] = useState("");
  const currentMode = mode || theme;
  const dark = currentMode === "dark" || (currentMode === "system" && systemDark);
  const [last, remember] = useState<{index:number; before:Deal; payment:number}>();
  const anchor = useRef<HTMLButtonElement>(null);
  const activeTab = useRef<HTMLButtonElement>(null);

  useEffect(()=>{
    let live = true;
    async function load() {
      let hash = "";
      let state = initial();
      try {
        hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",
          new TextEncoder().encode(scope)))).join(".");
        if (!live) return;
        const raw = localStorage.getItem(key);
        try { state = restore(raw,hash); }
        catch { setError(m.bad); }
      } catch { if (live) setError(m.local); }
      if (live) setSession({state,hash,now:Date.now()});
    }
    void load();
    return ()=>{live=false;};
  },[scope,m.bad,m.local]);

  useEffect(()=>{
    if (!session?.hash) return;
    try { localStorage.setItem(key, JSON.stringify({state:session.state,scope:session.hash})); }
    catch { queueMicrotask(()=>setError(m.local)); }
  },[session,m.local]);

  if (!session) return <p role="status">{m.loading}</p>;
  const s = session.state;
  const update = (patch:Partial<Hub>)=>setSession({...session,state:{...s,...patch}});
  const stages = m.stages.split(",");
  const labels = m.tabs.split(",");
  const money = (n:number|bigint)=>"฿"+(Number(n)/100).toLocaleString(locale,{
    minimumFractionDigits:Number(n)%100?2:0,maximumFractionDigits:2,
  });
  const dates = days.map(i=>new Date(session.now+i*86400000).toLocaleDateString(locale,{
    timeZone:"Asia/Bangkok",weekday:"short",day:"numeric",month:"short",
  }));
  const byDay = (day:number)=>days.filter(i=>(s.role!==0 || i!==3) &&
    (day===-1 || [[0,3],[0],[1],[2]][i].includes(day)));
  const visible = byDay(s.day);
  const rows = (tab:number)=>visible.filter(i=>{
    const d = s.deals[i];
    if(tab===2) return remaining(d)>0;
    return tab===1 ? d.waiting : !d.waiting && d.stage>0 && d.stage<5;
  });
  const shown = visible.filter(i=>rows(s.tab).includes(i) || expanded===i);
  const result = calculate(amount,rate,net,vat);
  const close = ()=>{
    const button = anchor.current;
    expand(-1);
    requestAnimationFrame(()=>(button?.isConnected?button:activeTab.current)?.focus());
  };
  function change(index:number, patch:Partial<Deal>, payment=0) {
    remember({index,before:s.deals[index],payment});
    update({deals:s.deals.map((d,i)=>i===index ? {...d,...patch} : d)});
  }
  function filter(patch:Partial<Hub>) {
    expand(-1);
    remember(undefined);
    update(patch);
  }
  const picker = (label:string,list:string[],value:number,select:(i:number)=>void)=>
    <select aria-label={label} value={value} onChange={e=>select(+e.target.value)}>
      {list.map((name,i)=><option key={name} value={i}>{name}</option>)}
    </select>;

  return <section data-v1-playground="" data-mode={mode} lang={locale}
    onKeyDown={e=>{
      if(e.key==="Escape" && expanded!==-1) { e.stopPropagation(); close(); }
    }}>
    <div className="rail">
      <span>{m.sample}</span>
      {picker(m.role,m.roles.split(","),s.role,role=>filter({role}))}
      <button onClick={() => setMode(dark ? "light" : "dark")}>
        {dark ? m.light : m.dark}
      </button>
      <button onClick={()=>{
        filter(initial());setMode("");toggleCalc(false);setRate("3");setVat(1);
        setAmount("10000");setNet(false);setError(session.hash?"":m.local);
      }}>{m.reset}</button>
    </div>
    {error&&<p role="alert">{error}</p>}
    <header>
      <h1><svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <rect x="2" y="2" width="20" height="20" rx="5" fill="var(--ink)"/>
        <rect x="6" y="6" width="12" height="12" rx="2.5" stroke="var(--sheet)" strokeWidth="2"/>
        <path d="M13 13L19 19" stroke="var(--accent)" strokeWidth="2.4"/>
      </svg>{m.title}</h1>
      <span>{dates[0]}</span>
      <button className="today" aria-pressed={s.day===0}
        onClick={()=>filter({day:s.day===0?-1:0})}>{m.focus}</button>
      <button aria-expanded={calc} onClick={()=>toggleCalc(!calc)}>{m.calc}</button>
    </header>
    {calc&&<div className="rail calc">
      {picker(m.calc,[m.gross,m.net],Number(net),i=>{setNet(!!i);if(i&&vat===2)setVat(1);})}
      <label>{m.amount}<input inputMode="decimal" value={amount} onChange={e=>setAmount(e.target.value)}/></label>
      {picker("VAT",m.vat.split(",").slice(0,net?2:3),vat,setVat)}
      <label>WHT (0 - 15%)<input inputMode="decimal" value={rate} onChange={e=>setRate(e.target.value)}/></label>
      {result ? <output>
        <b>{m.total} {money(result.transfer)}</b>
        <div>{m.verify} · {m.base} {money(result.base)} + VAT {money(result.tax)} − WHT {money(result.held)} = {money(result.transfer)}</div>
        {net&&<div>{money(result.base)} − {money(result.held)} = {money(result.base-result.held)} · {m.delta} {money(result.delta)}</div>}
      </output> : <span role="alert">{m.invalid}</span>}
    </div>}
    <div className="days">
      {days.map(i=><button key={i} aria-pressed={s.day===i}
        onClick={()=>filter({day:s.day===i?-1:i})}>
        <span>{dates[i]}</span><b>{byDay(i).length}</b>
        <small>{byDay(i).map(j=>samples[j][0]).join(" · ")}</small>
      </button>)}
    </div>
    <div className="tabs">
      <div role="tablist" aria-label={m.title}>
        {tabs.map(i=><button key={i} role="tab" aria-selected={i===s.tab}
          ref={i===s.tab?activeTab:null} tabIndex={i===s.tab?0:-1}
          onKeyDown={e=>{
            if(e.key==="ArrowRight"||e.key==="ArrowLeft"){
              e.preventDefault();
              filter({tab:(i+(e.key==="ArrowRight"?1:2))%3});
              requestAnimationFrame(()=>activeTab.current?.focus());
            }
          }} onClick={()=>filter({tab:i})}>{labels[i]} {rows(i).length}</button>)}
      </div>
      <strong aria-live="polite">{m.balance} {money(visible.reduce((v,i)=>v+remaining(s.deals[i]),0))}</strong>
    </div>
    <div role="tabpanel" aria-label={labels[s.tab]}>
      {!shown.length&&<p>{m.empty}</p>}
      {shown.map(i=>{
        const d=s.deals[i];
        const [code,title,platform,owner,no]=samples[i];
        const open=expanded===i;
        const urgent=i<2 && d.stage<4;
        const task=d.followed?m.followed:d.stage===3-i && d.waiting===(i===0)?
          m.tasks.split(",")[i]:d.waiting?labels[1]:stages[d.stage];
        return <article key={i}>
          <button className="deal-row" aria-expanded={open} ref={open?anchor:null}
            onClick={()=>open?close():expand(i)}>
            <span className="brand" data-code={code}>{code}</span>
            <span><b>{title}</b><small>{platform} · {owner} · <code>QT-202612-{no}</code></small></span>
            <span>{urgent&&<em>{m.urgent} </em>}{task}</span>
            <b>{money(remaining(d))} {open?"−":"+"}</b>
          </button>
          {open&&<div className="work">
            <div className="steps">
              {stages.map((stage,j)=><span key={stage} aria-current={j===d.stage?"step":undefined}>{stage}</span>)}
            </div>
            <div className="actions">
              {s.role===2 ? <button aria-pressed={d.followed} onClick={()=>change(i,{followed:!d.followed})}>
                {d.followed?m.followed:m.follow}</button> :
                d.waiting ? <button onClick={()=>change(i,{waiting:false})}>{m.return}</button> : <>
                  {d.stage>0&&<button onClick={()=>change(i,{stage:d.stage-1})}>{m.back}</button>}
                  {d.stage===3&&<button onClick={()=>change(i,{waiting:true})}>{m.revise}</button>}
                  {d.stage<5&&<button className="primary" onClick={()=>change(i,{stage:d.stage+1})}>
                    {d.stage===3?m.approve:m.forward+" · "+stages[d.stage+1]}</button>}
                </>}
              <button onClick={close}>{m.close}</button>
            </div>
            {d.amounts.map((n,j)=><div className="term" key={j}>
              <span>{m.installment} {j+1} · {m.terms.split(",")[j]}</span>
              <b>{money(n)}</b>
              {d.paid[j]?<span>{m.paid}</span>:
                <button className="primary" onClick={()=>change(i,{paid:d.paid.map((v,k)=>v||k===j)},n)}>{m.pay}</button>}
            </div>)}
            {last?.index===i&&<div role="status" className={last.payment?"receipt":"change"}>
              {last.payment ? <><b className="stamp">{m.stamp}</b>
                <span>{money(last.payment)} · {remaining(d)?m.part:m.full} · {m.balance} {money(remaining(d))}</span></> : m.change}
              <button onClick={()=>{
                update({deals:s.deals.map((item,j)=>i===j?last.before:item)});
                remember(undefined);
                anchor.current?.focus();
              }}>{m.undo}</button>
            </div>}
          </div>}
        </article>;
      })}
    </div>
  </section>;
}
