# GMUD 1 — retenção operacional de sete dias

## Escopo e salvaguardas

- Somente entradas e saídas operacionais com sucesso terminal, conclusão há mais de 7 dias, sem lease, sem erro, sem confirmação pendente e sem histórico recente.
- Os registros-pai tornam-se **recibos compactos**: mesmo UUID, conta/chave de evento, venda associada, identificação do anúncio, status e chave de deduplicação. Não há DROP, TRUNCATE nem DELETE das duas filas. A carga operacional expira; os recibos existem para impedir repetições, inclusive reentregas antigas. Não expirar esses identificadores nesta primeira etapa.
- Para saída de estoque com chave de deduplicação e acompanhamento de fotos, preservar confirmação original. Para as demais saídas autorizadas, manter identidade/estado mínimo da confirmação. Ações de reclamação, leitura/exclusão de chats e respostas ficam integralmente protegidas, para homologação da GMUD 2.
- Preservar eventos de pagamentos, atualização financeira, notas fiscais e reclamações, todas as atividades com erro ou retry, pedidos/envios sem venda vinculada, observações com origem na atividade e tipos não homologados. Nenhuma tabela de venda, itens, estoque, produtos, financeiro, reclamações, conversas ou moderações é alterada.
- Limpar históricos das atividades compactadas com mais de sete dias. Limpar apenas execuções de pipeline bem-sucedidas antigas não mais recentes por estágio; preservar erros, avisos, execuções em andamento e a última execução bem-sucedida. Logs independentes somente de sucesso/info/debug. Limpar cron.job_run_details apenas de execuções bem-sucedidas encerradas há mais de 7 dias.
- Substituir a política anterior de 30/60 dias (que excluía por idade independentemente do estado) sem manter duas rotinas destrutivas. A antiga limpeza de conversas/moderações é suspensa junto com o endpoint antigo; retomá-la somente após política seletiva própria. O cron principal do pipeline e demais crons permanecem.
- Não alterar worker, dependências, CI, ou dados de negócio. Interface de Atividades e Logs passa a apresentar sete dias de histórico e pendências/erros; recibos antigos acessíveis por ID mostram aviso.

## Homologação de leitura

Em 21/12/2026, as condições exatas das views de elegibilidade foram executadas como SELECT no banco real, antes da criação das colunas de marcação (por isso foi omitida apenas a condição do marcador ainda inexistente). Resultado:

| Grupo | Quantidade |
|---|---:|
| Entradas elegíveis à compactação | 17.734 |
| Respectivos históricos | 34.296 |
| Saídas elegíveis à compactação | 16.173 |
| Respectivos históricos | 34.247 |
| Execuções de pipeline elegíveis | 2.180 |
| Logs vinculados a essas execuções | 12 |
| Logs de pipeline independentes | 1.719 |
| Execuções bem-sucedidas antigas do cron | 22.937 |

Payload de entrada elegível: 32.789.644 bytes (sem contar demais colunas, índices, TOAST, espaço morto); tamanho agregado observado: 465.410.342 bytes. Os números variam em produção. São candidatos, não registros já excluídos. Não projetar redução física equivalente sem medir novamente.

## Operação pós-publicação

A migration é instalada SEM executar a limpeza. O job novo nasce **INATIVO**; a antiga rotina SQL é tornada inofensiva/desativada. A aplicação não faz mais exclusão via endpoint Vercel. Publicar em janela fora da antiga chamada Vercel (05:45 UTC); confirmação de deploy e ausência de execução antiga concorrente são obrigatórias. Não ativar até conferir execução de teste isolado, backup recuperável fora do banco, folga e autorização exata.

1. Confirmar versão Vercel, migrations e funcionamento normal das duas filas. Usando SQL Editor administrativo, conferir:

```sql
select private.preview_operational_retention_7d();
select jobid, jobname, schedule, active
from cron.job
where jobname = 'marketplace-operational-retention-7d'
   or command like '%private.cleanup_marketplace_activities_weekly%';
select sum(pg_database_size(datname)) as bytes from pg_database where datallowconn;
```

2. Verificar recuperação do backup, espaço físico/WAL, ausência de locks e trabalhos concorrentes; tirar foto das contagens e totais das tabelas protegidas. Com autorização específica, executar UMA pequena transação:

```sql
select private.run_operational_retention_7d(100);
```

3. Conferir resultado, preview, tamanho, erros, saúde do worker, reentrega do mesmo ID, estoque, vendas, financeiro, painel e processamento de foto. Se o resultado contiver `skipped_payloads` ou `skipped`, não insistir: verificar espaço/concorrência. A função é limitada a 2.000 pais por fila por lote; até 5 vezes o lote de histórias por fila e de cron logs. A exclusão de pipeline logs filhos por cascade ocorre apenas para execução elegível sem erro/aviso ou histórico recente. O guard impede reescrita dos payloads quando o tamanho agregado atingir 490 MB; a limpeza de logs concluídos pode continuar. Isto NÃO substitui a verificação de espaço físico/disco e WAL.
4. Backfill em lotes controlados (500 ou menor, uma transação por chamada, medir antes da próxima); não repetir automaticamente em loop sem monitoramento. Caso haja muito histórico mesmo após compor recibos, as execuções seguintes retiram os históricos antigos limitados. Não executar VACUUM FULL/REINDEX indiscriminadamente: a redução física exige avaliação separada e autorização.
5. Após validação explícita, ativar a rotina diária às 06:00 UTC (03h de Brasília):

```sql
select cron.alter_job(job_id := (select jobid from cron.job
  where jobname = 'marketplace-operational-retention-7d'), active := true);
```

6. Para pausar imediatamente, executar a mesma instrução com `active := false`. Pausar não recupera dados expirados. Restauração dos payloads/históricos requer backup recuperável. Não reativar a rotina antiga.

## Testes

Testes estáticos versionados: `node --test tests/marketplace-operational-retention-sql.test.mjs`. A consulta de leitura confirma as condições, mas não executa os UPDATE/DELETE. Antes de iniciar o backfill, homologar a migration e a função em Postgres descartável com os casos de teste de status terminal/retry/erro, lease, foto pendente, caso protegido, transações concorrentes, idempotência e preservação das últimas execuções. Não executar uma migration de teste no banco de produção.

## Impactos

Vercel: sim. Migration Supabase: sim. Worker da VPS: não há alterações no código ou no contrato de leitura/escrita de trabalho válido; não precisa pull, npm ci ou restart. Sem publicação automática na main.

### Teste PostgreSQL isolado (obrigatório antes de ativar)

O teste `tests/marketplace-operational-retention-postgres.test.mjs` aceita exclusivamente PostgreSQL local, banco vazio denominado `marketplace_retention_test`; usa fixtures dentro de uma transação com rollback, e simula o pg_cron sem instalar jobs externos. É possível usar, se Docker estiver disponível, um contêiner descartável:

```powershell
docker run --rm -d --name marketplace-retention-test -e POSTGRES_PASSWORD=local-test-only -e POSTGRES_DB=marketplace_retention_test -p 127.0.0.1:55432:5432 postgres:16
docker exec marketplace-retention-test pg_isready -U postgres -d marketplace_retention_test
$env:RETENTION_TEST_DATABASE_URL = "postgresql://postgres:local-test-only@127.0.0.1:55432/marketplace_retention_test"
node --test tests/marketplace-operational-retention-postgres.test.mjs
Remove-Item Env:RETENTION_TEST_DATABASE_URL
docker stop marketplace-retention-test
```

Este teste não pode usar a URL do Supabase de produção. Se não houver Docker/PostgreSQL local, não tratar o teste ignorado como aprovado.
