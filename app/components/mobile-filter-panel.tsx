"use client";
import { useState, type ReactNode } from "react";

/** The original server-rendered form stays mounted; mobile only changes visibility. */
export function MobileFilterPanel({children,id,activeCount=0,className=""}:{children:ReactNode;id:string;activeCount?:number;className?:string}){
  const [open,setOpen]=useState(false);
  return <section className={`card form-card mobile-filter-panel ${className}${open?" open":""}`}>
    <button type="button" className="mobile-filter-toggle" aria-expanded={open} aria-controls={id} onClick={()=>setOpen(!open)}>
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16"/><circle cx="8" cy="6" r="2" fill="white"/><circle cx="16" cy="12" r="2" fill="white"/><circle cx="10" cy="18" r="2" fill="white"/></svg>
      <span>Filtros{activeCount>0?<small> · {activeCount} {activeCount===1?"ativo":"ativos"}</small>:null}</span>
      <svg className="mobile-filter-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
    </button>
    <div className="mobile-filter-body" id={id}>{children}</div>
  </section>;
}
