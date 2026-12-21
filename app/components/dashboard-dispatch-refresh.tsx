"use client";
import {useEffect} from "react";
import {useRouter} from "next/navigation";

// One refresh at the next business-day cutoff; no recurring polling or provider calls.
export function DashboardDispatchRefresh({nextTransitionAt}:{nextTransitionAt:string}){
  const router=useRouter();
  useEffect(()=>{
    const cutoff=Date.parse(nextTransitionAt);
    if(!Number.isFinite(cutoff))return;
    let refreshed=false;
    const refresh=()=>{
      if(refreshed||Date.now()<cutoff)return;
      refreshed=true;
      router.refresh();
    };
    const timer=window.setTimeout(refresh,Math.max(0,cutoff-Date.now()+50));
    document.addEventListener("visibilitychange",refresh);
    return ()=>{window.clearTimeout(timer);document.removeEventListener("visibilitychange",refresh);};
  },[nextTransitionAt,router]);
  return null;
}
