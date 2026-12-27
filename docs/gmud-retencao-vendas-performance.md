# GMUD corretiva — desempenho da retenção de vendas

Commit de base: 86e2364fadb79f4f26ee072fe719216b69f58bd7.
Versão anterior aplicada: 20261227151249_retention_archive_sales_finance.sql.

## Incidente de 27/12/2026

O timer/serviço registrou confirmação de 659 linhas de retenção operacional,
zero na regra de mensagens e zero na financeira (90 dias).
A regra de vendas foi interrompida por TimeoutError às 12:20 BRT; a
inspeção SQLite apresentou integridade OK e zero vendas/itens arquivados.
O acesso administrativo e uma conexão PostgreSQL a partir da VPS também
falharam; esta última retornou EAUTHQUERY antes de qualquer SQL. O projeto
constava ACTIVE_HEALTHY na consulta de administração. Não foi possível
comprovar a causa da indisponibilidade ou medir a consulta em produção.

## Mudança

A regra de vendas usava uma seleção de elegibilidade correlacionada que
comparava JSON e identificadores de cada movimento financeiro para cada
venda; a seleção podia ser executada duas vezes por lote. A correção
materializa as chaves de interesse uma vez, cruza conjuntos por conta e
identificador e seleciona o lote uma única vez sob os locks NOWAIT já
existentes. Sem aumento de timeout, índices extras, tabelas auxiliares
persistentes, alterações de estoque, mudança de período ou credenciais.
As proteções continuam: status terminal, reserva inexistente, identidade e
itens válidos, auditoria exigida apenas de vendas desde outubro, reclamação
ou chat/fila pendente/recente, movimento financeiro recente e pendências
financeiras. Mantém arquivo completo OLD, SHA, confirmação da VPS e rollback.

A migration apenas substitui view e função existentes; não cria uma segunda
regra nem altera o sistema de confirmação. Não muda rotina financeira de
90 dias, retenções anteriores ou timer. A função rejeita execução fora do
lote do arquivo, como antes.

## Testes

PGlite local: comparação de elegibilidade antes/depois inclusive pagamento
pendente, registro financeiro recente vinculado por pedido/pack, chat,
reclamação, situação desconhecida, ausência de item, reserva; retenção de
legado com auditoria ruim, ACK, rollback, idempotência e cobertura financeira.
Teste de volume sintético: 430 vendas / 15 mil movimentos; 109 ms para a
seleção no ambiente local. Não é estimativa garantida da latência do banco
real. O teste integra schema fixture e as duas migrations anteriores via
ARCHIVE_MIGRATION e BASE_SALES_MIGRATION.

## Aplicação

Não iniciar a retenção enquanto a conexão ao banco estiver falhando.
Primeiro confirmar que um SELECT now() via psql funciona normalmente.
Depois: prepare-gmud.ps1, commit:smart, check:smart, deploy:smart -- --dry-run,
deploy:smart -- --execute. Esperado: apenas migration=true, sem frontend,
worker ou bibliotecas. Após confirmação, iniciar a retenção uma vez e
verificar journal e inspect. Não executar comandos de remoção manual.

Se houver novo timeout ou lock, não repetir o job em loop. Manter o
arquivamento confirmado existente. Não aumentar o timeout nem reiniciar
o banco sem identificar o problema.
