# Atualização financeira sob demanda pelo worker

## Arquitetura e segurança

O fluxo usa `marketplace_activities` e `claim_marketplace_activity_queue`, já consumidos pelo `marketplace-worker`. A chamada usada pelas rotas da aplicação exclui `financial_refresh`; só o loop do processo worker inclui esse tipo. O processamento financeiro roda em segundo plano para não segurar webhooks ou vendas. A atividade `financial_refresh` só chama `scripts/import-financial-refresh.mjs`; nenhum argumento do pedido é executado como comando. O importador continua usando as credenciais já salvas e grava as respostas, lançamentos e execuções nas tabelas financeiras existentes. Não há polling de APIs financeiras sem uma atividade desse tipo.

A RPC `public.request_financial_refresh` é `SECURITY INVOKER` e só recebe `EXECUTE` de `service_role` (além do papel administrativo usado no SQL Editor/MCP autorizado). `PUBLIC`, `anon` e `authenticated` não podem solicitá-la. Os dados financeiros continuam sem acesso a esses papéis. Não se envia token, segredo ou chave no pedido. A chave de idempotência é um UUID gerado por quem solicita.

O pedido não altera a migração de hierarquia financeira. `ORDER_ID` e `PAYMENT_ID` seguem como identificadores; `PACK_ID` e `SHIPPING_ID` permanecem evidências complementares. O importador só acrescenta observações imutáveis com a chave de deduplicação já existente.

## Solicitar atualização

Use um UUID novo por operação lógica. Repetir o mesmo UUID e os mesmos parâmetros retorna a mesma atividade; reutilizá-lo com parâmetros diferentes falha. Enquanto houver atividade `queued`, `retry` ou `processing` para qualquer conta em comum, um novo pedido concorrente é recusado.

O fluxo operacional padrão do ChatGPT é uma solicitação com **início e fim explícitos**. Antes de solicitar, o ChatGPT consulta o histórico por conta/fonte, avalia lacunas, limitações e relatórios disponíveis, e determina a janela necessária. Não usar a última movimentação como prova de cobertura nem ampliar a janela automaticamente por aviso de cobertura parcial.

O worker respeita exatamente `[p_start, p_end)`: início inclusivo e fim exclusivo. A divisão em blocos de até 31 dias permanece dentro desses limites, sem sobreposição de sete dias e sem retorno automático a 01/10/2026 no modo explícito. O arredondamento de datas do relatório pelo Mercado Pago não amplia a janela de importação: linhas fora do intervalo original são excluídas. CSV com apenas datas não comprova um corte intradiário; o dia incompleto é excluído e a limitação permanece registrada.

Exemplo de solicitação explícita para todas as contas (ilustrativo; **não executar** sem determinação do período e autorização operacional):

```sql
select *
from public.request_financial_refresh(
  '2ab901bc-1047-4c0d-a417-93c0a8c4c7ef'::uuid,
  array['ML-ED','ML-GI','ML-MEI']::text[],
  '2026-12-01 00:00:00-03'::timestamptz,
  '2026-12-13 17:00:00-03'::timestamptz
);
```

Atualizar uma conta, por exemplo ML-GI, em uma janela fixa:

```sql
select *
from public.request_financial_refresh(
  '5cc6434e-69d7-45ca-bdd5-3f9be50e89e8'::uuid,
  array['ML-GI']::text[],
  '2026-12-01 00:00:00-03'::timestamptz,
  '2026-12-13 17:00:00-03'::timestamptz
);
```

Parâmetros: `p_request_id uuid`, `p_accounts text[]` (um ou mais de `ML-ED`, `ML-GI`, `ML-MEI`), `p_start timestamptz` e `p_end timestamptz`. No fluxo padrão, ambos os limites são obrigatórios. O modo incremental legado continua disponível com ambos `NULL`, mas não é o padrão operacional do ChatGPT. Para período fixo, início à meia-noite de São Paulo, a partir de 01/10/2026, fim não futuro e fim exclusivo. O worker divide janelas maiores que 31 dias em blocos aceitos pelo importador.

## Consultar andamento e resultado

Na resposta da solicitação, guarde `id` e `status`. Nas consultas abaixo, substitua o UUID de exemplo pelo `id` retornado:

```sql
select id, marketplace, event_type, status, description, received_at,
       processing_started_at, locked_at, processed_at, next_attempt_at,
       attempt_count, processing_error, raw_payload->'accounts' as accounts,
       raw_payload->>'start' as requested_start,
       raw_payload->>'end' as requested_end
from public.marketplace_activities
where id = '2ab901bc-1047-4c0d-a417-93c0a8c4c7ef'::uuid;

select created_at, stage, status, details
from public.marketplace_activity_history
where activity_id = '2ab901bc-1047-4c0d-a417-93c0a8c4c7ef'::uuid
order by created_at;
```

Atividade `queued`/`retry` = pendente; `processing` = em andamento; `processed` com `details.status='complete'` = concluída; `processed` com `details.status='partial'` ou uma etapa parcial = parcial; `error` = falha definitiva, esgotamento de retries ou interrupção operacional registrada; verificar o histórico para distinguir a causa. Falhas de uma chamada aparecem como etapa `financial_refresh_chunk` e incluem `financialImportRunId` quando o importador chegou a iniciar. O worker registra só códigos/estados, não respostas HTTP brutas nem credenciais.

Para conferir a execução financeira e o período de cada conta/fonte:

```sql
select id, started_at, finished_at, period_start, period_end,
       collector_version, status,
       jsonb_path_query_array(summary, '$.accounts[*].sources[*]') as sources
from public.financial_import_runs
where id in (
  select (details->>'financialImportRunId')::uuid
  from public.marketplace_activity_history
  where activity_id = '2ab901bc-1047-4c0d-a417-93c0a8c4c7ef'::uuid
    and stage = 'financial_refresh_chunk'
    and details ? 'financialImportRunId'
)
order by started_at;
```

As linhas `financial_statement_entries` são observações imutáveis. `inserted` mede novos registros; `replayed` mede observações existentes selecionadas de novo na fotografia; chamadas repetidas não criam novos movimentos pela chave única existente. `financial_api_responses` preserva a evidência integral e fica restrita aos papéis de backend.

## Reaproveitamento, retries e modo incremental legado

Relatórios compatíveis precisam ter o mesmo início solicitado, cobrir o fim solicitado dentro do arredondamento diário BRT aceito e ter sido gerados após o corte. Relatório `processed` é baixado e filtrado; `pending`/`processing`/`in_process` é aguardado, sem novo pedido de geração. Evidência de POST aceito também evita repetição enquanto a tarefa ainda não aparece na lista. Relatórios incompatíveis não comprovam cobertura e não são utilizados para inventar uma faixa completa.

Durante a mesma solicitação, o plano e o corte são preservados no histórico existente. Chunks concluídos são reaproveitados nos retries. Espera por relatório libera o lease por cinco minutos e não consome tentativa de falha; falhas transitórias usam o retry normal. Falha definitiva de uma fonte não bloqueia o avanço das outras contas/fontes. Só a sequência da fonte com lacuna é interrompida; não se salta essa lacuna.

Quando `include_withdraw=false`, a cobertura continua parcial, sem inferir saques. Nenhuma configuração externa é alterada. Uma fonte completa dentro de uma execução `partial` mantém sua cobertura individual comprovada. No modo incremental legado, o início considera apenas intervalos contíguos por conta/fonte, com sobreposição de sete dias e mínimo em 01/10/2026 na ausência de cobertura. Essas regras de ampliação **não se aplicam a pedidos explícitos**.

Após reinicialização, a fila reavalia o lease expirado; as observações mantêm a deduplicação existente. Em falha terminal, o ChatGPT deve revisar o histórico, determinar início/fim explícitos e verificar ausência de solicitação ativa antes de propor uma nova operação. Não reativar, editar ou reenviar automaticamente a atividade interrompida `98504ccb-c0d4-4fbd-a5cd-3a76ae9e7a5c`. Qualquer intervenção nessa atividade exige autorização específica. O erro de configuração da ML-MEI permanece fora desta GMUD.

## Conciliação depois da importação

Não há rotina existente de conciliação integral para todas as contas e todas as linhas de extrato. `reconcileUnlinkedMercadoLivrePayments`/`read_pending_mercado_livre_payment_reconciliation` trata pagamentos pendentes por conta e pedido, normalmente acionado depois do processamento de um evento `orders_v2`. Não é um varredor do extrato e não deve ser chamado em lote inventando pedidos. A conferência solicitada após a atualização é somente leitura sobre as tabelas existentes; qualquer vínculo novo precisa da evidência oficial e da hierarquia financeira já estabelecida.

Payments sem vínculo à venda existente:

```sql
select account_id, payment_id, order_id_official, sale_id, status,
       transaction_amount, transaction_amount_refunded, net_received_amount,
       shipping_amount, currency, approved_at, predicted_release_at,
       effective_release_at, observed_at, current_snapshot
from public.marketplace_payment_finance
where sale_id is null
order by observed_at desc;
```

Vendas ML sem `ORDER_ID` registrado na tabela de identificadores:

```sql
select v.id as sale_id, v.order_id, v.raw_data->>'marketplace_account_id' as account_id,
  v.valor_produtos, v.valor_frete, v.valor_liquido, v.data_venda
from public.venda v
where v.marketplace = 'mercado_livre'
  and not exists (
    select 1 from public.venda_financeiro_identificadores i
    where i.venda_id = v.id
      and i.marketplace_account_id = (v.raw_data->>'marketplace_account_id')::uuid
      and i.identifier_type = 'ORDER_ID'
      and i.identifier_value = v.order_id
  )
order by v.data_venda desc;
```

Movimentações do extrato agrupadas por conta/fonte/tipo/moeda, sem misturar fotografias de pagamentos ou semânticas diferentes:

```sql
select account_id, account_name, source, semantic, transaction_type, currency,
       count(*) as observations, sum(signed_amount) as signed_total,
       min(occurred_at) as first_observed, max(occurred_at) as last_observed
from public.financial_statement_entries
where source = 'mp_settlement_report'
group by account_id, account_name, source, semantic, transaction_type, currency
order by account_name, source, transaction_type, currency;
```

Identidades com mais de uma observação imutável requerem comparação de hash/payload e fotografia selecionada; não são automaticamente lançamentos duplicados:

```sql
select account_id, source, semantic, external_id, transaction_type,
       count(*) as versions, array_agg(id order by collected_at) as entry_ids
from public.financial_statement_entries
group by account_id, source, semantic, external_id, transaction_type
having count(*) > 1
order by versions desc;
```

Para verificar ORDER_ID/PAYMENT_ID e evidências complementares:

```sql
select i.marketplace_account_id, i.identifier_type, i.identifier_value,
       i.venda_id, i.source, v.order_id
from public.venda_financeiro_identificadores i
join public.venda v on v.id = i.venda_id
where v.marketplace = 'mercado_livre'
order by i.marketplace_account_id, i.venda_id, i.identifier_type;
```

Cruze `SETTLEMENT`, `DISPUTE`, `SETTLEMENT_SHIPPING`, `DISPUTE_SHIPPING`, `REFUND` e demais códigos no payload oficial, além de bruto/líquido, comissão, tarifa, frete, subsídio, ajuste, cupom, desconto e estorno. Status de pagamento, previsão de liberação e `MONEY_RELEASE_DATE` não provam caixa recebido. `mp_payments` é uma fotografia complementar, não deve ser somada ao extrato. Não alterar `venda.valor_bruto` ou `valor_liquido` para zerar divergência.

## Validação e limitações de publicação

O teste do planejador cobre seleção individual/conjunta, limite de 31 dias, período explícito, cobertura descontínua, prioridade à fonte mais atrasada, rejeição de avisos de cobertura e sobreposição de sete dias. A suíte Smart desta publicação passou com 8 testes direcionados, typecheck e build. Não foi criada solicitação financeira nem realizada importação histórica durante a publicação.

A migration `20261213184118_marketplace_worker_financial_refresh.sql` foi aplicada pelo Smart Deploy com Supabase CLI. O commit `e626e62d3174a7b35b0f944abe1c6f0ea3191490` foi publicado; a revisão corretiva `2dcd498552fe676dab94575bde8d4f0df6c8ae6a` mapeia o rótulo público `ML-MEI` para o nome configurado `ML MEI` que o importador já utiliza. A revisão corretiva foi publicada em `main` e na Vercel, e o worker existente foi atualizado e reiniciado, sem alteração de dependências ou criação de processo PM2.

Verificação posterior à migration: `request_financial_refresh` existe como `SECURITY INVOKER`; `service_role` tem EXECUTE e `anon`/`authenticated` não têm. Os totais históricos permaneceram em 11 `financial_import_runs` e 983 `financial_statement_entries`; a fila não recebeu solicitação `financial_refresh` na validação. O processo `marketplace-worker` ficou online na VPS.

Consulta somente de leitura à configuração do extrato: ML-ED respondeu HTTP 200 com `include_withdraw=false` (e está marcada inativa na configuração local); ML-GI respondeu HTTP 200 com `include_withdraw=true`; ML MEI está ativa na configuração local, mas o endpoint `/v1/account/settlement_report/config` respondeu HTTP 404, então o valor não pôde ser confirmado. Não se alterou configuração externa. Para ED, o importador registra cobertura parcial porque saques são excluídos; para MEI, a falha da fonte impede comprovar cobertura do extrato até que o endpoint/configuração seja regularizado. A fonte `mp_payments` é complementar e não substitui o extrato.
