# GMUD — arquivo de retenção na VPS

Baseline da fonte analisada: 1c63f6a348efa357d92a25800a446860b427649e.
Não substitui o backup integral do Supabase.

## Escopo
O job 6 de retenção operacional diária mantém a regra homologada de 7 dias, incluindo os guardas de pendência, histórico e tamanho. O destino SQLite preserva versões integrais anteriores à compactação ou exclusão, inclusive logs removidos em cascata. Sete fontes iniciais:
- marketplace_activities e outgoing_marketplace_activities;
- marketplace_activity_history e outgoing_marketplace_activity_history;
- pipeline_runs e pipeline_logs;
- cron.job_run_details.

A rotina anterior permanece ativa até o cutover. Novas regras, inclusive conversas 7/30 dias, exigem cadastro explícito de predicado aprovado, fonte e PK no Supabase. A VPS cria automaticamente a tabela e índices ao receber a origem. Não se autoriza exclusão genérica de tabelas do Supabase. Conversas/reclamações e dados de vendas/estoque/financeiro não são excluídos por esta GMUD.

## Etapas operacionais
1. Extrair o pacote e instalar a base na VPS. Os scripts são de instalação manual, independentes do PM2. Não existe porta pública ou servidor HTTP novo. A base fica em /var/backups/gestao-marketplace/historico/marketplace_archive.sqlite (diretório 0700, arquivo 0600). Não copiar a base ativa sem mecanismo SQLite de backup ou janela livre do arquivador.
2. No repositório limpo com baseline acima, executar prepare-gmud.ps1 e revisar git diff --cached. A migration foi criada pelo CLI local. Seguir commit:smart, check:smart, deploy:smart -- --dry-run e fluxo oficial de execução. A migration apenas prepara a estrutura e os triggers; o cron anterior permanece ativo.
3. Com acesso administrativo PostgreSQL na VPS e CA homologada, abrir psql interativo com host direto db.ukfefrdaivqzxeeknmqr.supabase.co, banco postgres, usuário postgres, TLS verify-full e senha protegida. Executar:
   - \password marketplace_retention_archive (senha nova forte e exclusiva, digitada duas vezes, não colada no chat);
   - ALTER ROLE marketplace_retention_archive LOGIN;
   - \q
   O role não recebe permissões diretas de tabela por esta migration, apenas execução das quatro funções privadas de arquivamento. Revisar privilégios herdados de PUBLIC no banco antes de ativar. Não usar a senha de postgres no serviço.
4. Rodar /opt/marketplace-retention/configure-retention-connection.sh (solicita CA oficial e senha do role; arquivo pgpass protegido, nenhum valor impresso).
5. Executar a prévia sem persistir exclusões:
   ```bash
   set -a
   source /etc/marketplace-retention/connection.env
   set +a
   python3 /opt/marketplace-retention/retention-archive-vps.py preview
   ```
   A prévia testa até 10 unidades por categoria (algumas categorias têm multiplicador 5), grava/confere um SQLite temporário e desfaz a transação PostgreSQL, sem enviar payload ao terminal. Se zero linhas, revisar novamente quando houver registros elegíveis. A prévia não é um dry-run de consumo zero: pode criar versões MVCC revertidas, por isso a amostra é pequena.
6. Validar configuração e timer: systemctl daemon-reload; systemctl enable --now marketplace-retention-archive.timer; systemctl list-timers marketplace-retention-archive.timer. O timer não executa exclusões enquanto archive_required=false.
7. Somente após validação bem-sucedida e com o timer ativo, efetuar cutover pelo SQL administrativo autorizado: SELECT private.activate_retention_archive();. Essa única transação adquire a trava da retenção anterior, desativa o job 6 e exige confirmação da VPS. É permitido manter a retenção anterior ativa durante todos os testes.
8. Executar systemctl start marketplace-retention-archive.service; journalctl -u marketplace-retention-archive.service -n 30 --no-pager; python3 /opt/marketplace-retention/retention-archive-vps.py inspect. Verificar quantidades, integridade e o registro private.retention_archive_rules (sem consultar conteúdo sensível).

## Frequência
Diária às 03:10 BRT, proposta de iniciar depois do horário do backup integral. Para mudar, systemctl edit marketplace-retention-archive.timer, limpar OnCalendar com linha vazia e colocar o novo OnCalendar. Reiniciar somente o timer. Os limites das regras são configuráveis administrativamente em private.retention_archive_rules. Não há nova coleta a cada minuto.

## Garantias e falhas
- Transação PostgreSQL protegida, captura OLD integral antes das mutações e manifesto SHA-256. Falha de rede, disco ou conferência: sem ACK, a transação é desfeita. O role dedicado é o emissor confiável do ACK; o banco não consegue verificar fisicamente o disco remoto por conta própria.
- SQLite commit síncrono antes do ACK, leitura e verificação posterior; duplicidade de versão evitada por chave/operação/hash. Se a confirmação de commit PostgreSQL se perder, outra execução é segura e o arquivo permanece; o ledger registra tentativas de arquivo, não uma confirmação distribuída infalível.
- Metadados do arquivo mantidos na base local; não há uma segunda tabela persistente de payloads no Supabase. Controle de acesso, espaço em disco e backup do SQLite também exigem administração. Falha após cutover não reativa exclusões antigas sem arquivo; corrigir o arquivador e reexecutar.
- Arquivo não restaura automaticamente versões: recuperação exige procedimento controlado e análise de vínculos. Histórico já purgado antes do cutover não é recuperado automaticamente. Guardar o dump anterior à limpeza fora da rotação caso ainda esteja disponível. O arquivo cresce e contém informações comerciais/pessoais, inclusive conteúdo de logs; proteger acesso e definir futuramente retenção do arquivo conforme necessidade e obrigações.
- Se novos tipos de chave (compostas, identificadores fora da convenção) forem necessários, homologar o adaptador antes de cadastrar a origem.

## Homologação
Testes locais Python: criação dinâmica, verificação SHA, deduplicação e versões, falha impede ACK/COMMIT, ordem de confirmação. Teste PGlite PostgreSQL com esquema sintético: captura de atualização/exclusão/cascata, rollback da prévia, recusa de COMMIT sem ACK, troca do cron, execução com ACK. As permissões TRIGGER/DELETE nas sete tabelas e a PK foram conferidas em produção somente leitura. O ambiente real, função real com dados de produção, conexão e filesystem da VPS ainda exigem a prévia operacional. Não houve deploy, commit nem mudança no Supabase nesta preparação.
