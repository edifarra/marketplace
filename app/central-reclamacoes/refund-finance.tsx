import Link from "next/link";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { loadMercadoLivreRefunds, type RefundReadInput, type RefundReadResult, type RefundRow } from "@/lib/mercado-livre-refund-read.mjs";
import styles from "./cases.module.css";

const path = "/central-reclamacoes";
const money = (cents: number | null | undefined) => cents == null ? "Aguardando" : (cents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const date = (value: string | null) => value ? new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", dateStyle: "short" }).format(new Date(value)) : "Sem data";
const lastDay = (value?: string) => value ? date(new Date(Date.parse(value) - 1).toISOString()) : "Não informado";
const reasons: Record<string, string> = {
  identidade_pagamento: "Identidade do pagamento não comprovada", identidade_pedido: "Identidade do pedido não comprovada",
  reembolso_nao_integral: "Reembolso parcial ou situação ainda não definitiva", pedido_pagamento_divergentes: "Pedido e pagamento ainda divergentes",
  data_indisponivel: "Data não comprovada no histórico", periodo_sem_cobertura: "Extrato ainda não cobre integralmente o período",
  identidade_duplicada: "Multiplicidade de movimentos precisa ser conferida", movimento_nao_classificado: "Movimento requer classificação",
  movimento_sem_vinculo: "Movimento sem vínculo inequívoco", envio_divergente: "Envio divergente", frete_sem_vinculo: "Frete sem vínculo inequívoco",
  credito_estorno_sem_prova: "Crédito e estorno ainda não comprovados", saldo_residual_nao_explicado: "Saldo residual requer conferência",
  mediacao: "Mediação em andamento"
};
const typeLabel: Record<string,string> = {
  SETTLEMENT:"Crédito da venda", REFUND:"Reembolso", DISPUTE:"Estorno / disputa", SETTLEMENT_SHIPPING:"Crédito de frete", DISPUTE_SHIPPING:"Estorno de frete"
};
function label(row:RefundRow) {
  if(row.state==="mediation")return "Em mediação";
  if(row.state!=="confirmed")return "Aguardando conciliação";
  return row.netCents===0?"Conciliado sem saldo residual":"Conciliado com despesa residual";
}
function RefundRows({rows}:{rows:RefundRow[]}) {
  if(!rows.length)return <p className="muted">Nenhum reembolso ou mediação encontrado neste período.</p>;
  return <div className="table-wrap"><table className="log-grid">
    <thead><tr><th>Data da venda / pagamento</th><th>Conta</th><th>Pedido / pagamento</th><th>Situação financeira</th><th>Frete residual</th><th>Tarifas residuais</th><th>Resultado após estorno</th><th>Extrato</th></tr></thead>
    <tbody>{rows.map(row=><tr key={`${row.accountId}:${row.saleId||row.paymentIds.join(",")}`}>
      <td>{date(row.date)}</td><td>{row.accountName}</td><td>{row.orderId||"Sem pedido"}{!row.linked&&<div className="muted">Sem venda vinculada · {row.paymentIds.join(", ")}</div>}</td>
      <td>{label(row)}{row.reason&&<div className="muted">{reasons[row.reason]||"Confira a evidência financeira."}</div>}</td>
      <td>{money(row.shippingCents)}</td><td>{money(row.feeCents===null||row.shippingCents===null?null:row.feeCents-row.shippingCents)}</td>
      <td><strong>{money(row.netCents)}</strong></td><td>
        {row.evidence.length>0?<details><summary>{row.evidence.length} movimentos</summary>
          <div className="muted">Cobertura integral até {lastDay(row.coveredThrough)}. Datas do extrato, não de liberação.</div>
          <ul>{row.evidence.map(e=><li key={e.id}>{date(e.date)} · {typeLabel[e.type]||e.type} · {money(e.cents)} · ID {e.paymentId} · Relatório {e.reportId}</li>)}</ul>
        </details>:<span className="muted">Sem prova definitiva</span>}
      </td>
    </tr>)}</tbody>
  </table></div>;
}

export async function RefundFinance({input}:{input:RefundReadInput}) {
  let data:RefundReadResult|undefined;
  let error:string|null=null;
  try { data=await loadMercadoLivreRefunds(supabaseAdmin(),input); }
  catch(e) { error=e instanceof Error?e.message:"Consulta financeira indisponível"; }
  const linked=data?.rows.filter(r=>r.linked)||[],unlinked=data?.rows.filter(r=>!r.linked)||[];
  const confirmed=linked.filter(r=>r.state==="confirmed"),zero=confirmed.filter(r=>r.netCents===0),negative=confirmed.filter(r=>(r.netCents??0)<0);
  const pending=linked.filter(r=>r.state==="pending"),mediation=linked.filter(r=>r.state==="mediation");
  const total=confirmed.reduce((s,r)=>s+(r.netCents??0),0);
  return <>
    <section className="card form-card">
      <nav className={styles.tabs} aria-label="Contexto dos Casos">
        <Link prefetch={false} href={path} className={styles.tab}>Reclamações</Link>
        <Link prefetch={false} href={path+"?context=return"} className={`${styles.tab} ${styles.active}`} aria-current="page">Devoluções</Link>
      </nav>
      <nav className={styles.tabs} aria-label="Consultas de devoluções">
        <Link prefetch={false} href={path+"?context=return"} className={styles.tab}>Casos de devolução</Link>
        <Link prefetch={false} href={path+"?context=return&finance=refunds"} className={`${styles.tab} ${styles.active}`} aria-current="page">Conciliação de reembolsos ML</Link>
      </nav>
      <form action={path} method="get">
        <input type="hidden" name="context" value="return"/><input type="hidden" name="finance" value="refunds"/>
        <div className="form-grid">
          <label>Data da venda desde<input type="date" name="from" min="2026-10-01" defaultValue={data?.window.from||input.from||"2026-10-01"} required/></label>
          <label>Data da venda até<input type="date" name="to" min="2026-10-01" max={data?.window.today} defaultValue={data?.window.to||input.to} required/></label>
          <label>Conta<select name="financeAccount" defaultValue={input.account||""}><option value="">Todas as contas ML</option>{(data?.accounts||[]).map(a=><option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
        </div>
        <div className="form-actions"><button className="primary" type="submit">Consultar extratos</button><Link className="secondary" prefetch={false} href={path+"?context=return&finance=refunds"}>Limpar</Link></div>
      </form>
    </section>
    {error?<section className="card"><p className="form-error" role="alert">{error}</p><p className="muted">Nenhum valor foi presumido. Consulte novamente.</p></section>:<>
      <section className="card">
        <div className="table-toolbar"><div><h2>Reembolsos do Mercado Livre</h2><div className="muted">Resultado financeiro dos pedidos reembolsados, calculado exclusivamente dos extratos oficiais já importados.</div></div></div>
        <div className={styles.summary}><span><strong>{confirmed.length}</strong> conciliados · <strong>{zero.length}</strong> zerados · <strong>{negative.length}</strong> com despesa residual · <strong>{pending.length}</strong> aguardando · <strong>{mediation.length}</strong> em mediação</span></div>
        <p><strong>Resultado dos reembolsos confirmados: {money(total)}</strong>{pending.length>0||mediation.length>0?" (não inclui situações pendentes).":""}</p>
        <RefundRows rows={linked}/>
      </section>
      {unlinked.length>0&&<section className="card"><h2>Pagamentos sem venda vinculada</h2><p className="muted">Conferência separada; não são criados pedidos nem casos fictícios. O filtro usa a data de aprovação do pagamento, quando disponível.</p><RefundRows rows={unlinked}/></section>}
    </>}
  </>;
}
