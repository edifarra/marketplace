# GMUD única — retenção de reclamações e correção de atividades recebidas

Baseline de código revisado: `ee1dbe870c8e7c5481443a15250e9bedd14642f4`.
Substitui o pacote de homologação apenas de reclamações. Não aplicar ambos.
Preparação local; não publicar sem homologação integrada.

## 1. Atividades recebidas: corrigir a origem e o histórico

- O fluxo de vendas em `lib/inventory.ts` finalizava a atividade sem limpar `locked_at` quando não delegava a conclusão. O patch limpa o marcador junto com a passagem para `processed`. Quando a conclusão é delegada, o caminho existente permanece intacto.
- O filtro operacional anterior exigia `locked_at IS NULL`. Em 28/12/2026, 4.529 atividades com venda vinculada, sucesso e marcador anterior à conclusão foram identificadas (2.960 ML, 1.569 Shopee; 1,442 MiB de payload armazenado). Esse número é um teto preliminar: o filtro existente ainda protege atividades vinculadas a observações de reclamação e histórico recente.
- Após sete dias, apenas operações bem-sucedidas e da lista permitida de pedidos/envios, com venda vinculada e sem erro, poderão ser compactadas e ter o marcador limpo no mesmo UPDATE. Não reprocessa vendas, não modifica estoque, não reabre filas. Máximo de 250 marcadores antigos por lote; a retenção normal tem prioridade. Mantém identificadores, status e chaves de idempotência.
- A linha OLD completa, incluindo JSON e marcador, é capturada antes de confirmar o lote na VPS, e a contagem é conferida em PostgreSQL. Sem confirmação de manifesto, o commit falha. Não há UPDATE avulso de marcadores históricos.

## 2. Complementar retenção existente de reclamações e devoluções

A regra `retention_messages_7_30d` continua processando conversas e mensagens como antes. Quando esgotar a fase original, processará até 25 observações antigas por lote, após ativação.

Prévia de produção em 28/12/2026: 1.362 observações, 4.352 ações e 197 prazos sob o filtro conservador preliminar (antes da checagem de JSON e marcador). Candidatos, não exclusões definitivas. Só compactar ações e prazos históricos de casos encerrados há mais de 30 dias. Na observação, remover somente a cópia histórica de `current_actions`, preservando todos os outros campos. Arquivar a linha OLD completa. Preservar registro mestre, último detalhe por fonte, snapshot corrente, fonte/idempotência, eventos, evidências, reclamações reabertas, pendentes ou incertas e vínculos financeiros. Não há DELETE de observações nem do caso mestre. Não retirar evidências ou dados de reembolso, logística, pagamentos ou conciliação.

## 3. Proteções comuns

- Não cria regra de agendamento ou banco novo. O timer e a rotina da VPS permanecem como estão. As três novas fontes são registradas no PostgreSQL e o receptor SQLite existente cria as tabelas automaticamente.
- Limites por lote, bloqueios curtos, rechecagem da elegibilidade, validação de contagens, SHA-256 e confirmação de arquivo antes do commit. A proteção de tamanho inclui todos os bancos do projeto (limite conservador de 490 MB).
- Os flags das duas extensões ficam false na preparação e só são incluídos como ativos na mesma migration candidata após homologação. Nenhuma retenção é disparada pela migration.
- Não há alteração nas vendas, estoque, produtos, financeiro, estados dos casos, prazos de retenção anteriores nem reinício ou VACUUM FULL. O worker precisa receber o patch de código pelo mecanismo Smart Deploy; conferir que o plano contempla worker e frontend conforme classificação real, e migration.
- TOAST é armazenamento gerenciado pelo PostgreSQL de atributos grandes. Compactar libera espaço lógico para reutilização; o tamanho físico e percentual do plano não cairão necessariamente imediatamente. Não se promete redução igual ao tamanho total da tabela/TOAST.

## 4. Preparação e homologação (não publicar ainda)

No PowerShell, dentro do repositório, executar `prepare-gmud.ps1`. A CLI gera o nome da migration, o script exige HEAD exato e árvore limpa, testa a compatibilidade do patch, copia arquivos e faz stage. Não comita nem altera produção.

Homologação obrigatória:
1. Usar PostgreSQL 17 descartável local, nunca produção. Validar o esquema completo das migrations e o hash real da definição de produção. O teste incluído é uma fixture sintética, usa migrations reais de retenção operacional e receptor e simula a fase anterior de mensagens vazia; não substitui a homologação com o esquema completo. O teste rejeita bancos remotos e exige banco vazio chamado marketplace_retention_test.
2. Definir RETENTION_TEST_DATABASE_URL somente para esse banco local. Rodar `node --test tests/retention-operational-case-history-postgres.test.mjs`. Confirmar proteção dos registros e transações sem ACK, ACK inválido, repetição, deduplicação, campos financeiros e manifesto OLD completo. Teste SQLite: `python docs/retention-operational-case-history-archive.test.py` (isolado, dados fictícios, sem conexão).
3. Aplicar a migration desativada em clone descartável do esquema de produção; homologar os dois flags, integrações de mensagens, reclamações e worker. Validar arquivo real em SQLite isolado e recuperação; comparar detalhe de reclamação ML/Shopee e conciliação antes/depois, inclusive reabertura. Verificar que as quatro regras continuam e que o timer não mudou. Verificar backup atualizado na VPS.
4. Após homologação completa e aprovação, `validate-and-arm.ps1` valida os testes locais e typecheck, exige confirmação e anexa a ativação à mesma migration ainda não publicada. Inspecionar o diff e executar o fluxo commit:smart, check:smart e deploy:smart -- --dry-run. Validar escopo antes da autorização de produção.
5. Em produção, conferir status das quatro regras e integridade do arquivo após a execução normal do timer. Medir bytes físicos e espaço reutilizável, sem prometer queda imediata.
6. Se necessário, desabilitar somente os novos flags por migration controlada a partir de sql/desativacao.sql. Os itens já arquivados só serão restaurados mediante procedimento homologado.

## 5. Validações realmente realizadas

- Consulta de produção somente leitura, com timeouts curtos; revisão de código e SQL real do baseline. Nenhuma escrita de produção.
- Patch: git apply --check e aplicação em cópia isolada do arquivo real; verificação de sintaxe TypeScript. Sete testes estáticos aprovados.
- Receptor SQLite real testado em arquivo temporário: criação automática, integridade, payload OLD completo, repetição idempotente e rejeição de manifesto inválido.
- **Pendente:** teste de transação PostgreSQL, esquema completo, typecheck/build do projeto e validação funcional em ambiente isolado. Este ambiente não dispõe de servidor PostgreSQL local. Pacote não liberado para deploy.
