# GMUD Shopee financeiro V3 — candidato intermediário (não publicar)

Baseline oficial: 4c2b0f62ed836892cc47d8d1e2220dedbf397c1b.
Escopo SP-ED, SP-GI; mesmas regras. Sem alterações nas tabelas/RPCs ou na
publicação Mercado Livre. Não emitir NF-e automaticamente. A data anunciada
para liberação de invoice_values é até 01/01/2027; não pressupor que esteja
disponível no pedido não pago nem que os dados nominais sejam líquidos.

## Correções

- Corrigir captura de venda e recuperação: preço dos itens, não total pago
  pelo comprador; actual_shipping_fee_confirmed booleano nunca vira R$ 1.
  actual_shipping_fee é observado separadamente, sem presumir receita.
  Frete líquido do vendedor = buyer_paid_shipping_fee + final_shipping_fee
  (já assinado e líquido de subsídio). Não somar/descontar novamente
  actual_shipping_fee, estimated_shipping_fee ou shopee_shipping_rebate.
  Se faltar algum dos dois campos na mesma observação escrow, frete líquido
  permanece desconhecido; não usar frete comprador como substituto.
- Solicitar invoice_values na mesma chamada get_order_detail, apenas quando
  SHOPEE_INVOICE_VALUES_ENABLED=1. Ativar somente após teste real em ambas
  as contas. A variável não é ativada automaticamente por este candidato.
- Distinguir descontos do vendedor/plataforma, frete comprador, tarifas
  nominais x comissão/serviço líquidos, valor da NF-e e líquido vendedor.
  A fórmula do comunicado é verificada em centavos, sem converter valor
  fiscal ou pagamento do comprador em repasse do vendedor. Campos não
  fornecidos permanecem desconhecidos na observação; líquido confirmado
  NULL até evidência suficiente de repasse.
- Preservar observações anteriores, em especial a evidência de repasse.
  Arquivar os valores anteriores na primeira correção. Se a origem legada
  não for demonstravelmente a fórmula antiga, proteger os valores até
  conciliação oficial, ainda que a tela mostre "aguardando conciliação".
- Identidade conta/pedido explícita e atualização condicional updated_at.
  A rotina financeira não reprocessa estoque, logística, Telegram ou NF-e.
- Reusar financial_import_runs, financial_api_responses e
  financial_statement_entries. Separar extrato de carteira do repasse.
  Arquivar resposta HTTP original e snapshots idempotentes. Não somar
  observações alternativas nem fases distintas de um saque.
- get_escrow_list e get_wallet_transaction_list permanecem necessários.
  Reusar get_escrow_detail quando a evidência exata conta/pedido/liberação
  e o detalhamento de comissão/serviço estiverem completos e não houver nova
  movimentação da carteira que possa afetá-los. Investigar alterações,
  créditos/débitos de devolução, divergências e detalhes ausentes.
  Repasse e valor após ajuste não são duas entradas. Em caso de diferença,
  exigir escrow_amount original mais ajuste explícito igual ao valor final.
- Após pagamento, capturar get_escrow_detail uma vez por base comercial
  (data de pagamento, soma dos itens, total comprador); apresentar líquido
  e tarifas previstos sem criar lançamento na carteira. Reusar nas mudanças
  ordinárias de status, renovar se mudar a base; tentativa incompleta só pode
  repetir em evento posterior elegível após uma hora; sem novo polling.
  A conciliação por get_escrow_list e crédito único correspondente na carteira
  pode confirmar o líquido previsto se houver identidade, valor exato e
  cobertura da janela. Tarifas permanecem estimadas nesse caso. Ajustes,
  divergências e evidência incompleta exigem detalhe pós-release. Não há
  garantia de chamada única sob corrida entre processos concorrentes.
- O coletor V3 é executável explicitamente; permite também enriquecer vendas
  pagas históricas sem repasse, com limite de 100 chamadas de previsão por
  conta a cada execução explícita. Encaminhamento pela RPC/worker,
  agendamento, integração com qualquer dashboard adicional e publicação
  dependem da homologação real e do Smart Deploy. Não alterar a RPC do ML
  ou introduzir polling extra antes dessa etapa.

## Homologação

1. Na VPS, execute `node --input-type=module < /tmp/validate-shopee-invoice-values.mjs`
   a partir de /opt/gestao-marketplace. Apenas GET, sem refresh OAuth, sem
   alteração de dados. Compare o mesmo pedido em get_order_detail e
   get_escrow_detail, especialmente recém-pago / READY_TO_SHIP. Se não
   houver UNPAID disponível no momento, registrar a ausência da amostra.
2. Em checkout isolado da baseline exata, aplicar o patch; executar:
   `node --test tests/shopee-finance.test.mjs`, `npm.cmd run typecheck`
   (Windows) ou `npm run typecheck` (Linux), testes de worker, build e
   classificação Smart. Verificar todos os caminhos que chamam
   registerMarketplaceSale, incluindo recuperação/importação.
3. Rodar auditoria de dados armazenados sem acesso às APIs ou escritas:
   `node scripts/refresh-shopee-finance.mjs --stored-only --start=2026-10-01T03:00:00Z --end=2026-10-26T03:00:00Z`.
4. Testar consulta financeira atual real, sem
   gravação; por exemplo (usar fim real no momento, não futuro):
   `node scripts/refresh-shopee-finance.mjs --dry-run --start=2026-12-01T03:00:00Z --end=2026-12-19T23:51:20Z`.
   Comparar contagens de chamadas, IDs, repasses e ajustes; conferir
   preservação de dados e taxas reais, lacunas e diferenças comerciais.
5. Revalidar com amostras recentes das duas contas a forma e semântica
   reais do invoice_values, incluindo descontos, taxas/custo vendedor,
   estornos e mudanças após entrega. O candidato não calcula uma previsão
   de líquido a partir dos campos fiscais nem presume que as APIs
   financeiras sejam elimináveis. Fatura esperada não é NF-e autorizada.
6. Somente mediante autorização posterior: publicar Smart Deploy,
   executar importação --write; aplicar correções existentes com
   --write --apply-sales (períodos explícitos <=31 dias), confirmar
   histórico, ausência de duplicidades e revisão das exceções.
   Verificar se será conveniente estender a RPC de atualização financeira
   às contas Shopee com idempotência, controle de concorrência e retry,
   sem mudar as três contas ML já homologadas.

## Evidência real das duas contas (19/12/2026)

Os oito pedidos (quatro por conta, READY_TO_SHIP, SHIPPED, COMPLETED e
CANCELLED) apresentaram invoice_values nulo; não habilitar o recurso ainda.
get_escrow_detail respondeu HTTP 200 nos oito pedidos. Exemplos antes da
expedição, com pagamento registrado e frete efetivo ainda não confirmado:

| Conta | Pedido | Total comprador | Comissão | Serviço | Líquido previsto |
|---|---|---:|---:|---:|---:|
| SP-GI | 261219AMMMHUJB | 29,00 | 5,39 | 4,91 | 18,70 |
| SP-ED | 261220C9TMVUV2 | 122,04 | 13,86 | 21,54 | 74,60 |

A consulta dirigida de 19/12 ao pedido SP-ED, HTTP 200, e a captura da
Central do Vendedor confirmam: order_original_price, order_discounted_price
e order_selling_price = R$ 110; order_seller_discount = 0;
buyer_total_amount = R$ 122,04; buyer_paid_shipping_fee = R$ 12,04;
estimated_shipping_fee e actual_shipping_fee = R$ 12,04 no escrow (estimativa
antes do envio), final_shipping_fee = -R$ 12,04; shopee_shipping_rebate = 0.
Frete líquido = zero; 110 - 13,86 - 21,54 = R$ 74,60, idêntico ao escrow.
Os campos financeiros numéricos observados no order_income e buyer_payment_info
são preservados separadamente. O gross e desconto de produto no escrow só
são projetados juntos se a relação preço original - preço descontado =
desconto explicitamente informado for consistente e não houver devolução
ou ajuste. Não tratar devolução como desconto comercial. Em caso de
componentes adicionais, nunca usar o subtotal parcial como líquido oficial. Não confundir
actual_shipping_fee com receita de frete, nem zero pendente com custo zero.
Pedidos cancelados sem pagamento não têm previsão nem repasse confirmado.
Não foi coletada uma amostra UNPAID.

## Validação histórica do frete

44 detalhes de escrow armazenados, 27 SP-ED e 17 SP-GI: em todos
final_shipping_fee = shopee_shipping_rebate - actual_shipping_fee.
A soma assinada buyer_paid_shipping_fee + final_shipping_fee foi zero
em 42 pedidos; dois apresentaram -R$ 13,25. O núcleo reproduz os 44 casos
sem subtrair o custo de frete duas vezes. A fórmula simplificada
order_selling_price - comissão - serviço + frete líquido explica o
escrow_amount em 36/44 (23/27 ED, 13/17 GI); os demais possuem outros
componentes/ajustes. Não presumir a soma de campos potencialmente
sobrepostos (PIX, vouchers, taxas extras, devoluções); manter o líquido
oficial e sinalizar diferença quando o resumo não o explicar.

## Evidência inicial de leitura (19/12/2026)

67 vendas de dezembro, 64 com R$ 1 fictício: 38/40 SP-ED e 26/27 SP-GI;
as 67 tinham tarifas não registradas. Simulação reconheceu a fórmula
legada nas 67, sem escrever no banco. 44 pares de repasse/detalhamento
histórico foram avaliados pela nova regra: SP-ED 27 exatos, SP-GI 15
exatos e 2 ajustes comprovados. Valores finais R$ 1.500,27 e R$ 535,16.
Com as movimentações de carteira armazenadas, 43/44 foram elegíveis
para reuso (27/27 SP-ED e 16/17 SP-GI), um exigiu nova consulta. A
redução real depende da janela de cobertura efetiva; não é garantia
de economia futura.

Validação local deste candidato: 26 testes unitários do núcleo e validação
de sintaxe dos módulos .mjs; o ambiente não possui checkout completo ou
dependências do projeto, portanto typecheck/build/Smart completos ainda
são obrigatórios no checkout oficial e nenhuma publicação foi feita.
