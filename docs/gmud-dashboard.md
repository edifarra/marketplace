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
Na VPS autorizada, `--vps` inclui medições reais do host; o argumento `--apply` efetivamente grava a configuração no Supabase e requer autorização operacional e credenciais protegidas. O comando substitui o snapshot completo, por isso fornecer todas as medições vigentes. Sem agendamento ou chamada automática a provedores nesta GMUD. A integração e o agendamento dos coletores oficiais de Supabase, Vercel e Cloudinary, e a instalação do coletor VPS, precisam de validação de quotas, escopo, acesso e frequência antes da produção. A interface e o importador ficam preparados; até a primeira medição válida, apresenta indisponível.
