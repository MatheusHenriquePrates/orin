import { useEffect, useMemo, useState } from 'react'
import type { Conversation, ConversationTurn } from '../../api/conversations'
import type { AgentActivityMode } from './AgentPulse'
import type { ConversationActivityEvent } from './activityTypes'
import { useRunningSubagents } from './liveSubagentsStore'
import './ChatLiveStatusBar.css'

export type ChatLiveStatusTone =
  | 'idle'
  | 'running'
  | 'waiting-background'
  | 'stopping'
  | 'waiting'
  | 'error'
  | 'cancelled'

export type ChatLiveStatusBarProps = {
  conversationId: string
  conversation: Conversation | null
  activeTurn: ConversationTurn | null
  running: boolean
  stopping: boolean
  waitingUser?: boolean
  pendingApprovalCount?: number
  mode: AgentActivityMode
  events: readonly ConversationActivityEvent[]
  connection?: 'live' | 'degraded' | 'offline' | string
  detail?: string | null
  /** Optional explicit override (primarily for tests or external orchestration). */
  runningSubagentCount?: number
  onOpenAgentMap?: () => void
}

export function formatLiveDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  const rs = s % 60
  if (m < 60) return `${m}m ${String(rs).padStart(2, '0')}s`
  const h = Math.floor(m / 60)
  const rm = m % 60
  return `${h}h ${String(rm).padStart(2, '0')}m`
}

function phaseLabelForMode(mode: AgentActivityMode): string {
  switch (mode) {
    case 'thinking':
      return 'Pensando'
    case 'responding':
      return 'Respondendo'
    case 'planning':
      return 'Planejando'
    case 'reading':
      return 'Lendo arquivos'
    case 'writing':
      return 'Editando arquivos'
    case 'terminal':
      return 'Executando comando'
    case 'browsing':
      return 'Consultando a web'
    case 'remembering':
      return 'Atualizando memória'
    case 'compacting':
      return 'Compactando contexto'
    case 'waiting_agent':
      return 'Aguardando subagentes'
    default:
      return 'Trabalhando'
  }
}

function formatErrorCodeFallback(code: string): string {
  const normalized = code.trim().toUpperCase()
  if (normalized === 'EFFECT_RECONCILIATION_REQUIRED') {
    return 'Reconciliação de efeito externo necessária — revise e clique em Retomar'
  }
  if (normalized === 'CHECKPOINT_RESUME_REQUIRED') {
    return 'Checkpoint interrompido — clique em Retomar para continuar'
  }
  if (normalized === 'PROVIDER_STREAM_INTERRUPTED') {
    return 'Conexão com o modelo interrompida antes de concluir'
  }
  return code
}

function resolveTerminalErrorReason(
  events: readonly ConversationActivityEvent[],
  targetTurnId: string | undefined,
): string {
  for (let idx = events.length - 1; idx >= 0; idx -= 1) {
    const ev = events[idx]
    if (targetTurnId && ev.turnId && ev.turnId !== targetTurnId) continue
    const isTerminalErrorEvent =
      ev.type === 'turn.failed' ||
      ev.type === 'TURN_FAILED' ||
      ev.type === 'turn.reconciliation_required' ||
      ev.type === 'turn.paused' ||
      ev.type === 'code_mode.blocked' ||
      ev.errorCode === 'EFFECT_RECONCILIATION_REQUIRED' ||
      ev.errorCode === 'CHECKPOINT_RESUME_REQUIRED' ||
      ev.errorCode === 'PROVIDER_STREAM_INTERRUPTED'

    if (!isTerminalErrorEvent) continue

    const payloadMsg = typeof ev.payload?.message === 'string' ? ev.payload.message.trim() : ''
    const summary = typeof ev.summary === 'string' ? ev.summary.trim() : ''
    const code =
      (typeof ev.errorCode === 'string' && ev.errorCode.trim()) ||
      (typeof ev.payload?.code === 'string' && ev.payload.code.trim()) ||
      (typeof ev.payload?.error_code === 'string' && ev.payload.error_code.trim()) ||
      ''
    const cleanSummary = summary && summary !== 'Falhou' ? summary : ''
    const reason = payloadMsg || cleanSummary || (code ? formatErrorCodeFallback(code) : '')
    if (reason) return reason
  }
  return ''
}

type BackgroundWaitInfo = {
  kind: 'process' | 'subagent'
  target: string
}

function stripWaitingPrefix(text: string): string {
  return text
    .trim()
    .replace(/^Aguardando\s+/i, '')
    .replace(/\s*\(\d+\s*min\)\s*$/i, '')
    .trim()
}

function isProcessTargetName(name: string): boolean {
  const normalized = name.trim().toLowerCase()
  return /^(?:o\s+)?processo\b/.test(normalized) || /\bpid\b/.test(normalized)
}

function detectBackgroundWait(
  events: readonly ConversationActivityEvent[],
  activeTurnId: string | undefined,
): BackgroundWaitInfo | null {
  for (let idx = events.length - 1; idx >= 0; idx -= 1) {
    const ev = events[idx]
    if (activeTurnId && ev.turnId && ev.turnId !== activeTurnId) continue
    if (ev.type?.startsWith('context.') || ev.type?.startsWith('CONTEXT_')) continue
    if (ev.type === 'process.exited') continue
    if (ev.type === 'agent.progress') continue
    // Subagent child events keep arriving while the main agent sits in background wait.
    if (ev.parentAgentId) continue

    const isWaitingLifecycle =
      ev.waitingSubagents === true ||
      ev.payload?.waiting_subagents === true ||
      ev.payload?.state === 'waiting_subagents' ||
      ev.phase === 'waiting_subagents' ||
      ev.payload?.phase === 'waiting_subagents' ||
      ev.type === 'waiting_subagents'

    if (isWaitingLifecycle) {
      const rawAgents = (
        ev.waitingAgents ??
        (Array.isArray(ev.payload?.agents)
          ? ev.payload.agents.filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
          : [])
      )
        .map((a) => a.trim())
        .filter(Boolean)

      const summaryRaw = typeof ev.summary === 'string' ? ev.summary.trim() : ''
      const fromSummary = /^Aguardando\s+/i.test(summaryRaw) ? stripWaitingPrefix(summaryRaw) : ''
      const target = rawAgents.length > 0 ? rawAgents.join(', ') : fromSummary

      const looksLikeProcess =
        rawAgents.length > 0
          ? rawAgents.every((a) => isProcessTargetName(a))
          : Boolean(target && isProcessTargetName(target))

      const kind: 'process' | 'subagent' = looksLikeProcess ? 'process' : 'subagent'
      const cleanTarget =
        (target ? target.replace(/^o\s+(processo\b)/i, '$1') : '') ||
        (kind === 'process' ? 'processo em segundo plano' : 'subagentes')
      return { kind, target: cleanTarget }
    }

    const toolName = String(ev.toolName ?? ev.tool ?? '').trim().toLowerCase()
    const isActiveToolEvent =
      ev.type === 'tool.started' ||
      ev.type === 'tool.progressed' ||
      (ev.kind === 'tool' &&
        (ev.state === 'working' || ev.state === 'waiting_tool' || ev.state === 'waiting_agent'))

    if (isActiveToolEvent && (toolName === 'read_process_output' || toolName === 'check_subagent')) {
      const summaryRaw = typeof ev.summary === 'string' ? ev.summary.trim() : ''
      const descRaw = typeof ev.description === 'string' ? ev.description.trim() : ''

      if (toolName === 'read_process_output') {
        const isWaitingProcess =
          ev.type === 'tool.progressed' ||
          /^Aguardando\b/i.test(summaryRaw) ||
          /^Aguardando\b/i.test(descRaw) ||
          ev.payload?.block === true ||
          ev.state === 'waiting_tool' ||
          ev.state === 'working'

        if (isWaitingProcess) {
          const fromSummary = /^Aguardando\s+/i.test(summaryRaw) ? stripWaitingPrefix(summaryRaw) : ''
          const fromDesc = /^Aguardando\s+/i.test(descRaw) ? stripWaitingPrefix(descRaw) : descRaw
          const pidVal =
            typeof ev.pid === 'number' && Number.isFinite(ev.pid)
              ? ev.pid
              : typeof ev.payload?.pid === 'number' && Number.isFinite(ev.payload.pid)
                ? ev.payload.pid
                : null
          const rawTarget =
            fromSummary ||
            fromDesc ||
            (pidVal !== null ? `processo ${pidVal}` : '') ||
            summaryRaw ||
            'processo em segundo plano'
          const cleanTarget = rawTarget.replace(/^o\s+(processo\b)/i, '$1')
          return { kind: 'process', target: cleanTarget }
        }
      }

      if (toolName === 'check_subagent') {
        const rawAgents = (
          ev.waitingAgents ??
          (Array.isArray(ev.payload?.agents)
            ? ev.payload.agents.filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
            : Array.isArray(ev.payload?.agent_ids)
              ? ev.payload.agent_ids.filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
              : typeof ev.payload?.agent_id === 'string' && ev.payload.agent_id.trim()
                ? [ev.payload.agent_id.trim()]
                : [])
        )
          .map((a) => a.trim())
          .filter(Boolean)

        const fromSummary = /^Aguardando\s+/i.test(summaryRaw) ? stripWaitingPrefix(summaryRaw) : ''
        const fromDesc = /^Aguardando\s+/i.test(descRaw) ? stripWaitingPrefix(descRaw) : descRaw
        const target =
          rawAgents.length > 0
            ? rawAgents.join(', ')
            : fromSummary || fromDesc || summaryRaw || 'subagentes'
        return { kind: 'subagent', target }
      }
    }

    // Any other root event means the main agent is actively working rather than passively waiting.
    break
  }
  return null
}

function userTurnSubtitle(subCount: number, pendingApprovalCount: number): string {
  if (pendingApprovalCount > 0) {
    return 'Aguardando sua aprovação · confirme a solicitação acima para continuar'
  }
  if (subCount > 0) {
    return `${subCount} ${subCount === 1 ? 'subagente' : 'subagentes'} ainda trabalhando, o resultado fica guardado até você responder`
  }
  return 'Aguardando sua resposta'
}

export function ChatLiveStatusBar({
  conversationId,
  conversation,
  activeTurn,
  running,
  stopping,
  waitingUser = false,
  pendingApprovalCount = 0,
  mode,
  events,
  connection,
  detail,
  runningSubagentCount,
  onOpenAgentMap,
}: ChatLiveStatusBarProps) {
  const storeRunningSubagents = useRunningSubagents(conversationId, runningSubagentCount === undefined)
  const subCount = runningSubagentCount ?? storeRunningSubagents.size

  const currentTurnId = activeTurn?.turn_id ?? null
  const isActiveClock = running || stopping
  const [runSession, setRunSession] = useState<{
    active: boolean
    turnId: string | null
    seq: number
  }>(() => ({
    active: isActiveClock,
    turnId: currentTurnId,
    seq: isActiveClock ? 1 : 0,
  }))
  if (
    isActiveClock !== runSession.active ||
    (isActiveClock && currentTurnId !== runSession.turnId)
  ) {
    setRunSession({
      active: isActiveClock,
      turnId: currentTurnId,
      seq: isActiveClock ? runSession.seq + 1 : runSession.seq,
    })
  }
  const activeSessionKey = runSession.active
    ? `${runSession.seq}:${runSession.turnId ?? ''}`
    : null

  const [clock, setClock] = useState<{
    sessionKey: string | null
    startedAtMs: number
    nowMs: number
  }>(() => {
    const now = Date.now()
    return {
      sessionKey: activeSessionKey,
      startedAtMs: now,
      nowMs: now,
    }
  })

  useEffect(() => {
    if (!activeSessionKey) return
    const enteredAtMs = Date.now()
    let cancelled = false
    const syncNow = () => {
      if (cancelled) return
      const now = Date.now()
      setClock((prev) =>
        prev.sessionKey === activeSessionKey
          ? { ...prev, nowMs: now }
          : { sessionKey: activeSessionKey, startedAtMs: enteredAtMs, nowMs: now },
      )
    }
    const immediate = window.setTimeout(syncNow, 0)
    const timer = window.setInterval(syncNow, 1000)
    return () => {
      cancelled = true
      window.clearTimeout(immediate)
      window.clearInterval(timer)
    }
  }, [activeSessionKey])

  const isClockSynced = activeSessionKey !== null && clock.sessionKey === activeSessionKey
  const nowMs = clock.nowMs
  const fallbackStartMs = isClockSynced ? clock.startedAtMs : null

  const derived = useMemo(() => {
    if (!conversation) return null

    const turns = conversation.turns ?? []
    const latestTurn = turns.length > 0 ? turns[turns.length - 1] : null
    const convState = String(conversation.state ?? '').trim().toLowerCase()
    const latestState = String(latestTurn?.state ?? '').trim().toLowerCase()

    let tone: ChatLiveStatusTone = 'idle'
    let title = 'Pronto'
    let subtitle = 'Aguardando sua mensagem'
    let elapsedText = ''

    const hasExplicitReconciliation = events.some(
      (ev) =>
        (!latestTurn?.turn_id || !ev.turnId || ev.turnId === latestTurn.turn_id) &&
        (ev.errorCode === 'EFFECT_RECONCILIATION_REQUIRED' ||
          ev.type === 'turn.reconciliation_required'),
    )

    if (stopping) {
      tone = 'stopping'
      title = 'Parando execução…'
      subtitle = 'Encerrando turno atual'
    } else if (running) {
      let startMs = activeTurn?.started_at ? Date.parse(activeTurn.started_at) : Number.NaN
      if (!Number.isFinite(startMs) && activeTurn?.turn_id) {
        const firstEv = events.find((ev) => ev.turnId === activeTurn.turn_id && Boolean(ev.occurredAt))
        if (firstEv?.occurredAt) startMs = Date.parse(firstEv.occurredAt)
      }
      if (!Number.isFinite(startMs)) startMs = fallbackStartMs ?? nowMs
      elapsedText = formatLiveDuration((nowMs - startMs) / 1000)

      const bgWait = detectBackgroundWait(events, activeTurn?.turn_id)
      if (bgWait) {
        tone = 'waiting-background'
        title = bgWait.kind === 'process' ? 'Esperando um processo' : 'Esperando subagentes'
        subtitle = `${bgWait.target.slice(0, 88)} · não precisa responder`
      } else {
        tone = 'running'
        title = phaseLabelForMode(mode)

        let lastEvMs = Number.NaN
        for (let idx = events.length - 1; idx >= 0; idx -= 1) {
          const ev = events[idx]
          if (activeTurn?.turn_id && ev?.turnId && ev.turnId !== activeTurn.turn_id) continue
          const occurredAt = ev?.occurredAt
          if (occurredAt) {
            const parsed = Date.parse(occurredAt)
            if (Number.isFinite(parsed)) {
              lastEvMs = parsed
              break
            }
          }
        }
        const silentSec =
          isClockSynced && Number.isFinite(lastEvMs)
            ? Math.max(0, Math.floor((nowMs - lastEvMs) / 1000))
            : 0

        if (detail && detail.trim()) {
          subtitle = detail.trim()
        } else {
          let latestTool: ConversationActivityEvent | null = null
          for (let idx = events.length - 1; idx >= 0; idx -= 1) {
            const ev = events[idx]
            if (activeTurn?.turn_id && ev.turnId && ev.turnId !== activeTurn.turn_id) continue
            if (ev.type?.startsWith('context.') || ev.kind === 'message' || ev.type === 'process.exited') continue
            if (ev.kind === 'tool' || ev.type === 'tool.started' || ev.type === 'tool.progressed') {
              latestTool = ev
              break
            }
          }
          if (
            latestTool &&
            (latestTool.state === 'working' ||
              latestTool.state === 'waiting_tool' ||
              latestTool.type === 'tool.started' ||
              latestTool.type === 'tool.progressed')
          ) {
            const raw = (
              latestTool.description ||
              latestTool.summary ||
              latestTool.label ||
              latestTool.toolName ||
              ''
            ).trim()
            subtitle = raw ? raw.slice(0, 88) : 'Executando ferramenta…'
          } else if (subCount > 0) {
            subtitle = `${subCount} ${subCount === 1 ? 'subagente trabalhando' : 'subagentes trabalhando'}`
          } else if (silentSec >= 20) {
            subtitle = `Aguardando resposta do modelo (${formatLiveDuration(silentSec)})`
          } else {
            subtitle = 'Em andamento'
          }
        }
      }
    } else if (
      waitingUser ||
      pendingApprovalCount > 0 ||
      latestState === 'waiting_user' ||
      convState === 'waiting_user'
    ) {
      tone = 'waiting'
      title = 'Sua vez'
      subtitle = userTurnSubtitle(subCount, pendingApprovalCount)
    } else if (
      latestState === 'failed' ||
      latestState === 'paused' ||
      convState === 'failed' ||
      convState === 'paused' ||
      (hasExplicitReconciliation && latestState !== 'completed')
    ) {
      tone = 'error'
      const isPaused = latestState === 'paused' || convState === 'paused' || hasExplicitReconciliation
      title = isPaused ? 'Execução pausada' : 'Parou com erro'
      const reason = resolveTerminalErrorReason(events, latestTurn?.turn_id)
      subtitle =
        reason ||
        (isPaused
          ? 'Interrompido antes de concluir — clique em Retomar para continuar'
          : 'O turno terminou com erro')
    } else if (
      latestState === 'cancelled' ||
      latestState === 'canceled' ||
      convState === 'cancelled' ||
      convState === 'canceled'
    ) {
      tone = 'cancelled'
      title = 'Execução interrompida'
      subtitle = 'Envie uma mensagem para continuar'
    } else if (latestState === 'completed' || (latestTurn !== null && convState === 'completed')) {
      tone = 'waiting'
      title = 'Sua vez'
      subtitle = userTurnSubtitle(subCount, 0)
    }

    return { tone, title, subtitle, elapsedText }
  }, [activeTurn, conversation, detail, events, fallbackStartMs, isClockSynced, mode, nowMs, pendingApprovalCount, running, stopping, subCount, waitingUser])

  if (!derived) return null

  const { tone, title, subtitle, elapsedText } = derived

  return (
    <div
      className={`chat-live-status is-${tone}`}
      data-testid="chat-live-status-bar"
      data-status-tone={tone}
      role="status"
      aria-live="polite"
      aria-label="Status da execução"
    >
      <div className="chat-live-status__left">
        <span className="chat-live-status__dot" aria-hidden="true" />
        <span className="chat-live-status__title" data-testid="chat-live-status-title">
          {title}
        </span>
        {subtitle && (
          <>
            <span className="chat-live-status__sep" aria-hidden="true">
              ·
            </span>
            <span
              className="chat-live-status__detail"
              data-testid="chat-live-status-detail"
              title={subtitle}
            >
              {subtitle}
            </span>
          </>
        )}
      </div>
      <div className="chat-live-status__right">
        {connection === 'degraded' && (
          <span className="chat-live-status__chip is-warn" data-testid="chat-live-status-reconnecting">
            Reconectando…
          </span>
        )}
        {subCount > 0 && (
          <button
            type="button"
            className="chat-live-status__chip is-subagents"
            data-testid="chat-live-status-subagents"
            onClick={onOpenAgentMap}
            title="Abrir Mapa de Agentes (Alt+Shift+A)"
          >
            <span className="chat-live-status__chip-dot" aria-hidden="true" />
            <span>
              {subCount} {subCount === 1 ? 'subagente' : 'subagentes'}
            </span>
          </button>
        )}
        {elapsedText && (
          <span className="chat-live-status__clock" data-testid="chat-live-status-clock">
            {elapsedText}
          </span>
        )}
      </div>
    </div>
  )
}
