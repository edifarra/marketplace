# GMUD — Smart Deploy V2: desenvolvimento separado da publicação

## Estado

Homologação isolada. Sem alteração da main, Vercel, Supabase, VPS, GitHub Actions,
permissões, segredos ou estado de deploy de produção. O fluxo vigente continua sendo
o único autorizado para publicar. A V2 ainda não é um executor operacional.

## Problema comprovado

- O commit atual exige `.smart-deploy-state.json`, uma evidência local ignorada pelo
  Git. Um clone/ambiente novo não consegue nem registrar uma correção.
- O checkout canônico, lock e journal são locais; o journal bloqueia um novo
  alvo corretamente, mas exige intervenção quando o runner não está acessível.
- O Vercel decide se deve construir por meio do manifesto cumulativo e dos
  trailers do commit. Não remover esse contrato.
- O worker executa o importador financeiro por subprocesso; a detecção por
  imports estáticos não enxergava as dependências desse CLI.
- O repositório da aplicação é público. O controle operacional não deverá
  publicar credenciais, recibos operacionais ou estado nele.

## Fluxo simplificado

### Desenvolvimento — sem estado nem segredos de produção

Em uma branch `gmud/*`, adicionar exclusivamente arquivos da alteração:

```bash
npm run commit:smart -- --candidate -m "Descrição da alteração"
npm run check:smart -- --candidate
npm run plan:smart:candidate
```

O commit tem o trailer exclusivo `Smart-Deploy-Candidate: v2`. Não gera manifesto,
não lê o estado local, não faz push e não autoriza Vercel/Supabase/VPS. A base do preview
é de desenvolvimento, não uma afirmação sobre produção. O comando legado permanece
igual e rejeita um candidato tanto em dry-run como em execução.

### Preparação de uma publicação — somente no controlador autenticado

1. Obter o ledger remoto e reler o main real. Verificar que correspondem e que não
   existe uma publicação ativa. Não inferir baseline pelo HEAD nem pelo último
   commit que apareceu no GitHub.
2. Validar árvore imutável e ancestralidade do candidato; usar a classificação
   cumulativa e inventário de migrations existentes, sem editar migrations antigas.
3. Criar o commit-envelope local, descendente direto do candidato, com apenas
   `.smart-deploy-plan.json` e trailers tradicionais, usando o gerador já existente.
4. Gerar plano V2 com base, main observado, SHA do envelope, árvore, lista de
   arquivos, impactos e versões/blobs das novas migrations. Seu SHA-256 vincula
   a autorização ao alvo exato; o envelope não é autorização de publicar.
5. Validar testes/compilação sem segredos de produção. Exigir aprovação humana
   autenticada do plano e do SHA do envelope. O controlador deve recalcular o
   plano a partir do checkout aprovado, não aceitar um JSON vindo da branch.

### Execução e recuperação

O controlador central, ainda não provisionado, deve usar a identidade de
produção autorizada para reaproveitar os adaptadores existentes (migration CLI,
Git push não forçado, confirmação Vercel, atualização/validação do worker).
O código candidato nunca recebe credenciais de implantação ou de ledger.

O núcleo V2 usa um armazenamento CAS e recibos verificados:

- O ledger privado persiste a reserva exclusiva **antes** de qualquer mutação.
  A gravação é um append que deve descender exatamente da revisão lida.
  Uma corrida, falta de estado ou resultado ambíguo interrompe a execução.
- Aplicar migrations autorizadas e confirmar o histórico **antes** de publicar
  main. Depois confirmar Vercel e worker apenas quando impactados.
- Registrar recibo depois de observar o resultado efetivo. A ausência de um
  recibo não é prova de que a ação não ocorreu. Se uma resposta se perder,
  verificar o provedor antes de tentar de novo.
- Após interrupção, não substituir o alvo ativo por outro. Confirmar pelo
  orquestrador que a execução anterior terminou, exigir nova aprovação para o
  mesmo digest e reassumir com um novo ID de execução. Evidências anteriores
  são revalidadas em leitura. Sem prova, não reiniciar nem reaplicar cegamente.
- O baseline só avança atomicamente com o encerramento quando todos os
  componentes impactados foram comprovados. Componentes sem impacto mantêm
  seus próprios SHAs/recibos, mesmo quando main avança.
- Não existe TTL de liberação automática, push forçado ou bootstrap por HEAD.

## Controle central proposto e pré-requisitos de ativação

Usar um **repositório privado operacional separado** para o ledger (branch
`smart-deploy-state`, árvore contendo exclusivamente `state.json`). O histórico
Git é append-only; proibir alteração por outros atores, force-push e exclusão
da ref. Segredos não pertencem ao JSON. O transporte não tem operação de criação
de baseline: inicialização exige ato único de reconciliação, com evidência
autêntica de implantação anterior e aprovação específica. Manter o arquivo
legado intacto até a transição efetiva.

Proposta para orquestração: workflow GitHub Actions manual, privilegiado e
executado somente a partir de código controlador revisado e protegido. O
ambiente de produção deve exigir aprovação do titular e limitar a branch
autorizada. O repositório público da aplicação permite avaliar a proteção de
ambiente; o ledger e as credenciais permanecem privados. Se as regras e o
isolamento não puderem ser comprovados, não ativar: usar um controlador privado
com uma forma de autorização humana equivalente. Não acionar por push de PR,
`pull_request_target` ou código não confiável. Não depender de GitHub Enterprise,
contratação adicional ou configuração paga sem consultar o titular.

Durante a futura implantação, confirmar:

1. Proteções do repositório/controlador, atores autorizados, runner confiável,
   permissões mínimas e concorrência serializada. Não conceder segredos ao job
   que compila ou testa fontes de candidatos.
2. Credenciais de escopo mínimo, sem copiar chave SSH root existente, sem
   desativar TLS/known_hosts, sem expor acesso em argumentos, logs ou estado.
   Manter credenciais do worker/listener na VPS e preservar modo notify.
3. Prova do main, aliases Vercel e deployment promovido, histórico de migrations
   integral e execução efetiva do worker (não apenas checkout ou PM2 online).
   Evidência de nascimento e versão do runtime deve ser homologada com o
   mecanismo atual de supervisão; não presumir a identidade pelo SHA local.
4. Plano de inicialização do ledger com os quatro recibos reais, validação
   isolada de todos os adaptadores e aprovação explícita da desativação do
   processo local antigo. Nunca permitir os dois executores de produção ao
   mesmo tempo.
5. Primeira publicação controlada da própria V2 via fluxo legado autorizado,
   sem incorporar automaticamente a correção financeira pendente; em seguida,
   validar uma GMUD pequena e a retomada após interrupção.

## Limites desta etapa

- `smart-central-release.mjs`, `smart-central-git-store.mjs` e
  `smart-central-controller.mjs` são núcleo/contratos. O controlador não está
  conectado a credenciais, GitHub Actions ou adaptadores de produção.
- A criação de envelope no núcleo é exercitada em repositórios descartáveis.
  Seus inputs de estado e aprovação só são confiáveis em um futuro controlador
  autenticado. O teste não atesta a autenticidade de um estado real.
- A validação de esquema do ledger não substitui a política de acesso do
  repositório privado nem prova recibos. Nenhum ledger remoto real foi criado.
- O modo candidato não publica, nem deve ser enviado à main. Ele reduz o
  bloqueio de desenvolvimento; publicação autônoma exige as etapas anteriores.
- O plano legado e a lógica de Vercel ignore foram preservados. O impacto de
  subprocessos do worker foi corrigido na classificação; não há mudança no
  importador financeiro nesta branch.
