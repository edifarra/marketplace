# Worker com notificações PostgreSQL

A configuração padrão mantém o polling anterior. Para ativar o modo novo, configure apenas na VPS:

| Variável | Valor |
| --- | --- |
| `MARKETPLACE_WORKER_QUEUE_MODE` | `notify` |
| `MARKETPLACE_WORKER_LISTENER_DATABASE_URL` | URL PostgreSQL sem parâmetros, com conta dedicada de privilégio mínimo e conexão direta ou pooler em modo sessão |
| `MARKETPLACE_WORKER_LISTENER_CA_FILE` | Caminho absoluto da CA oficial do Supabase |

A conta do listener precisa de LOGIN e CONNECT. Ela não precisa de acesso às tabelas ou RPCs das filas. A configuração atual do worker continua responsável pelas chamadas PostgREST. Valide a autenticação do listener e a identidade do servidor com a CA oficial. Mantenha a URL no armazenamento de segredos da VPS.

O listener usa uma sessão para os dois canais. O heartbeat SQL consulta apenas `SELECT 1`. O polling de segurança começa no startup, com o primeiro tick após 60 minutos, independentemente dos sinais. Cada assinatura inicial ou reconexão bem-sucedida aciona ambas as filas. A chegada de um sinal durante uma captura vazia mantém a fila agendada para nova captura.

Retentativas futuras tornam-se elegíveis pelo relógio do banco. Sem outro sinal, podem aguardar o próximo polling mais o tempo de processamento do trabalho acumulado. As verificações de fotos continuam na captura de saída e seguem a mesma regra de acionamento. Os horários das verificações de fotos são os limites inferiores de elegibilidade.

## Implantação e retorno ao polling

Confirme a baseline de produção, o journal, a ausência de execução concorrente e o SHA autorizado. Use o Smart Deploy para aplicar a migration oficial, atualizar o commit de produção e sincronizar os destinos classificados. O worker anterior continua válido com os triggers instalados. Prepare as variáveis na VPS antes de ativar o modo e confirme no PM2 a assinatura dos dois canais, a recuperação do backlog e a continuidade dos agendamentos. Como o lockfile mudou, a atualização do worker exige instalação com `npm ci` e reinício pelo PM2.

Para retornar ao polling anterior, configure `MARKETPLACE_WORKER_QUEUE_MODE=poll` e reinicie o mesmo processo com `pm2 restart marketplace-worker --update-env`. Os triggers podem permanecer durante o retorno. Se for necessário removê-los, aplique uma migration de reversão pelos mecanismos oficiais, removendo os dois triggers e depois a função. Os registros e as capturas permanecem preservados.

## Medição

Compare janelas equivalentes de pelo menos sete dias, segmentadas por fila e volume processado. Conte capturas e capturas vazias pela RPC e pelo corpo da resposta quando disponível. Conte o tamanho de dois bytes como indício de retorno vazio quando não houver corpo. Compare a distribuição de atraso entre criação ou elegibilidade e início do processamento, além de retentativas e erros. Use os logs do worker para correlacionar lotes, reconexões e memória. Use estatísticas do Supabase para conexões, atividade PostgreSQL e Log Ingestion, separando logs da API dos logs do PostgreSQL. O heartbeat representa até 1.440 consultas leves por dia com uma sessão contínua. Ele não entra na contagem de capturas de filas.
