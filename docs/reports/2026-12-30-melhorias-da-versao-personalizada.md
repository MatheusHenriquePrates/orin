# Melhorias da versão personalizada do Orin

Data: 30/12/2026
Base: branch personalizada do fork, criada a partir da versão oficial 1.7.1

Este documento reúne o que foi mudado nesta versão, onde está cada parte no código, a situação dos pull requests no repositório oficial e o que ainda falta.

## Resumo

- 16 PRs existem no repositório oficial: os PRs **#5 a #10** já foram aceitos; todos os 6 PRs abertos (**#11 a #16**) estão atualizados, sem conflito (`clean`) e com **11/11 jobs da CI do GitHub verdes**, prontos para merge.
- Todas as correções de tela e desktop desenvolvidas hoje já estão aplicadas no aplicativo em uso (por troca apenas da janela, sem reiniciar o servidor) e versionadas nesta branch.
- As correções de motor (trava de segundo plano, autonomia em ondas seguidas de subagentes, `.orin/tmp/` gravável e reconhecimento nativo de túneis/VNC) já estão nesta branch e passam a valer assim que o aplicativo compilado for instalado e o servidor reiniciado.

## O que mudou

### 1. Subagentes sempre em segundo plano e Mapa de Agentes

| Problema | Solução |
| --- | --- |
| O chat ficava preso esperando o subagente terminar. | Todo subagente roda em segundo plano. O principal responde e fica livre, e o Orin o acorda quando um subagente termina, trava ou falha. |
| O principal ficava consultando o subagente sem parar. | Depois de 3 consultas seguidas sem trabalho próprio, ele encerra a resposta. Ferramenta em andamento e subagentes não são cortados. |
| Um subagente travado passava despercebido. | Um vigia verifica todos a cada 15 segundos e só gasta tokens quando há problema. |
| Ao ser retomado, o subagente trocava de modelo. | Ele continua no modelo da última rodada. Se faltar cota, o Orin avisa em vez de trocar. |
| Os comandos do principal enchiam o chat. | Passos de coordenação e retornos automáticos ficam recolhidos em uma linha com "Detalhes"; no trabalho próprio pedido pela pessoa, os cards normais continuam visíveis e o marcador de fim de resposta não vira passo recolhido. |
| Era difícil saber quem fazia o quê. | O Mapa de Agentes virou uma árvore, com a tarefa de cada um, inspetor de histórico e o botão "Parar todos" com confirmação em dois cliques. |

Há dois jeitos de trabalhar:

- **Livre (padrão):** o principal lança os subagentes e devolve o chat.
- **Junto:** quando a pessoa pede, o principal faz a parte dele enquanto os subagentes trabalham.

O segundo plano vem travado de fábrica (`ORIN_SUBAGENT_MODE_LOCKED=background`) e os controles de escolha ficam ocultos na tela. Para destravar, use `ORIN_SUBAGENT_MODE_LOCKED=off`.

Código principal: `background_handoff.py`, `background_watchdog.py`, `background_agents.py`, `subagent_bridge.py` e `session.py`, em `src/agentos/agentic/`; `AgentMapPopover.tsx`, `TurnTimeline.tsx` e `subagentModeChoice.ts`, em `frontend/src/`.

### 2. Permissões em ondas seguidas de subagentes e túneis/telas remotas

| Problema | Solução |
| --- | --- |
| Conversas em "Sem restrições" (`full_autonomy`) perdiam permissão a partir da 2ª onda automática de subagentes. | Ondas seguidas em abas com `full_autonomy` preservam a autonomia para ferramentas comuns, mantendo bloqueios de alto impacto, pipelines e o Pulse protegidos. |
| Escrita em `.orin/tmp/` era bloqueada como caminho protegido. | `.orin/tmp/` foi liberado para escrita temporária dos agentes. |
| Túneis SSH (`ssh -N -L`), `websockify` e VNC prendiam o fim do turno em "Esperando um processo". | Túneis e servidores de tela remota passaram a ser reconhecidos nativamente como processos contínuos, não aguardados no fim do turno. |

Código principal: `src/agentos/agentic/session.py`, `src/agentos/agentic/background_agents.py`, `src/agentos/permissions/wake_origin.py`, `src/agentos/permissions/paths.py`, `src/agentos/workers/chat.py`, `src/agentos/scheduler/scheduled_chats.py` e `src/agentos/agentic/tools/shell/tasks.py`.

### 3. Bolinha de atividade

**Problema:** a bolinha da aba apagava quando o principal parava, mesmo com subagentes ainda trabalhando; depois, chegou a acender também para túneis/servidores em espera e a disputar conexões locais.

**Solução:** a bolinha nas abas fixadas e na barra lateral só apaga quando não há mais nada em andamento (principal, subagentes ou tarefas reais em segundo plano), com tooltip explicando o motivo. Túnel SSH, VNC/noVNC e servidor local em espera são ignorados. O monitoramento roda com 1 consulta por vez, pausa enquanto uma aba carrega e evita rajadas ao voltar para a janela.

Código: `frontend/src/features/sessions/sessionBackgroundActivity.ts`, `frontend/src/features/sessions/sessionStore.ts`, `frontend/src/features/sessions/PinnedSessionTabs.tsx` e `frontend/src/features/projects/WorkspaceNavigation.tsx`.

### 4. Troca de aba instantânea, ordem da resposta e envio com a aba rodando

- **Cache em memória:** as últimas 12 conversas ficam em memória na janela, eliminando a tela de "Carregando conversa..." ao alternar de aba (troca em ~79 ms nas medições em aplicativo).
- **Resposta final sempre por último ("Sua vez" sem texto):** ao reconciliar o retrato do servidor com o cache truncado de um trabalho comprido, os eventos faltantes do início do turno são inseridos na posição correta pelo cursor (`insertByCursor`), evitando que passos antigos apareçam abaixo da resposta final.
- **Mensagem enviada com a aba trabalhando:** a tela relê o estado quando o servidor inicia um turno sozinho e consulta o servidor antes de abrir um pedido novo; se a aba já estiver rodando, a mensagem entra na fila do turno ativo em vez de descer empurrada pelos comandos.

Código: `conversationSnapshotCache.ts`, `activityReducer.ts`, `ConversationPane.tsx` e `hooks/useConversationStream.ts`, em `frontend/src/features/conversations/`, além de `cacheScope()` em `frontend/src/api/client.ts`.

### 5. Aplicativo Desktop (Windows) e menu de botão direito

- **Menu nativo de contexto:** clicar com o botão direito no texto da janela principal passa a exibir **Copiar** e **Selecionar tudo**; em campos editáveis exibe **Recortar**, **Copiar**, **Colar** e **Selecionar tudo**; em links exibe **Copiar endereço do link**. Os menus próprios das abas e a janela de tela remota continuam intactos.
- **Demais melhorias de tela e desktop:** abas fixadas com rolagem, horário do servidor em UTC, `Ctrl+R`/`F5` recarregando na mesma conversa, contraste ajustado e fechamento automático em 8 segundos do aviso de atualização concluída.

Código: `desktop/electron/context_menu.cjs`, `desktop/electron/main.cjs` e `frontend/src/components/UpdateBanner.tsx`.

### 6. Conversas, turnos, Antigravity, busca e Pulse

- A aba para e mostra "Sua vez" quando precisa da pessoa; limite de 1.000 rodadas por turno; avisos isolados na aba dona; mensagem de interrupção preservada; novas conversas abrindo em Orin Code.
- Várias contas do Antigravity (local + SSH) com troca pelo chat sem perda de contexto, compatibilidade com `agy` 1.6.6+ (sem auto-atualização surpresa), leitura de cota sem pedir login novamente e porta do túnel SSH fora da faixa efêmera.
- Busca nativa mais relevante, alertas do Pulse para abas pausadas e Git dos plugins sem abrir janela de login.

### 7. Limpeza automática do SQLite sem travar o banco (`database is locked`)

- **Problema:** a limpeza periódica de eventos transitórios (`prune_transient_activity_events`) fazia varredura completa em `conversation_activity_events` segurando trava de escrita por dezenas de segundos, e o scheduler disparava as 3 limpezas de forma síncrona logo no 1º segundo do boot na mesma thread do heartbeat — derrubando workers e subagentes em cascata.
- **Solução:** a limpeza foi dividida em duas fases: Fase 1 somente leitura (sem trava de escrita) usando o índice `ix_conversation_activity_conv_type_id (conversation_id, event_type, id)` em janelas ascendentes com parada antecipada segura, e Fase 2 deletando em micro-lotes de até 500 IDs via `BEGIN IMMEDIATE` com pausas curtas (`20 ms`) no SQLite e tratamento de lock transitório sem interromper o scheduler. No scheduler, as 3 limpezas ganharam atraso inicial de 3 minutos (`PRUNE_INITIAL_DELAY_SECONDS = 180.0`) e passaram a rodar em segundo plano no `maintenance_executor`, sem bloquear heartbeats nem concorrer com `PRAGMA optimize` ou ciclos ativos do Pulse.

Código: `src/agentos/conversations/activity_prune.py`, `src/agentos/conversations/chat.py`, `src/agentos/workers/scheduler.py` e `tests/unit/persistence/test_activity_prune_and_scheduler.py`.

## Pull requests no repositório oficial

Situação conferida em 30/12/2026 (23h14 BRT):

| PR | Assunto | Situação |
| --- | --- | --- |
| [#5](https://github.com/carlos-edu2367/orin/pull/5) | Conforto visual, Mapa de Agentes e cache de anexos | Aceito |
| [#6](https://github.com/carlos-edu2367/orin/pull/6) | Várias contas do Antigravity | Aceito |
| [#7](https://github.com/carlos-edu2367/orin/pull/7) | Banco de dados estável sob carga | Aceito |
| [#8](https://github.com/carlos-edu2367/orin/pull/8) | Contas por SSH e painel de cotas | Aceito |
| [#9](https://github.com/carlos-edu2367/orin/pull/9) | Checkpoints no Windows e placa de vídeo | Aceito |
| [#10](https://github.com/carlos-edu2367/orin/pull/10) | Barra de status e subagentes ao vivo | Aceito |
| [#11](https://github.com/carlos-edu2367/orin/pull/11) | Auto-update controlado do `agy` e porta do túnel SSH | Aberto, atualizado para v1.7.4 (`3f520540`), sem conflito (`clean`), **11/11 checks verdes** |
| [#12](https://github.com/carlos-edu2367/orin/pull/12) | Busca relevante e alertas do Pulse | Aberto, sem conflito (`clean`), **11/11 checks verdes** (`d1fc4d9d`) |
| [#13](https://github.com/carlos-edu2367/orin/pull/13) | Abas, horário, recarregar e limites de turno | Aberto, sem conflito (`clean`), **11/11 checks verdes** (`c10c011c`) |
| [#14](https://github.com/carlos-edu2367/orin/pull/14) | Subagentes em segundo plano, Mapa de Agentes e bolinha | Aberto, atualizado para v1.7.4 (`2dd259f6`), sem conflito (`clean`), **11/11 checks verdes** |
| [#15](https://github.com/carlos-edu2367/orin/pull/15) | Troca de aba instantânea + ordem de eventos ao reabrir | Aberto, sem conflito (`clean`), **11/11 checks verdes** (`bf0d1983`) |
| [#16](https://github.com/carlos-edu2367/orin/pull/16) | Autonomia em ondas seguidas, `.orin/tmp/` e túneis | Aberto, atualizado para v1.7.4 (`0c31d9e8`), sem conflito (`clean`), **11/11 checks verdes** |

Os PRs #1 a #4 são do autor do projeto e já foram aceitos.

Observações da atualização para a v1.7.4:

- **PR #11:** preservada a regra *fail-closed* de `init.tools` da v1.7.4; permanecem no PR a desativação padrão de auto-update do `agy` nos processos gerenciados pelo Orin (`AGY_CLI_DISABLE_AUTO_UPDATE=true`) e a recuperação de porta ocupada no túnel reverso SSH (`10500–14900` + retry sem abrir circuit breaker).
- **PR #16:** o travamento anterior de 6h no runner `ubuntu-latest` foi investigado e confirmado como pré-existente na `main` (mesma assinatura observada em `074795d5`, fora dos arquivos do PR, ligada à corrida no teste de WebSocket de screencast em `tests/integration/api/test_browser_screen_websocket_isolation.py`); após atualizar com a v1.7.4, o `ubuntu-latest` passou duas vezes seguidas (~12 min, 12.170 testes).

## Testes e validação

- **Tela (`frontend`):** 2.499 de 2.499 testes unitários passando (383 arquivos), `tsc -b`, `eslint --max-warnings=0` e `vite build` sem erros; validação ponta a ponta em aplicativo cobrindo bolinha (15/15 checks), troca instantânea com cache, ordem da resposta final em abas longas e envio na fila com turno ativo.
- **Desktop (`desktop`):** suítes `desktop/tests/context_menu.test.cjs` e `desktop/tests/main.test.cjs` passando.
- **Motor (`src/agentos`):** no CI do fork (commit `09d262c2`), **todos os 5 jobs de backend** (Ubuntu + Windows 1–4, ~12 mil testes), `frontend` (Ubuntu/Windows), `desktop` (Ubuntu/Windows), `mobile` e **`Build fork (Windows)`** passaram 100%. Apenas 2 de 86 testes em `frontend-e2e` falharam na branch personalizada por esperarem elementos ocultos/recolhidos de propósito nesta versão (`code-mode-ux.spec.ts` e `extensions-handoff-projects.spec.ts`). Nos testes existentes do motor, `tests/conftest.py` desliga a trava de segundo plano porque a maioria espera a resposta do subagente na própria chamada; o comportamento de fábrica com a trava ligada é coberto por `tests/unit/agentic/test_always_background_subagents.py`.
- **Execução completa em CI:** para não disputar disco e CPU com as sessões locais de trabalho, as rodadas completas da suíte e a geração do pacote Windows rodam no GitHub Actions (`Validate` e `Build fork (Windows)`).

## O que ainda falta

1. **Instalar a compilação nova e reiniciar o servidor:** quando as abas de trabalho estiverem livres, instalar o pacote já compilado desta branch (`Build fork (Windows)`) para ativar no motor a trava de segundo plano e a correção de permissões/túneis, aproveitando para limpar/compactar o banco local (`orin.db`, atualmente acima de 5 GB).
2. **Trazer as versões oficiais pós-1.7.1:** incorporar as novidades da 1.7.2 a 1.7.4 na branch personalizada no próximo ciclo de atualização (e ajustar os 2 testes E2E da branch personalizada).
3. **PR opcional para tela/desktop:** levar para o repositório oficial o menu de botão direito e a correção de envio em fila quando o turno inicia sozinho no servidor.
