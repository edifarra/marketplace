import Link from "next/link";
import { CaseGrid } from "./case-grid";
import { Sidebar } from "@/app/components/sidebar";
import { CASE_PAGE_SIZE, caseGroup, caseSaleItems, knownCaseDeadlines, loadCaseList, type CaseFilters } from "@/lib/marketplace-case-list";
import styles from "./cases.module.css";
import { cachedCaseList, caseReadScope } from "@/lib/marketplace-case-read-cache";
import { RefundFinance } from "./refund-finance";

export const dynamic = "force-dynamic";
export const revalidate = 0;
const path = "/central-reclamacoes";
const labels = { action: "Precisa de ação", ongoing: "Em andamento / aguardando", closed: "Encerrado", unknown: "Desconhecido / incompleto" };
function href(filters: CaseFilters, updates: CaseFilters & {finance?:string}) {
  return `${path}?${new URLSearchParams(Object.entries({ ...filters, ...updates }).filter(([, v]) => Boolean(v)) as [string, string][])}`;
}
export default async function CasesPage({ searchParams }: { searchParams?: Promise<CaseFilters & {finance?:string;from?:string;to?:string;financeAccount?:string}> }) {
  const filtersInput = (await searchParams) ?? {};
  if (filtersInput.context === "return" && filtersInput.finance === "refunds") {
    // Authenticate before the service-role query. Independent from the case
    // cache because financial imports do not change the case cache revision.
    try { await caseReadScope(); } catch {
      return <main className="shell"><Sidebar/><section className="main"><p className="form-error" role="alert">Sessão expirada ou consulta indisponível.</p></section></main>;
    }
    return <main className="shell"><Sidebar/><section className="main">
      <div className="topbar"><div><h1>Central de Reclamações e Devoluções</h1></div></div>
      <RefundFinance input={{from:filtersInput.from,to:filtersInput.to,account:filtersInput.financeAccount}}/>
    </section></main>;
  }
  let result: Awaited<ReturnType<typeof loadCaseList>> | undefined;
  let cacheScope = "", cacheRevision = "";
  try { const context = await caseReadScope(); cacheScope = context.scope; cacheRevision = context.revision; result = await cachedCaseList(filtersInput, cacheScope, cacheRevision); } catch { /* Keep failures distinct from an empty list. */ }
  if (!result) return <main className="shell"><Sidebar /><section className="main"><div className="topbar"><h1>Central de Reclamações e Devoluções</h1></div><div className="form-error" role="alert">Não foi possível ler os Casos persistidos. Verifique a conexão e a configuração do Supabase.</div><Link href={path} className="secondary">Tentar novamente</Link></section></main>;
  const { rows, products, accounts, filters, counts, contextCounts, total, page, pages } = result;
  const all = Object.values(counts).reduce((n, v) => n + v, 0);
  const tabs = [{ key: "all", label: "Todos", count: all }, { key: "action", label: "Precisa de ação", count: counts.action }, { key: "ongoing", label: "Em andamento", count: counts.ongoing }, { key: "closed", label: "Encerrados", count: counts.closed }];
  const from = (page - 1) * CASE_PAGE_SIZE;
  return <main className="shell"><Sidebar /><section className="main">
    <div className="topbar"><div><h1>Central de Reclamações e Devoluções</h1><div className="subtitle">Casos registrados · consulta somente leitura</div></div></div>
    <section className="card form-card">
      <nav className={styles.tabs} aria-label="Contexto dos Casos">{([{key: "claim", label: "Reclamações"}, {key: "return", label: "Devoluções"}] as const).map(context => <Link prefetch={false} key={context.key} href={href(filters, {context: context.key, page: "1"})} className={`${styles.tab} ${filters.context === context.key ? styles.active : ""}`} aria-current={filters.context === context.key ? "page" : undefined}>{context.label}<span>{contextCounts[context.key]}</span></Link>)}</nav>
      {filters.context === "return" && <nav className={styles.tabs} aria-label="Consultas de devoluções">
        <Link prefetch={false} href={href(filters,{context:"return"})} className={`${styles.tab} ${styles.active}`} aria-current="page">Casos de devolução</Link>
        <Link prefetch={false} href={href(filters,{context:"return",finance:"refunds"})} className={styles.tab}>Conciliação de reembolsos ML</Link>
      </nav>}
      <nav className={styles.tabs} aria-label="Situação dos Casos">{tabs.map(tab => <Link prefetch={false} key={tab.key} href={href(filters, { tab: tab.key, page: "1" })} className={`${styles.tab} ${filters.tab === tab.key ? styles.active : ""}`} aria-current={filters.tab === tab.key ? "page" : undefined}>{tab.label}<span>{tab.count}</span></Link>)}</nav>
      <form key={JSON.stringify(filters)} action={path} method="get">
        <input type="hidden" name="context" value={filters.context}/>
        {filters.buyer && <input type="hidden" name="buyer" value={filters.buyer}/>}
        {filters.site && <input type="hidden" name="site" value={filters.site}/>}
        <input type="hidden" name="tab" value={filters.tab}/>
        <div className="form-grid">
          <label>Buscar<input name="search" defaultValue={filters.search} placeholder="Cliente, nome logístico, código de retorno, pedido, caso, SKU ou produto" maxLength={160}/></label>
          <label>Marketplace<select name="marketplace" defaultValue={filters.marketplace}><option value="">Todos</option><option value="mercado_livre">Mercado Livre</option><option value="shopee">Shopee</option></select></label>
          <label>Conta<select name="account" defaultValue={filters.account}><option value="">Todas</option>{accounts.filter(a => !filters.marketplace || a.marketplace === filters.marketplace).map(a => <option key={a.id} value={a.id}>{a.name || a.nickname || "Não informado"}</option>)}</select></label>
        </div>
        <div className="form-actions"><button className="primary" type="submit">Aplicar filtros</button><Link className="secondary" href={path} prefetch={false}>Limpar</Link></div>
      </form>
    </section>
    <section className="card">
      <div className={styles.summary}><span>{total ? from + 1 : 0}–{Math.min(from + rows.length, total)} de <strong>{total} {total === 1 ? "Caso" : "Casos"}</strong></span><span className="muted">Horários de Brasília</span></div>
      {counts.unknown > 0 && filters.tab === "all" && <p className={styles.notice}>{counts.unknown} {counts.unknown === 1 ? "Caso com situação desconhecida/incompleta" : "Casos com situação desconhecida/incompleta"}. Necessidade de ação não informada permanece desconhecida.</p>}
      <CaseGrid cacheScope={cacheScope} cacheRevision={cacheRevision} key={JSON.stringify(filters) + page} rows={rows.map(row => ({ ...row, items: caseSaleItems(row, products), deadlines: knownCaseDeadlines(row), group: caseGroup(row), groupLabel: labels[caseGroup(row)] }))}/>
      {!rows.length && <p className="muted">Nenhum Caso encontrado para estes filtros.</p>}
      <nav className={`form-actions ${styles.pagination}`} aria-label="Paginação">{page > 1 && <Link prefetch={false} className="secondary" href={href(filters, { page: String(page - 1) })}>← Anterior</Link>}<span>Página {page} de {pages}</span>{page < pages && <Link prefetch={false} className="secondary" href={href(filters, { page: String(page + 1) })}>Próxima →</Link>}</nav>
    </section>
  </section></main>;
}
