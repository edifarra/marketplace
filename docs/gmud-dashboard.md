# GMUD — Painel executivo Marketplace.Tech

Candidato de desenvolvimento adicionado à GMUD de reembolsos, sem misturar as regras de devolução com vendas. Sem alterações de migrations, dependências ou configuração do worker neste incremento.

- Quantidade: vendas efetivas (mesmo filtro de status do painel anterior), data de venda com fallback à data de criação; dia civil em America/Sao_Paulo. Mês atual e dois anteriores; linha compara até o mesmo dia civil, limitada ao último dia de meses mais curtos.
- Valores brutos: valor de produtos, sem frete; Shopee usa a projeção financeira existente, não o total pago pelo comprador. Líquido utiliza a metodologia confirmada/prevista do painel anterior. Valores sem evidência suficiente não são substituídos por zero. Crescimento com base zero e vendas positivas não tem percentual definido.
- A enviar: fila de expedição ainda sem impressão da etiqueta, incluindo pedidos elegíveis de dias anteriores. Inclui ação preparatória de emissão/organização de envio (*emit_dce*, *arrange_shipment*), exclui etiqueta já impressa, mesmo sem postagem. Agrupa envio ML por conta e shipment_id quando disponível.
- Roscas: mês atual por conta, quantidades inteiras e valores abreviados em milhares; segmentos muito pequenos têm detalhe em tooltip em vez de texto ilegível. Contas não identificadas ficam em categoria neutra, nunca atribuídas arbitrariamente a uma loja.
- Estoque: ativos = produtos com estoque positivo (regra anterior); à venda = soma do estoque positivo; zerados = estoque igual a zero. Elegíveis para avaliação = status de entrada da rotina de envio (draft, ready, publishing), não garantia de publicação.
- Importar fotos: apenas requisição POST com sessão autenticada, força coleta, organiza Drive, em seguida invoca o carregamento existente uma vez. Bloqueia segunda etapa se a coleta falhar. Não executa envio/preço automáticos nesse acionamento. Cron e automação previamente configurados permanecem inalterados. O progresso da execução manual é correlacionado por UUID; não há nova varredura de marketplaces. Como na rotina anterior, a importação depende do tempo máximo de execução da infraestrutura e não introduz uma trava distribuída de concorrência.
- Menu: desktop permanece com a navegação original; mobile abre à esquerda por botão, em sobreposição.

## Infraestrutura

A faixa consulta um único snapshot junto com settings existentes. Não usa percentuais de exemplo, nem consulta APIs externas ao abrir o painel. Sem dados válidos exibe farol cinza e —; dados VPS com mais de 1h ou dados de quota com mais de 48h, ou período já encerrado, também ficam indisponíveis. Azul <30%, verde de 30 a <70%, amarelo de 70 a <90%, vermelho a partir de 90%. Limiares são uma proposta de apresentação, não limites oficiais de cobrança.

A fonte de uso e o limite devem pertencer ao mesmo escopo e período, em unidades iguais, conforme a medição oficial da conta/plano. Não estimar a quota nem confundir o consumo de um único projeto com a quota da organização. Em Cloudinary indicar claramente qual ambiente ou conta foi medido (ou maior proporção entre ambientes). Não inserir tokens, IDs sensíveis ou credenciais no snapshot. Identificadores aceitos: Supabase.DB, Supabase.LOG, Supabase.EGR, Vercel.TRF, Vercel.FN, Vercel.EXE, VPS.SSD, VPS.RAM, VPS.CPU, Cloudinary.CRD.

Formato do JSON (estrutura sem valores de exemplo publicados):

```json
{"version":1,"metrics":{}}
```

Cada métrica aceita `used`, `limit`, `unit`, `scope`, `observedAt` e, quando aplicável, `periodEnd` (timestamp ISO). `used` e `limit` devem ser números com limite positivo. A métrica VPS.SSD mede o sistema de arquivos raiz (uso incluindo espaço não disponível); VPS.RAM usa MemAvailable; CPU usa intervalo de 1 segundo.

Validação em modo leitura/local:
```bash
npx tsx scripts/dashboard-infrastructure-snapshot.ts --file snapshot.json
```
Na VPS autorizada, `--vps` inclui medições reais do host Linux. A opção `--cloudinary` consulta somente o endpoint de leitura de uso da Admin API, usando a configuração principal e, se configurada integralmente, a reserva. Usa os créditos retornados (usage/limit), exibindo a maior proporção entre contas com indicação do escopo. Uma conta indisponível interrompe a coleta, sem atribuir o percentual da outra à totalidade. Não há chamadas automáticas, nem exposição de credenciais. O horário é o da coleta, não uma garantia de atualização instantânea da API. O parâmetro `--file` é opcional quando se usa um dos coletores.

O argumento `--apply` efetivamente grava a configuração no Supabase e requer autorização operacional e credenciais protegidas. A atualização parcial preserva as outras medições e não sobrescreve timestamps iguais ou mais recentes. Executar somente uma gravação por vez; não há trava distribuída e não se deve agendar execuções concorrentes. Uma medição ausente ou antiga permanece indisponível. Exemplo de leitura, somente em ambiente autorizado:

```bash
npx tsx scripts/dashboard-infrastructure-snapshot.ts --cloudinary
npx tsx scripts/dashboard-infrastructure-snapshot.ts --vps
```

Antes da ativação:
- Supabase: consultar consumo e limite de banco do projeto e as quotas de log ingestion/egress da organização; confirmar unidade, período e escopo. Comparar individualmente os tipos de transferência quando houver quotas distintas. Não usar métricas de consulta de logs como proxy de ingestão.
- Vercel: verificar o uso e os limites reais do plano/escopo autorizado; confrontar a saída de leitura de `vercel billing usage --json` (CLI compatível) com os dados da conta. Não presumir quotas ou nomes de medidores ausentes.
- Cloudinary: confirmar retorno real de créditos da conta principal e reserva, sem copiar credenciais. VPS: executar no host correto; chaves de escopo não devem conter informações sensíveis.
- Validar o snapshot completo e autorizar separadamente a primeira gravação e a periodicidade. Proposta: quotas diariamente e VPS a cada 30 min, com um único processo serializado; não há cron novo nesta GMUD.

Até a primeira medição válida, os indicadores permanecem cinza e sem percentual; Supabase e Vercel ainda dependem de coleta e verificação das fontes reais.

## Adequação mobile de Vendas e Chats e Perguntas

- Até 900 px, Vendas usa uma lista contínua no quadro já existente, com data/hora, conta, status, SKU (primeiro item e indicação dos demais), quantidade, auditoria de estoque, valor bruto e líquido. O líquido distingue valor confirmado, previsão oficial Shopee e conciliação pendente; não preenche lacunas com zero. O agrupamento de pedidos/pacotes, paginação e ordenação existentes não mudam.
- Os mesmos manipuladores das ações operacionais são reutilizados no desktop e no mobile; somente a apresentação muda. Os detalhes continuam a mostrar itens, cliente, histórico, valores e auditoria. Não há mudanças nas APIs de etiquetas ou de envio.
- A primeira miniatura é exibida apenas quando a foto do SKU exato já consta do payload persistido, por CDN autorizada do marketplace, em HTTPS e com carregamento lazy. Não há consultas extras ao Supabase, API de itens ou proxy de imagens para preencher a lista. Se não houver foto confiável, usa-se um ícone; a visualização das fotos nos detalhes permanece como antes.
- Um componente de expansão mobile compartilhado por Vendas e Chats e Perguntas mantém os formulários GET originais, inicialmente recolhidos, com contagem de filtros ativos. Até 900 px os controles ficam compactos; em desktop continuam expostos. Não se alteram os filtros, RPC, regras de atendimento, SLA, quadros de conversa ou o menu além da evolução já consolidada no candidato anterior.
- Validar visualmente com iPhone e Android, incluindo 320/375/390 px, filtros marcados, nomes de loja/SKU e status longos, pedidos agrupados, fotos ausentes, ação em processamento e detalhes expandidos; validar também a tabela e os filtros desktop antes de autorizar a publicação. Não houve testes em produção.


## Roteiro de homologação e publicação controlada

1. No notebook, conferir checkout limpo, SHA da main remota e SHA/alias efetivamente ativo na Vercel, além da versão operacional do worker. O plano de candidato usa a base de desenvolvimento e não comprova a produção.
2. Validar a integridade do bundle candidato com `git bundle verify` e importar em branch isolada; não enviar diretamente para main. Executar `npm run check:smart -- --candidate` e `npm run plan:smart:candidate`.
3. Confirmar estornos exclusivamente na aba Devoluções, valores brutos sem frete e líquidos conforme a metodologia existente, comparação até o mesmo dia em cada mês, estoque e contagem de expedições a enviar; verificar filtros e responsividade conforme a seção anterior. Não imprimir etiquetas reais, importar fotos ou alterar anúncios em produção durante a leitura de homologação.
4. Confirmar fontes de infraestrutura, comparar medições obtidas em leitura, não gravar configuração antes da autorização. O status de cada quota permanece indisponível se faltar evidência válida.
5. Com autorização específica de publicação, recuperar evidência do baseline operacional confirmado e aplicar o fluxo legado de Smart Deploy conforme AGENTS.md; não fabricar estado, não publicar trailer de candidato diretamente e não alterar ledger, VPS ou banco sem necessidade/autorização. Verificar deployment READY e o alias de produção depois do release.

## GMUD complementar — painel executivo V2 (base 4f8bdb2)

- O indicador principal passou a ser a fila acumulada de expedição, não a fila de impressão. Uma venda comercial paga e não postada permanece na fila mesmo com etiqueta impressa, e mesmo quando foi realizada antes do último corte. A data de venda não exclui atrasados. Quantidade, valor bruto e divisão ML/Shopee usam os mesmos pedidos comerciais, deduplicados pelo ID local; um pacote pode conter mais de um pedido.
- Até 15:59:59 BRT em dia útil, mostra esse dia; às 16:00 passa ao próximo dia útil, mantendo pendências. Sábado, domingo e feriados conhecidos mostram o próximo dia útil. Inclui calendário fixo nacional, SP (09/07), Guarulhos (08/12), Sexta-feira Santa e Corpus Christi, segundo [calendário federal de 2026](https://www.gov.br/gestao/pt-br/assuntos/noticias/2025/dezembro/confira-o-calendario-oficial-de-feriados-nacionais-e-pontos-facultativos-em-2026/) e [manual municipal de Guarulhos](https://portaldoservidor.guarulhos.sp.gov.br/openFile.php?arq=%2Ffiles%2Fapostilas%2F_legislacao.pdf). Pontos facultativos não são automaticamente feriados; se uma data não for conhecida pelo calendário, o corte normal de 16h carrega a pendência. Um refresh do painel aberto ocorre no próximo corte, sem polling.
- Exclui pedidos cancelados/não pagos ou com sinais oficiais de postagem. No ML, respeita dia civil de liberação / buffering e SLA futuro quando o transporte está bloqueado; não adianta expedição de pedidos com liberação futura. No Shopee, `ship_by_date` é prazo máximo: não é evidência de que um pedido READY_TO_SHIP esteja impedido de ser despachado antes. Preserva as regras existentes de identificação de postagem e não chama APIs remotas de marketplaces.
- O financeiro usa `marketplace_payment_finance` e a mesma validação de vínculo e custo de envio da tela de Vendas; lê pagamentos em lotes, complementa somente membros de envio necessários para prova de custo; não realiza backfill nem gravação. Produtos usam montante comercial dos pagamentos (sem frete) quando o vínculo é comprovado, inclusive pagamentos em mediação sem reembolso; a base comercial do pedido é fallback explícito quando não há comprovação pelo pagamento. O líquido usa a metodologia homologada, sem usar zero técnico, reembolso ou mediação como líquido confirmado. O líquido apurado inclui previsão oficial Shopee quando disponível e é explicitamente parcial se houver pedidos sem líquido comprovado. Shopee `TO_RETURN` é tratado na tela exclusiva de devoluções. Pedidos ML pagos em buffering entram nas vendas do mês/dia, mas respeitam sua liberação na fila de expedição.
- Visual: um único quadro de resumo, primeira linha expedição com divisão por marketplace, seguida de vendas do dia e do mês; rótulos e valores de mesma hierarquia, gráficos em pares por coluna e legendas ampliadas. Em telas estreitas os dois grupos empilham para não reduzir fontes ou romper os montantes; o menu existente permanece intacto. Estoque integra rótulos e valores na mesma linha em desktop.
