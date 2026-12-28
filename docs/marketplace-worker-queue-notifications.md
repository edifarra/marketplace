# Worker com notificações PostgreSQL

A configuração padrão mantém o polling anterior. Para ativar o modo novo, configure apenas na VPS:

| Variável | Valor |
| --- | --- |
| `MARKETPLACE_WORKER_QUEUE_MODE` | `notify` |
| `MARKETPLACE_WORKER_LISTENER_DATABASE_URL` | URL PostgreSQL sem parâmetros, com conta dedicada de privilégio mínimo e conexão direta ou pooler em modo sessão |
| `MARKETPLACE_WORKER_LISTENER_CA_FILE` | Caminho absoluto da CA oficial do Supabase |

A conta do listener precisa de LOGIN e CONNECT. Ela não precisa de acesso às tabelas ou RPCs das filas. A configuração atual do worker continua responsável pelas chamadas PostgREST. Valide a autenticação do listener e a identidade do servidor com a CA oficial. Mantenha a URL no armazenamento de segredos da VPS.

O listener usa uma sessão para os dois canais. Em conexão direta, a detecção de falha usa TCP keepalive e os eventos de conexão do driver, sem consultas SQL periódicas. No Supavisor em modo sessão, o worker verifica ambos os canais por `pg_listening_channels()` a cada 60 minutos. TCP keepalive pode receber resposta do pooler mesmo se o caminho até o PostgreSQL estiver indisponível. A ausência de uma assinatura ou a falha da consulta aciona reconexão. O polling de segurança começa no startup, com o primeiro tick após 60 minutos, independentemente dos sinais. Cada assinatura inicial ou reconexão bem-sucedida aciona ambas as filas. A chegada de um sinal durante uma captura vazia mantém a fila agendada para nova captura.

Retentativas futuras por `next_attempt_at` agora emitem sinal quando inseridas ou reagendadas. Depois de drenar uma fila sinalizada, o Worker consulta a RPC privilegiada `marketplace_queue_next_delay_ms` (uma consulta compacta para essa fila) e arma o próximo despertar em memória. O horário é relativo ao relógio do banco, evitando dependência do fuso da VPS. Uma nova notificação imediata não espera por esse temporizador. Após startup/reconexão ambas as filas são drenadas e os prazos persistidos recuperados; sem trabalho futuro não é criado temporizador de retentativa. O polling de segurança de 60 minutos continua como proteção contra perda de sinal. O mecanismo de lease e deduplicação permanece inalterado. As verificações de fotos, que usam `photo_next_at` em vez de `next_attempt_at`, mantêm o comportamento anterior e continuam elegíveis na captura de saída.

## Implantação e retorno ao polling

Confirme a baseline de produção, o journal, a ausência de execução concorrente e o SHA autorizado. Use o Smart Deploy para aplicar a migration oficial, atualizar o commit de produção e sincronizar os destinos classificados. O worker anterior continua válido com os triggers instalados. Prepare as variáveis na VPS antes de ativar o modo e confirme no PM2 a assinatura dos dois canais, a recuperação do backlog e a continuidade dos agendamentos. Como o lockfile mudou, a atualização do worker exige instalação com `npm ci` e reinício pelo PM2.

Para retornar ao polling anterior, configure `MARKETPLACE_WORKER_QUEUE_MODE=poll` e reinicie o mesmo processo com `pm2 restart marketplace-worker --update-env`. Os triggers podem permanecer durante o retorno. Se for necessário removê-los, aplique uma migration de reversão pelos mecanismos oficiais, removendo os dois triggers e depois a função. Os registros e as capturas permanecem preservados.

## Medição

Compare janelas equivalentes de pelo menos sete dias, segmentadas por fila e volume processado. Conte capturas e capturas vazias pela RPC e pelo corpo da resposta quando disponível. Conte o tamanho de dois bytes como indício de retorno vazio quando não houver corpo. Compare a distribuição de atraso entre criação ou elegibilidade e início do processamento, além de retentativas e erros. Use os logs do worker para correlacionar lotes, reconexões e memória. Use estatísticas do Supabase para conexões, atividade PostgreSQL e Log Ingestion, separando logs da API dos logs do PostgreSQL. A verificação de assinaturas no pooler representa até 24 consultas por dia em uma sessão contínua. Na conexão direta esse número é zero. O polling de segurança continua independente da saúde do listener.

## Credencial e validação isolada

A conexão direta é a opção preferencial. Na VPS, verifique conectividade IPv6, a CA oficial e a validação de hostname antes de instalar o segredo. No Supavisor em modo sessão, use a porta 5432 e o nome de usuário da role com o sufixo de projeto exigido pelo pooler. Na conexão direta, use o nome da role sem o sufixo.

Após autorização específica, o operador pode criar uma role `LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 1` e conceder somente `CONNECT` ao banco do projeto. Defina a senha com entrada protegida, por exemplo com `\password` no psql, e instale o segredo somente no backend da VPS. Confira privilégios efetivos, incluindo concessões a `PUBLIC`. A role não recebe grants de tabelas, funções de negócio ou associações a outras roles. Antes da ativação, valide TLS, as duas assinaturas e uma notificação de teste sem payload comercial. O PostgreSQL não aplica ACL por canal de LISTEN/NOTIFY, por isso os sinais enviados por estes triggers permanecem sem payload.

Para repetir a integração em Linux, use PostgreSQL 16, OpenSSL, iproute2 e iptables, mais as dependências do repositório. Rode `unshare -n bash scripts/homologation/run-worker-notification-postgres.sh` a partir de uma cópia sem arquivos de ambiente de produção. A fixture sobe um servidor PostgreSQL temporário com TLS em loopback e injeta perda de pacotes somente no namespace isolado. Para exercitar a estabilidade por cinco minutos, defina `GMUD_SOAK_MS=300000`. O teste utiliza PostgREST simulado localmente para as chamadas do processo do worker.
