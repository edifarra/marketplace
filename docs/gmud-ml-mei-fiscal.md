# GMUD — Faturador Mercado Livre (ML-MEI)

## Estado desta branch

Primeira etapa, **não aprovada para produção**. Leitor fiscal por conta, diagnóstico somente leitura, bloqueio da ação DC-e na ML-MEI e identificação da pendência na tela Vendas. Nenhuma emissão ou alteração fiscal em execução; cadastro fiscal persistente, escrita fiscal, emissão automática, webhook invoices e impressão conjunta ainda não implementados/homologados.

## Diretrizes funcionais aprovadas em 16/12/2026

- Reutilizar prioritariamente estruturas, campos, telas, filas, worker, webhooks e rotinas existentes; justificar tecnicamente qualquer estrutura nova. Não usar Tiny nem armazenar certificado A1 no sistema.
- Habilitação de NF-e por conta em Configurações > Marketplace, com parâmetros do emissor e impressão apresentados condicionalmente. ML-MEI é o piloto, não uma regra fixa por nome de conta. Desabilitar por padrão para demais contas; preservar DC-e e expedição Shopee. Substituir as condições fixas do protótipo antes da homologação.
- Classificação fiscal opcional em Configurações > Tipos de produtos, com exceções opcionais no SKU. Estender resolveEffectiveProduct: resolver cada campo individualmente, preferir o valor explícito do SKU e usar o padrão do tipo se ausente; distinguir zero válido, ausência e não aplicável. Não materializar os padrões em todos os SKUs. Reutilizar pesos/dimensões existentes; não presumir origem ou NCM/CEST de todos os produtos.
- **Sem polling fiscal, descoberta periódica, varredura de estoque/vendas ou nova rotina agendada.** A emissão é estimulada exclusivamente por webhook de venda/envio elegível (quando emissão automática habilitada) ou ação explícita na tela Vendas. Webhook invoices confirma/reconcilia a emissão, não dispara nova emissão indiscriminadamente. Consultar somente os recursos vinculados ao evento/clique. Retentativas técnicas na fila existente são limitadas ao trabalho já solicitado; erro ambíguo deve ser reconciliado antes de nova tentativa.
- Reutilizar a ação preparar-envio e a rota etiqueta existentes. Selecionar o documento por configuração da conta e elegibilidade remota, nunca simplesmente pelo nome da conta ou pelo status invoice_pending. Para NF-e pendente, apresentar Emitir NF-e e imprimir; se já autorizada, apresentar Imprimir etiqueta + DANFE; se em processamento, indicar aguardando autorização sem duplicar o POST. Para contas com DC-e manter fluxo atual. Nunca emitir DC-e como fallback para uma NF-e rejeitada.
- O clique e o webhook devem convergir para a mesma rotina idempotente, isolada por conta e pedido/pacote. Confirmar autorização da NF-e e liberação da etiqueta antes da impressão; usar PDF integrado oficial, com alternativa de DANFE oficial quando o integrado não estiver disponível. Reimpressão nunca emite outra nota.
- Evidência da auditoria: 9 eventos invoices da ML-MEI recebidos em 16/12/2026, todos registrados como processed e nenhum vinculado à venda; worker atual apenas reconhece o tópico genericamente. Estender o tratamento existente, não criar novo receptor.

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
3. Reutilizar o processamento de vendas e a fila existente. Restringir às contas com NF-e habilitada e pedidos pagos e elegíveis; piloto ML-MEI, sem faturamento retroativo. Agrupar carrinho corretamente; Full deve respeitar emissão pelo operador. Exigir autorização explícita para ativar automação em produção.
4. Antes de POST /users/{seller_id}/invoices/orders, consultar notas por pedido/envio e validar todos os itens, vendedor, pacote e estados. Usar lease/idempotência durável por conta e pedido/pacote. Nunca reenviar automaticamente após timeout/erro ambíguo; reconciliar e encaminhar pendências. Não confundir NF-e de venda com devolução, CT-e ou DC-e.
5. Reutilizar webhooks e rotinas de expedição. Receber eventos invoices; confirmar autorização fiscal e estado logístico independente. Consultar apenas o recurso do evento ou clique, sem busca periódica. Salvar identificador/status/chave/protocolo necessários, sem logs de XML ou dados pessoais.
6. Reusar GET /shipment_labels e a configuração de impressão existente. Confirmar com a primeira venda se o PDF já contém o DANFE simplificado; caso contrário usar recurso oficial de DANFE confirmado em homologação. Não inventar etiqueta, não marcar impressão como concluída se houver falha.
7. Homologar venda unitária, carrinho, NF-e existente, falha/timeout, reprocessamento e concorrência; preservar CPF/Shopee, FLEX e outras rotinas. Rodar typecheck, testes e build. Publicar somente pelo fluxo oficial de Smart Deploy após autorização.

## Referências oficiais

- https://developers.mercadolivre.com.br/pt_br/envio-dos-dados-fiscais
- https://developers.mercadolivre.com.br/pt_br/registre-o-seu-aplicativo/api-fiscal-faturamento-de-venda
- https://developers.mercadolivre.com.br/pt_br/obtendo-nota-fiscal
- https://developers.mercadolivre.com.br/pt_br/mercado-envios-2
