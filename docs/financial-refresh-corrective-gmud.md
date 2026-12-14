# GMUD corretiva: reaproveitamento de extratos financeiros

Status: candidato local; publicação e produção dependem de aprovação separada.

Base main verificada por fetch: 603358b295329d1acbdbf5d16ede0bd8640e1c19.
Baseline Smart Deploy preservado: 2dcd498552fe676dab94575bde8d4f0df6c8ae6a (estado confirmado existente).

## Evidências somente leitura

Atividade 98504ccb-c0d4-4fbd-a5cd-3a76ae9e7a5c: retry, attempt_count 3, next_attempt_at 2026-12-13T22:43:48.496Z na consulta inicial. Nenhum reenvio ou alteração operacional foi executado.
Relatórios ED 104665552 e GI 104665553: pending na primeira execução e processed na segunda. Ambos retornaram begin_date 2026-10-01T03:00:00Z e end_date 2026-11-02T02:59:59Z para fim solicitado exclusivo 2026-11-01T03:00:00Z. A segunda execução gerou desnecessariamente 104665557/104665559. Contagem observada: 1099 entradas históricas (983 anteriores e 116 novas observações já importadas pelo worker).

## Alteração

- Normaliza o limite permitido ao encerramento do dia BRT do fim solicitado, inclusive quando o fim é meia-noite. Exige início exato, cobertura do corte e geração posterior ao corte; rejeita cobertura insuficiente, excessiva ou antiga.
- Reutiliza processed e aguarda pending/processing/in_process. Falha definitiva não gera automaticamente outro relatório. Evidência de POST aceito impede repetição durante atraso da listagem ou após interrupção.
- Mantém filtro exclusivo do período original e deduplicação histórica. CSV com apenas data exclui o dia incompleto em corte intradiário, com aviso de cobertura parcial.
- Planeja e executa por conta/fonte; só interrompe a sequência da fonte com lacuna. Demais fontes e contas continuam. Reconhece fontes completas em execuções partial; não atravessa lacunas nem usa cobertura com avisos como cobertura integral.
- Congela plano e corte no histórico existente. Retry reaproveita os chunks concluídos da mesma solicitação. Espera devolve a tentativa de claim e libera o lease por cinco minutos. Falhas transitórias usam retry normal; definitivas são registradas após o avanço independente das outras fontes.
- Não altera ML-MEI, include_withdraw, credenciais, valores comerciais, interfaces, tabelas, migrations, serviços ou processos.

## Validação

31 testes financeiros passaram: datas reais ED/GI, fim intradiário, pending/processed/failed, repetição e identidades históricas, limites de tentativa, lacunas e execução isolada com dependências simuladas. Typecheck passou antes do commit. Testes usam metadados reais armazenados e fixtures locais; nenhum importador foi executado contra produção.
Build inicial bloqueado por permissão de junction do Next.js; repetição com permissão ampliada em andamento no fechamento. Smart Check e dry-run serão registrados após o commit. Não foi afirmada homologação financeira real nem conciliação integral.

## Impacto e publicação

Impacta Vercel: Sim (bibliotecas compartilhadas, conforme classificação Smart Deploy).
Impacta worker VPS: Sim.
Precisa git pull na VPS: Sim, após aprovação e publicação em main.
Precisa npm ci: Não.
Precisa pm2 restart marketplace-worker --update-env: Sim, após aprovação.
Sem migrations. Rollback exige retornar código a versão previamente aprovada; não apagar evidências ou lançamentos.

Após aprovação específica, seguir Smart Deploy existente; não executar agora:

```sh
cd /opt/gestao-marketplace
git pull origin main
pm2 restart marketplace-worker --update-env
pm2 status marketplace-worker
```

Antes de publicar, consultar novamente a atividade. Não reenviar enquanto existir solicitação em retry/processing. Qualquer cancelamento, reativação ou edição da fila requer autorização específica; eventual status error por esgotamento das tentativas antigas não é corrigido manualmente por esta GMUD.
