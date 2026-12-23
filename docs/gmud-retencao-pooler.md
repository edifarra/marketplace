# GMUD complementar — conexão da retenção pelo pooler de sessão

Baseline: c9711b884393648d9e7d2ce2ff5c568c54d6c6e8.
A instalação anterior e o job de retenção original permanecem intactos até ativação explícita.

## Decisão de segurança
O PostgreSQL gerenciado atribui USAGE no schema net e permissões nas duas tabelas pg_net a PUBLIC. A conta postgres não é dona desses objetos e não tem grant option. A abordagem original de habilitar LOGIN do marketplace_retention_archive criaria nova credencial com essas permissões herdadas. Mantemos o role NOLOGIN e reutilizamos somente a conexão administrativa do backup da VPS, que já existia, mediante pgpass protegido, TLS verify-full e troca imediata de identidade via SET ROLE. A migração altera apenas a opção SET de uma membership preexistente (INHERIT FALSE). Não faz a ativação, não cria senha, não altera o pg_net, não desabilita o cron.

SET ROLE limita as permissões ativas do código; não é uma contenção criptográfica da credencial administrativa. O serviço root continua tendo acesso à mesma credencial administrativa que o backup. O agente SentinelX (usuário separado, sem sudo) não deve receber acesso a /root, /etc/marketplace-retention, /opt/marketplace-retention ou ao SQLite. Não habilitar LOGIN para o role dedicado. Não imprimir pgpass, URL com senha nem dados arquivados. Rotação da senha do backup exige reconfigurar o arquivador usando o pgpass atualizado. O certificado deve vir do dashboard oficial Supabase.

## Instalação complementar
1. Obter certificado oficial do Supabase (Database Settings / SSL Configuration) e transferir para /root/marketplace-retention-gmud/supabase-ca.crt.
2. Confirme a autenticação com psql em modo verify-full, nunca require como fallback. Host aws-1-us-east-2.pooler.supabase.com, porta 5432, banco postgres, usuário postgres.ukfefrdaivqzxeeknmqr.
3. Aplicar migration pelo Smart Deploy vigente. A migration não ativa a nova retenção.
4. Transferir scripts atualizados do repositório ou pacote homologado:
   ```bash
   install -m 0700 /root/marketplace-retention-gmud/retention-archive-vps.py /opt/marketplace-retention/retention-archive-vps.py
   install -m 0700 /root/marketplace-retention-gmud/configure-retention-pooler.py /opt/marketplace-retention/configure-retention-pooler.py
   python3 /opt/marketplace-retention/configure-retention-pooler.py --ca /root/marketplace-retention-gmud/supabase-ca.crt
   set -a
   source /etc/marketplace-retention/connection.env
   set +a
   python3 /opt/marketplace-retention/retention-archive-vps.py preflight
   python3 /opt/marketplace-retention/retention-archive-vps.py preview
   ```
   O configurador lê somente o registro correspondente ao host, porta, banco e usuário do pgpass original protegido, sem mostrar senha. A prévia desfaz a transação PostgreSQL após gravar e validar arquivo temporário.
5. Validar timer conforme GMUD anterior, ativar de forma atômica via private.activate_retention_archive() apenas após preview real e timer ativo, então executar a primeira coleta e verificar os resultados.
6. Não alterar PM2, Vercel, processos financeiros nem regras elegíveis originais.

## Testes
Os testes Python existentes de captura e confirmação foram executados novamente; a mudança de sessão pooler exige homologação real com o certificado do projeto. O controle de acesso e a ausência de LOGIN devem ser verificados após a migration.
