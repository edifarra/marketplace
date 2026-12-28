# GMUD — Módulo Financeiro V2

Baseline confirmada: 0f1ae4c85d6a1b27d249895aeed0dbc24748f755.

## Escopo
- Cabeçalho azul do menu, abas abaixo, conciliação com bordas arredondadas.
- Geral: agregações por competência e grupo calculadas no banco; sem transferência das linhas de extrato.
- Despesas: totais de todos os meses em formato agregado; detalhes e categorias sob demanda, cache em memória da tela, cinco meses na linha do tempo. CRUD existente preservado.
- Extrato: resumo mensal de todas as contas, filtro local por clique ou seletor, descrição em português, ícone de marketplace, vínculo e valor. Detalhamento de dez dias por janela, com data de referência fixa durante a navegação.
- Fila financeira: mesmos dois coletores de ML por conta; SP-ED e SP-GI usam apenas carteira, sem aplicar valores nas vendas. Intervalo explícito, deduplicação existente, isolamento das fontes e retentativas preservados. O vínculo é consultado pelas evidências existentes, sem criar vínculos por aproximação.
- Status: consulta compacta do histórico a cada 15 segundos durante a solicitação; nenhuma busca de novos dados financeiros pela tela monitorada até resultado confirmado. Fonte concluída com ressalvas conserva a indicação; falha não libera nova carga automática. Nenhum polling permanente.
- A migration só amplia a RPC existente e cria funções de leitura restritas a service_role; não cria tabelas nem tarefas periódicas. A consulta mensal mantém as regras contábeis e os relatórios Dinheiro em Conta.

## Homologação e publicação
- Testar SQL isoladamente, validação das cinco contas, idempotência e permissões.
- Executar Smart Check com diff da baseline, typecheck e build.
- Publicar pelo Smart Deploy vigente: migration antes do frontend e atualização da VPS/worker, sem alteração de dependências.
- Validar em produção somente após o deploy confirmado: solicitar período pequeno, aguardar status individual, conferir totais e vínculos, verificar que navegar para outro mês ou +10 dias só consulta dados novos, e que o worker continua saudável.
- Em caso de falha, não reaplicar migrations nem reverter registros financeiros. Preservar evidências e usar o fluxo de correção do Smart Deploy.
