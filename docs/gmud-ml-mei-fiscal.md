# GMUD — Faturador Mercado Livre (ML-MEI)

## Estado desta branch

Primeira etapa, **não aprovada para produção**. Leitor fiscal por conta, diagnóstico somente leitura, bloqueio da ação DC-e na ML-MEI e identificação da pendência na tela Vendas. Nenhuma emissão ou alteração fiscal em execução; cadastro fiscal persistente, escrita fiscal, emissão automática, webhook invoices e impressão conjunta ainda não implementados/homologados.

## Piloto

- Conta ML-MEI, série 2 configurada no faturador Mercado Livre; manter as contas CPF e Shopee inalteradas.
- SKU 1374PP: consultar os dados já gravados no ML, sem assumir a origem nem copiar NCM/CEST para outros SKUs.
- Executar no checkout homologado com variáveis do projeto:
  `npx tsx --require ./scripts/register-server-only.cjs scripts/check-ml-mei-fiscal.ts 1374PP ORDER_ID SHIPMENT_ID ITEM_ID`
- Validar que o pedido e o envio da primeira NF-e retornam a mesma nota de venda autorizada. O leitor não baixa etiquetas nem emite documentos; a renovação OAuth segue a infraestrutura existente.
- Teste unitário: `npx tsx --test tests/mercado-livre-fiscal-reader.test.ts`.
- Verificar resposta real, permissões fiscais, opt-in e preferência DANFE; se houver 401/403/404/429/5xx, diagnosticar, não emitir nota com base nesse erro.

## Implementação restante

1. Cadastro fiscal por SKU/conta com dados aprovados: NCM, CEST quando aplicável, unidade, origem, CSOSN, FCI/ex TIPI opcionais e pesos existentes. Preferir dados já validados no ML; não preencher por inferência a partir do título. Verificar as associações item/variação.
2. Consultar GET /items/fiscal_information/{sku}; usar POST /items/fiscal_information na criação e PUT /items/fiscal_information/{sku} na atualização confirmada. Validar retorno e can_invoice antes da venda.
3. Reutilizar o processamento de vendas e a fila existente. Restringir ao seller ML-MEI, pedidos pagos e elegíveis, sem faturamento retroativo. Agrupar carrinho corretamente; Full deve respeitar emissão pelo operador. Exigir autorização explícita para ativar automação em produção.
4. Antes de POST /users/{seller_id}/invoices/orders, consultar notas por pedido/envio e validar todos os itens, vendedor, pacote e estados. Usar lease/idempotência durável por conta e pedido/pacote. Nunca reenviar automaticamente após timeout/erro ambíguo; reconciliar e encaminhar pendências. Não confundir NF-e de venda com devolução, CT-e ou DC-e.
5. Reutilizar webhooks e rotinas de expedição. Receber eventos invoices; confirmar autorização fiscal e estado logístico independente. Consultar apenas pendências. Salvar identificador/status/chave/protocolo necessários, sem logs de XML ou dados pessoais.
6. Reusar GET /shipment_labels e a configuração de impressão existente. Confirmar com a primeira venda se o PDF já contém o DANFE simplificado; caso contrário usar recurso oficial de DANFE confirmado em homologação. Não inventar etiqueta, não marcar impressão como concluída se houver falha.
7. Homologar venda unitária, carrinho, NF-e existente, falha/timeout, reprocessamento e concorrência; preservar CPF/Shopee, FLEX e outras rotinas. Rodar typecheck, testes e build. Publicar somente pelo fluxo oficial de Smart Deploy após autorização.

## Referências oficiais

- https://developers.mercadolivre.com.br/pt_br/envio-dos-dados-fiscais
- https://developers.mercadolivre.com.br/pt_br/registre-o-seu-aplicativo/api-fiscal-faturamento-de-venda
- https://developers.mercadolivre.com.br/pt_br/obtendo-nota-fiscal
- https://developers.mercadolivre.com.br/pt_br/mercado-envios-2
