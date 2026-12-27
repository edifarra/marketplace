# GMUD v2 — Retenção financeira 90 dias e vendas 120 dias

Base: aaef4e606bba5df8ed0648b87e971d26d4a28c09.
A migração registra regras e gatilhos, sem excluir ou compactar registro
durante a aplicação. O timer existente da VPS executa ambas as novas regras
em ordem (financeiro antes de vendas), com a mesma confirmação SHA-256,
transação e SQLite homologados anteriormente. Não instala novo worker,
cron, banco ou dependência. Nenhuma troca de credencial.

## Vendas (120 dias desde data_venda)

- Arquiva cópia integral anterior das linhas de venda e venda_item.
- Mantém **os mesmos UUIDs**, identificadores de pedido, conta, pack,
  pagamento, anúncio, valores comerciais e financeiros, quantidade, datas,
  status, reservas, baixas e auditoria de estoque.
- Compacta informação duplicada em venda_item.raw_data e logs de notificação/
  recuperação e resposta de organização de envio no registro pai. Mantém no
  pai pedido oficial, pagamento, evidência financeira, shipment e histórico
  de logística; não apaga o registro comercial consolidado. A tela de vendas
  histórica continuará apresentando o resumo; não há nova integração de
  leitura do arquivo SQLite no front-end.
- Não arquiva venda com situação desconhecida, reserva ativa, item ausente ou
  payload de item inválido, chat ou fila com pendência, reclamação aberta/recente,
  financeiro pendente ou movimento financeiro associado nos 90 dias
  anteriores. Para as vendas de antes de outubro de 2026, somente legado
  finalizado sem pendência; seus valores continuam exatamente como registrados,
  não é atribuído status de conciliação retroativamente. Por decisão de Ed,
  falha ou falta de auditoria de estoque do legado anterior a 01/10/2026
  não impede retenção. Para vendas posteriores, a auditoria continua obrigatória.
  Nenhuma baixa, reserva, correção ou reprocessamento de estoque é realizado;
  as auditorias e movimentações originais permanecem intactas. O balanço
  de estoque será tratado separadamente em janeiro.
- As vendas mais novas precisam de prova financeira oficial e liberação,
  incluindo settlement confirmado para Shopee. Cancelamentos novos sem
  evidência conclusiva ficam protegidos para análise posterior.
- Uma nova atualização oficial que modifique o payload ou estado principal
  reinicia a elegibilidade. A cópia original fica no SQLite, inclusive novas
  versões (deduplicadas pelo mecanismo existente).

## Financeiro (90 dias)

- Movimentos de financial_statement_entries: data efetiva occurred_at.
- Respostas brutas de financial_api_responses: collected_at.
- Histórico marketplace_payment_finance_history: observed_at, com pagamento
  atual em estado concluído e sem pendência.
- Execuções financial_import_runs: período integral anterior ao corte,
  execução finalizada, preservando recibo mínimo de cobertura, conta,
  fonte e estado. O resumo integral anterior vai para o SQLite.
- Estão protegidos pagamentos atuais (marketplace_payment_finance), vínculos
  venda_financeiro_identificadores, provas explícitas referenciadas em venda,
  extratos selecionados ou cobertos por execuções ainda vigentes, relatórios
  de reembolsos que necessitam de cobertura contínua, vendas/claims pendentes,
  respostas ainda referenciadas e coletas recentes. A cobertura mínima evita
  que o planejamento incremental volte a importar datas antigas a partir de
  outubro. Não se modifica saldo, valor líquido, conciliação ou extrato ativo.
- A idade de 90 dias é condição de elegibilidade, não prazo cego: dependências
  podem manter dados no Supabase por mais tempo. Um pedido de reembolso novo
  relativo a um período já arquivado poderá exigir resgate manual de evidências
  na VPS ou nova consulta oficial; não há leitura automática do arquivo nesta
  GMUD. Em caso de falta de prova o sistema deve continuar inconclusivo, não
  presumir valor ou ausência de movimentação.
- Uma coleta simultânea faz a retenção financeira adiar. As transações usam
  lotes pequenos, locks NOWAIT, rechecagem de estado e conferência de contagem
  das imagens OLD; em disputa o lote não confirmado reverte.

## Simulação em produção, leitura exclusiva, 27/12/2026 (BRT)

| Marketplace | >120d | Elegível | Protegida: estoque | Protegida: situação |
|---|---:|---:|---:|---:|
| Mercado Livre | 262 | 259 | 0 | 3 |
| Shopee | 168 | 167 | 0 | 1 |
| Total | 430 | 426 | 0 | 4 |

A nova simulação read-only confirma 426 elegíveis, incluindo as 262
antes protegidas exclusivamente por auditoria histórica. As 4 situações
não conclusivas continuam protegidas.

Financeiro: 0 registros acima de 90 dias nas quatro fontes na coleta.
O teste local com PostgreSQL PGlite e a migration original de arquivo validou
arquivamento integral, rollback sem ACK, preservação dos IDs e valores,
arquivamento de legado com estoque com erro/ausente, proteção de reserva
ativa, item faltante, reclamação aberta e situação desconhecida, recarga do marcador,
reexecução idempotente, extrato coberto por relatório recente preservado
e recibo com as informações de cobertura necessárias ao planner.
Não houve escrita na base real durante a simulação.

## Publicação e verificação

Esta versão substitui integralmente o pacote v1 ainda não publicado. Não
aplicar ambos. Use prepare-gmud.ps1, commit:smart, check:smart, deploy:smart -- --dry-run,
deploy:smart -- --execute. Esperado: migration=true; frontend, worker e
dependencies=false. O timer permanece ativo no horário atual; pode-se
executar manualmente após deploy.

  ssh root@76.13.239.70 "systemctl start marketplace-retention-archive.service && journalctl -u marketplace-retention-archive.service -n 50 --no-pager"
  ssh root@76.13.239.70 "python3 /opt/marketplace-retention/retention-archive-vps.py inspect"

Verificar committed:true nas regras retention_z_finance_90d e
retention_z_sales_120d, e integrity=ok no SQLite. As tabelas nascem
automaticamente no arquivo. Contagens são imagens de linhas, não vendas.
Para suspender somente estas novas regras, por administrador:
`UPDATE private.retention_archive_rules SET enabled=false WHERE rule_key IN ('retention_z_finance_90d','retention_z_sales_120d');`
As políticas 7d e mensagens 7/30d permanecem.

Não executar VACUUM FULL no banco em produção como parte desta GMUD.
MVCC pode reter espaço alocado e o indicador DB pode não cair imediatamente.
A restauração deve ser avaliada com os IDs e versões arquivadas, primeiro
num ambiente isolado; não reexecutar processamento de vendas antigas
automaticamente.
