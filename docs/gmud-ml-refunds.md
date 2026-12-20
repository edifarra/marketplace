# GMUD — Conciliação financeira de reembolsos Mercado Livre

Baseline de homologação: `7ed8e49c994f8e4201840259a600ae671ba50e52`.

## Escopo

* Central de Reclamações e Devoluções → Devoluções → Conciliação de reembolsos ML.
* Somente leitura dos pagamentos oficiais e dos extratos de liquidação já importados, por conta e por data da venda (desde 01/10/2026, BRT). Pagamentos sem venda vinculada ficam em uma seção independente, com data de aprovação se disponível. Não dependemos da presença de um caso de devolução para demonstrar a evidência financeira.
* Vendas, líquido comercial original, indicadores do dashboard, status dos casos, estoques, worker, migrations e registros persistidos permanecem inalterados. Nenhum caso é criado artificialmente. Nenhuma chamada nova às APIs do marketplace, polling ou sincronização adicional.
* Uma consulta explícita aplica paginação e lotes, autenticação existente da Central e escopo por conta; falhas de consulta não são tratadas como lista vazia.

## Critérios

* Identidade oficial de conta, pedido, pagamentos, envio (quando aplicável) e moeda. A confirmação exige pedido cancelado (quando vinculado), pagamentos integralmente reembolsados segundo o status oficial, versões coerentes entre pedido e pagamento e prova de crédito e estorno integral do bruto de cada pagamento no extrato. Tentativas rejeitadas/canceladas só são excepcionadas se comprovadamente sem recebimento.
* A data financeira é a registrada pelo extrato; não é inventada hora nem data de efetiva liberação. É possível incluir uma data de extrato anterior ao dia registrado da venda se a identidade oficial for exata.
* Somente a fotografia oficial completa mais recente por dia BRT é considerada. Não são somados relatórios sobrepostos; preservam-se multiplicidades de ocorrências dentro da mesma fotografia. Ambiguidade entre versões/datas fica pendente.
* Cobertura contínua até o dia completo da versão observada do pagamento e dias completos subsequentes disponíveis. Uma fotografia que termina durante o dia não prova o fechamento daquele dia. A interface mostra até quando a cobertura está comprovada; novos movimentos ou atualizações podem exigir nova conferência.
* Saldo confirmado exige estorno do bruto, saldo residual não positivo explicado em centavos pelos encargos oficiais, sem discrepâncias de classificação. Fretes só entram com identidade comprovada; rendimentos avulsos SETTLEMENT não são vendas nem reembolsos. Mediações não são consideradas conciliadas, nem transformadas em zero.
* Tarifas remanescentes são despesas do reembolso, não alteração do líquido comercial original. A consulta mostra os movimentos que sustentam o resultado, o identificador do relatório e a cobertura.

## Homologação de leitura — 20/12/2026

Janela de vendas desde 01/10/2026, dados oficiais disponíveis no momento da conferência:

| Conta | Reembolsos vinculados confirmados | Zerados | Despesa residual | Resultado residual |
|---|---:|---:|---:|---:|
| ML-ED | 43 | 38 | 5 | -R$ 127,23 |
| ML-GI | 34 | 25 | 9 | -R$ 184,20 |
| ML MEI | 0 | 0 | 0 | R$ 0,00 |
| Total | 77 | 63 | 14 | -R$ 311,43 |

O total residual é composto por R$ 127,39 de fretes e R$ 184,04 de tarifas de marketplace. Três mediações (duas ML-ED, uma ML MEI) permanecem em aberto. Há também um pagamento reembolsado sem venda vinculada, comprovadamente zerado, tratado separadamente. Esses resultados correspondem ao recorte de reembolsos e não representam uma nova certificação de todas as vendas de todos os marketplaces.

Os dados reais foram consultados exclusivamente em leitura e não integram os arquivos de teste. Os testes usam dados sintéticos.

## Validação e publicação

`node --test tests/mercado-livre-refund-reconciliation.test.mjs`

A homologação do núcleo e a leitura dos dados reais foram concluídas. O checkout de trabalho usado para a alteração possui apenas os arquivos relevantes, sem dependências do Next.js; a verificação completa de TypeScript, build e renderização autenticada ainda deve ser executada no checkout oficial. A validação em produção e eventual publicação dependem da autorização de GMUD e do fluxo Smart. Não executar backfill, restart ou alteração do banco por conta desta implementação.
