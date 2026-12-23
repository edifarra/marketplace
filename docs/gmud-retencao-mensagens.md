# GMUD — retenção de conversas e mensagens 7/30 dias com arquivo VPS

Baseline de produção: `42e6b26116bd538812412ed29dc415457c6dbd4f`.
A GMUD adiciona uma regra ao registro existente, sem criar novo cron, processo,
credenciais, API pública ou conexão. A retenção operacional continua sendo
executada primeiro pelo timer da VPS. A migration não apaga registros: apenas
registra as fontes e habilita a regra quando o arquivo existente já está ativo.

## Política

- Apagar a conversa inteira e todos os registros filhos, nunca apenas mensagens
  isoladas. Prazo de 7 dias sem vínculo com pedido/pack/venda/reclamação, 30 dias
  quando vinculada. A data base é a última interação real e, quando aplicável,
  a data mais recente de venda ou atualização oficial de reclamação vinculada.
  Se o pedido associado não está cadastrado localmente ou não há data de venda,
  usar o prazo de 30 dias com a data disponível da última interação. Não usar
  timestamps de sincronização como se fossem uma nova mensagem.
- Verificar identificadores de pedido, item de venda, pack, identificadores
  financeiros, reclamações e referências nos cards de Shopee.
- Pendências de resposta, tentativas de envio não concluídas e reclamações
  abertas/com ação pendente são protegidas. Mercado Livre: resposta comprovada
  ou estado oficial que não permite resposta, sem pendência. Shopee: conversa
  respondida, lida ou explicitamente excluída, desde que o marcador de leitura/
  exclusão não esteja superado por mensagem mais nova. Prazo de 7/30 dias ainda
  se aplica. As marcações não autorizam ignorar pendências de envio ou reclamação.
- Não excluir vendas, itens, produtos, estoques, conciliações, reclamações,
  devoluções, conteúdo/resolução da reclamação ou seu histórico. A FK existente
  `marketplace_cases.conversation_id` usa ON DELETE SET NULL; o snapshot OLD
  da reclamação é arquivado na VPS para preservar o vínculo anterior. Isso
  não altera o cadastro, status, venda ou valores da reclamação.
- Não solicitar limpeza no Mercado Livre/Shopee. Uma notificação nova pode
  recriar um chat; um replay remoto antigo também pode reaparecer, e será
  avaliado novamente pelo próximo ciclo. Não há bloqueio de ingestão remota.

## Proteções operacionais

- Regra `retention_messages_7_30d`, lote de 100 conversas, máximo 40 lotes por
  execução. Rotina operacional 7d permanece primeiro na ordem do arquivador.
- Locks sem espera em tabelas de referência e fila garantem vínculo consistente
  até o COMMIT. Lock de cabeçalho e mensagens, revalidação após locks. Se houver
  concorrência, abortar lote ao invés de arriscar excluir chat pendente; repetir
  execução depois, sem desativar os demais processos.
- Gatilhos registram IDs e conteúdo integral OLD. Contagem de cabeçalhos,
  mensagens e vínculos de reclamação capturados deve corresponder aos registros
  afetados. FK CASCADE remove todos os filhos em uma transação.
- Infra existente: a VPS grava SQLite, relê e verifica SHA do payload e manifesto,
  então confirma o batch e só depois o PostgreSQL pode efetivar COMMIT.
- Sem confirmação, sem exclusão. Caso ocorra uma falha entre gravar o arquivo e
  confirmar, permanece cópia extra no histórico e os dados no Supabase.
- Nenhuma execução destrutiva via SQL direto. Não criar jobs paralelos.
- Suspensão somente da nova regra (administrador): `UPDATE private.retention_archive_rules SET enabled=false WHERE rule_key='retention_messages_7_30d';`.
  A restauração de registros arquivados deve ser planejada e testada em ambiente
  separado, não restauração cega em produção.

## Simulação somente leitura em produção — 22/12/2026 (BRT)

| Marketplace | Prazo | Conversas | Mensagens |
|---|---:|---:|---:|
| Mercado Livre | 7d | 282 | 540 |
| Mercado Livre | 30d | 88 | 246 |
| Shopee | 7d | 757 | 5660 |
| Shopee | 30d | 141 | 1561 |
| Total elegível | | 1268 | 8007 |

111 conversas e 424 mensagens preservadas, entre atividade recente, pendências
de resposta/envio e reclamações ainda abertas ou com ação. Contagens são
instantâneas e variam com a atividade do sistema.
Teste PostgreSQL local (PGlite) com 23 cenários: idades, vínculos por venda,
item, pack, casos, flags Shopee, resposta ML, mensagens de erro, cascata,
captura do vínculo da reclamação, preservação das vendas e rollback sem ACK.
O arquivo de teste acompanha o pacote para reprodução; não é aplicado no banco.

## Implantação

Executar prepare-gmud.ps1 no repositório limpo, commit:smart, check:smart,
deploy:smart -- --dry-run e deploy:smart -- --execute. Plano esperado:
migration=true, worker=false, frontend=false, dependencies=false.
Após deploy, o serviço existente pode ser executado manualmente uma vez:
`ssh root@76.13.239.70 "systemctl start marketplace-retention-archive.service && journalctl -u marketplace-retention-archive.service -n 35 --no-pager"`.
O scheduler diário existente permanece inalterado.

Verificar que houve `committed:true` para a regra, contagens e integridade do
arquivo. Sem alterações a vendas, produtos ou financeiro. MVCC pode manter
espaço físico alocado até vacuum/reutilização; não executar VACUUM FULL
automaticamente, especialmente em banco próximo ao limite.
