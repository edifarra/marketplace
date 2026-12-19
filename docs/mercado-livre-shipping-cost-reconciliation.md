# GMUD — Frete convencional e rendimentos Mercado Pago

## Evidência e segurança

A API de pagamentos omitiu o custo logístico em três pagamentos cujo débito bruto de frete consta no extrato:
ML-ED 2000020254714154 (R$ 36,49), ML-GI 2000019857147966 (R$ 30,49), ML-GI
2000020168436946 (R$ 54,57). O terceiro compartilha o envio entre quatro pedidos.

O processamento de payments recebe respostas oficiais de todos os pagamentos da ordem.
captureMissingShipmentCost só considera captura íntegra e pedidos pagos BRL, sem
estorno, com modalidade local convencional xd_drop_off comprovada e sem custo logístico
já informado. A presença de cobrança shipping, inclusive zero, bloqueia o complemento.
FLEX e as cobranças anteriormente corretas não mudam. Quando a observação anterior
está comprovada e a versão dos pagamentos é a mesma, reutilizá-la evita novo GET.
Se o extrato já confirma custo zero, não há custo faltante.

Usa /shipments/{id}/items e, no pacote, /packs/{id} para verificar a composição
antes de /shipments/{id}/costs. O custo do vendedor deve ser o do próprio seller em
senders[].cost; receiver.cost deve coincidir com o frete do comprador já incorporado
ao líquido dos pagamentos (shipping_amount) mais créditos separados SETTLEMENT_SHIPPING
com vínculo exato à conta, envio e pedido integrante do pacote. O débito bruto
no extrato deve corresponder à soma desses dois custos finais; gross_amount não
é custo do vendedor. Deduzir do líquido comercial apenas o custo do vendedor
mais o frete do comprador já incorporado; créditos separados não foram incluídos
no líquido dos pagamentos e não devem ser deduzidos novamente.

Evidências da consulta de leitura de 19/12/2026 (valores em reais):

| Conta/envio | Débito bruto extrato | Custo vendedor API | Frete incorporado MP | Crédito separado extrato | Ajuste comercial | Líquido venda/pacote |
|---|---:|---:|---:|---:|---:|---:|
| ML-ED / 48851319101 | 36,49 | 10,50 | 25,99 | 0,00 | 36,49 | 14,73 |
| ML-GI / 48667467783 | 30,49 | 10,50 | 0,00 | 19,99 | 10,50 | 14,73 |
| ML-GI / 48812352753 | 54,57 | 39,58 | 0,00 | 14,99 | 39,58 | 53,51 (4 pedidos) |

Os valores seller.cost foram confirmados na VPS; falta confirmar receiver.cost
e a captura integral no candidato revisado. O primeiro candidato foi reprovado
por equiparar custo final do vendedor ao débito bruto. No pacote, o crédito de
R$ 14,99 pertence a outro pedido do mesmo envio; o ajuste comercial é alocado
ao pedido cujo extrato contém o débito, sem mudar os lançamentos individuais.
O crédito de R$ 19,99 apareceu em dois relatórios, mas tem o mesmo SOURCE_ID:
uma única movimentação. Para pacote, exige extrato associando todo o débito bruto a um
único pagamento da ordem, e demais pedidos do envio com custo zero e líquido
confirmado. Qualquer ausência, multiplicidade ambígua, identidade conflitante,
falha da API, valor divergente ou estorno impede a dedução complementar. Não cria
custos fictícios nem altera valores originais da API de pagamentos. O novo campo
shipment_cost_proof no snapshot existente guarda evidência distinta de envio;
a interface aplica o complemento uma única vez, validando o grupo integral e
descartando a dedução quando chega uma cobrança logística oficial. Um custo sem extrato só pode ser provisório em envio de pedido único quando todo o custo do comprador já constar no líquido dos pagamentos (ou for zero); divergência ou falta de evidência não gera dedução.

**O endpoint de custos precisa ser homologado ao vivo antes de publicar.** No
checkout com o candidato, usando as credenciais existentes e dependências instaladas:

    .\node_modules\.bin\tsx.cmd --require ./scripts/register-server-only.cjs scripts/validate-mercado-livre-shipping-cost.ts

A validação é restrita aos três pedidos, somente leitura, sem refresh de OAuth,
sem fila, sem gravação de dados, e retorna somente valores/identificadores
necessários. Exigir os três resultados confirmed=true, inclusive custo do comprador, custo do vendedor, débito bruto e crédito separado. Se a API tiver mudado ou
não estiver acessível, interromper publicação e investigar. Depois da publicação,
reprocessar exclusivamente os três pagamentos pelos mecanismos oficiais, validar
provas/valores individuais e o total dos quatro pedidos do pacote, e conferir
que os demais pagamentos e vendas não foram alterados. Sem migration.

## Rendimentos

A regra comum está em classifySettlementReconciliation, chamada pelo importador
para cada snapshot selecionado de qualquer conta. SETTLEMENT por si só não
identifica venda. Pares do mesmo SOURCE_ID e dia, sem referências comerciais,
com crédito e retenção compatível com as alíquotas de IR, são rendimentos de conta,
não candidatos à conciliação comercial. Campos antigos (DESCRIPTION) e recentes
(SALE_DETAIL) são admitidos. Evidência ambígua fica sem vínculo, nunca procura
vendas por coincidência. A classificação é registrada no resumo da importação
(reconciliation.income), em centavos, sem reescrever CSV, IDs, valores, precisão
de data, snapshots ou histórico de importação. Os pares já importados são
avaliáveis com a mesma função sobre o snapshot selecionado.

Auditoria de leitura: ML-ED 53 pares, bruto R$ 74,97, IR R$ 16,89, líquido R$ 58,08.
ML-GI 54 pares, bruto R$ 43,65, IR R$ 9,84, líquido R$ 33,81. Nenhum deve ser
conciliado a venda. ML-MEI usa a mesma regra; importação real do extrato ainda
bloqueada pelo HTTP 404 no endpoint de configuração. Não inventar extrato.
