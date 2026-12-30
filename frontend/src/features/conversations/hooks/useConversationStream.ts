import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import type { ApiClient } from '../../../api/client'
import { ApiError } from '../../../api/errors'
import {
  getConversation,
  getConversationTurnsPage,
  listConversations,
  listOlderConversationActivities,
  listOlderConversationMessages,
  streamConversationEvents,
  type Conversation,
  type ConversationMode,
  type ConversationTurn,
} from '../../../api/conversations'
import { normalizeCodePermissionMode, type CodePermissionMode } from '../../../api/codeMode'
import type { ActivityAction } from '../activityReducer'
import type { ConversationActivityEvent } from '../activityTypes'
import { noticeForEvent, resolvePermissionRequestId } from '../../notifications/agentNotices'
import type { ConversationNoticeScheduler } from '../../notifications/replyNotice'
import { notifySystem, windowIsAway } from '../../notifications/systemNotify'
import { PULSE_UPDATED_EVENT } from '../../pulse/pulseNavigation'
import { beginConversationLoadPriority } from '../../sessions/sessionBackgroundActivity'
import {
  getCachedConversationSnapshot,
  invalidateConversationSnapshot,
  setCachedConversationSnapshot,
  type CachedConversationEntry,
} from '../conversationSnapshotCache'

function shouldAdvanceCursor(current: string, next: string): boolean {
  if (!next) return false
  if (!current || current === '0') return true
  if (next === '0') return false
  const curNum = Number(current)
  const nextNum = Number(next)
  if (Number.isFinite(curNum) && Number.isFinite(nextNum)) {
    return nextNum >= curNum
  }
  return true
}

function isFreshNotice(occurredAt?: string | null): boolean {
  if (!occurredAt) return true
  const parsed = Date.parse(occurredAt)
  return Number.isNaN(parsed) || Math.abs(Date.now() - parsed) <= 120_000
}

export const SNAPSHOT_MESSAGE_LIMIT = 50
export const SNAPSHOT_LOAD_TIMEOUT_MS = 20_000
export const INITIAL_MESSAGE_WINDOW = 40
export const MESSAGE_WINDOW_STEP = 40

const STARTED_TURN_SYNC_DELAY_MS = 250

export function conversationLoadHeadline(error: unknown): string {
  if (error instanceof ApiError && error.status === 404) return 'Esta conversa não está disponível neste workspace.'
  if (error instanceof ApiError && error.code === 'request_timeout') {
    return 'O carregamento da conversa demorou mais que o esperado. Tente novamente.'
  }
  if (error instanceof ApiError && (error.status === 0 || error.code === 'network_error')) {
    return 'Não foi possível alcançar o backend local. Confirme se o Orin está em execução.'
  }
  return 'A conversa não pôde ser carregada agora. Tente novamente.'
}

export function isResyncError(value: unknown): boolean {
  if (!(value instanceof ApiError)) return false
  const code = value.code.toLowerCase().replaceAll('-', '_')
  return (
    value.status === 409 ||
    code === 'cursor_invalid' ||
    code === 'invalid_cursor' ||
    code === 'cursor_expired' ||
    code === 'retention_expired' ||
    code === 'sequence_gap'
  )
}

export type CodeNoticePrefs = {
  notify_permissions: boolean
  notify_completion: boolean
  notification_sound: boolean
}

export type PendingPrependScroll = {
  scrollHeight: number
  scrollTop: number
  activityId?: number | null
}

export type UseConversationStreamOptions = {
  client: ApiClient
  conversationId: string
  loadAttempt: number
  codeSystemNotifications: boolean
  dispatch: Dispatch<ActivityAction>
  setConversation: Dispatch<SetStateAction<Conversation | null>>
  setChats: Dispatch<SetStateAction<Array<{ conversation_id: string; title: string; state: string }>>>
  setError: Dispatch<SetStateAction<string | null>>
  setCodePermissionMode: Dispatch<SetStateAction<CodePermissionMode>>
  setPushNotice: Dispatch<SetStateAction<{ id: string; message: string } | null>>
  terminalConversationState: (event: ConversationActivityEvent) => Conversation['state'] | null
  scrollRef: MutableRefObject<HTMLDivElement | null>
  pinnedRef: MutableRefObject<boolean>
  pendingPrependScrollRef: MutableRefObject<PendingPrependScroll | null>
  autoActivityBlockedIdRef: MutableRefObject<number | null>
  observedContentRef: MutableRefObject<Set<string>>
  userChangedPermissionRef: MutableRefObject<boolean>
  conversationModeRef: MutableRefObject<ConversationMode>
  projectIdRef: MutableRefObject<string | null>
  pendingAttentionStateRef: MutableRefObject<{ conversationId: string; pending: boolean }>
  noticeSchedulerRef: MutableRefObject<ConversationNoticeScheduler | null>
  shownNoticesRef: MutableRefObject<Set<string>>
  codeNoticePrefsRef: MutableRefObject<CodeNoticePrefs>
  initialCachedSnapshot?: CachedConversationEntry | null
  onConversationNotFound?: (conversationId: string) => void
}

export function useConversationStream({
  client,
  conversationId,
  loadAttempt,
  codeSystemNotifications,
  dispatch,
  setConversation,
  setChats,
  setError,
  setCodePermissionMode,
  setPushNotice,
  terminalConversationState,
  scrollRef,
  pinnedRef,
  pendingPrependScrollRef,
  autoActivityBlockedIdRef,
  observedContentRef,
  userChangedPermissionRef,
  conversationModeRef,
  projectIdRef,
  pendingAttentionStateRef,
  noticeSchedulerRef,
  shownNoticesRef,
  codeNoticePrefsRef,
  initialCachedSnapshot,
  onConversationNotFound,
}: UseConversationStreamOptions) {
  const cachedOnMount =
    initialCachedSnapshot !== undefined
      ? initialCachedSnapshot
      : getCachedConversationSnapshot(client, conversationId)
  const [loading, setLoading] = useState(() => !cachedOnMount)
  const [loadFailure, setLoadFailure] = useState<string | null>(null)
  const [hasOlderActivities, setHasOlderActivities] = useState(() => Boolean(cachedOnMount?.hasOlderActivities))
  const [oldestActivityId, setOldestActivityId] = useState<number | null>(() => cachedOnMount?.oldestActivityId ?? null)
  const [loadingOlderActivities, setLoadingOlderActivities] = useState(false)
  const [hasOlderMessages, setHasOlderMessages] = useState(() => Boolean(cachedOnMount?.hasOlderMessages))
  const [oldestMessageSequence, setOldestMessageSequence] = useState<number | null>(() => cachedOnMount?.oldestMessageSequence ?? null)
  const [loadingOlderMessages, setLoadingOlderMessages] = useState(false)
  const [hasMoreTurns, setHasMoreTurns] = useState(() => Boolean(cachedOnMount?.hasMoreTurns))
  const [oldestTurnCursor, setOldestTurnCursor] = useState<string | null>(() => cachedOnMount?.oldestTurnCursor ?? null)
  const [loadingOlderTurns, setLoadingOlderTurns] = useState(false)
  const [visibleMessageCount, setVisibleMessageCount] = useState(INITIAL_MESSAGE_WINDOW)
  const [historicalMessageIds, setHistoricalMessageIds] = useState<ReadonlySet<string>>(
    () => new Set(cachedOnMount?.conversation.messages.map((m) => m.message_id) ?? []),
  )

  const cursorRef = useRef(cachedOnMount?.cursor ?? '0')
  const loadingOlderRef = useRef(false)
  const loadingOlderMessagesRef = useRef(false)
  const callerHandlesCacheHydrationRef = useRef(initialCachedSnapshot !== undefined)
  useEffect(() => {
    callerHandlesCacheHydrationRef.current = initialCachedSnapshot !== undefined
  }, [initialCachedSnapshot])
  const onConversationNotFoundRef = useRef(onConversationNotFound)
  useEffect(() => {
    onConversationNotFoundRef.current = onConversationNotFound
  }, [onConversationNotFound])
  const codeSystemNotificationsRef = useRef(codeSystemNotifications)
  useEffect(() => {
    codeSystemNotificationsRef.current = codeSystemNotifications
  }, [codeSystemNotifications])
  const terminalStateFnRef = useRef(terminalConversationState)
  useEffect(() => {
    terminalStateFnRef.current = terminalConversationState
  }, [terminalConversationState])

  useEffect(() => {
    loadingOlderMessagesRef.current = false
  }, [conversationId])

  const knownTurnIdsRef = useRef<Set<string>>(new Set())
  const loadSnapshot = useCallback(async (
    resetActivity: boolean,
    signal?: AbortSignal,
    options?: { timeoutMs?: number },
  ) => {
    const next = await getConversation(client, conversationId, {
      messageLimit: SNAPSHOT_MESSAGE_LIMIT,
      ...(signal ? { signal } : {}),
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    })
    if (signal?.aborted) return next
    knownTurnIdsRef.current = new Set(next.turns.map((turn) => turn.turn_id))
    if (resetActivity) {
      setHistoricalMessageIds(new Set(next.messages.map((m) => m.message_id)))
      setConversation(next)
      setHasOlderMessages(Boolean(next.has_older_messages))
      setOldestMessageSequence(next.oldest_message_sequence ?? null)
      setHasMoreTurns(Boolean(next.has_more_turns))
      setOldestTurnCursor(next.oldest_turn_cursor ?? null)
      setLoadingOlderTurns(false)
      setLoadingOlderMessages(false)
      loadingOlderMessagesRef.current = false
      setVisibleMessageCount(INITIAL_MESSAGE_WINDOW)
    } else {
      setConversation((current) => {
        if (!current || current.conversation_id !== next.conversation_id) {
          setHasOlderMessages(Boolean(next.has_older_messages))
          setOldestMessageSequence(next.oldest_message_sequence ?? null)
          setHasMoreTurns(Boolean(next.has_more_turns))
          setOldestTurnCursor(next.oldest_turn_cursor ?? null)
          return next
        }
        if (!next.has_older_messages) {
          setHasOlderMessages(false)
          setOldestMessageSequence(null)
          setHasMoreTurns(Boolean(next.has_more_turns))
          setOldestTurnCursor(next.oldest_turn_cursor ?? null)
          return next
        }
        const nextMsgIds = new Set(next.messages.map((m) => m.message_id))
        const firstNextSeq = next.messages[0]?.sequence
        const olderKept = current.messages.filter(
          (m) =>
            !nextMsgIds.has(m.message_id) &&
            (firstNextSeq === undefined || m.sequence === undefined || m.sequence < firstNextSeq),
        )
        if (olderKept.length === 0) {
          setHasOlderMessages(Boolean(next.has_older_messages))
          setOldestMessageSequence(next.oldest_message_sequence ?? null)
          setHasMoreTurns(Boolean(next.has_more_turns))
          setOldestTurnCursor(next.oldest_turn_cursor ?? null)
          return next
        }
        const nextTurnMap = new Map<string, ConversationTurn>(next.turns.map((t) => [t.turn_id, t]))
        const mergedTurns: ConversationTurn[] = []
        const seenTurnIds = new Set<string>()
        for (const t of current.turns) {
          const updated = nextTurnMap.get(t.turn_id) ?? t
          mergedTurns.push(updated)
          seenTurnIds.add(t.turn_id)
        }
        for (const t of next.turns) {
          if (!seenTurnIds.has(t.turn_id)) {
            mergedTurns.push(t)
          }
        }
        return {
          ...next,
          messages: [...olderKept, ...next.messages],
          turns: mergedTurns,
        }
      })
    }
    if (!userChangedPermissionRef.current) {
      const resolvedPerm = next.permission_mode ?? (next.mode === 'code' ? 'accept_edits' : 'ask_permissions')
      setCodePermissionMode(normalizeCodePermissionMode(resolvedPerm))
    }
    if (resetActivity) {
      cursorRef.current = next.activity_cursor
      setHasOlderActivities(Boolean(next.has_older_activities))
      setOldestActivityId(next.oldest_activity_id ?? null)
      setLoadingOlderActivities(false)
      loadingOlderRef.current = false
      autoActivityBlockedIdRef.current = null
      dispatch({ type: 'snapshot', events: next.activities, cursor: next.activity_cursor })
      setCachedConversationSnapshot(client, next.conversation_id, {
        conversation: next,
        events: next.activities,
        cursor: next.activity_cursor,
        hasOlderActivities: Boolean(next.has_older_activities),
        oldestActivityId: next.oldest_activity_id ?? null,
        hasOlderMessages: Boolean(next.has_older_messages),
        oldestMessageSequence: next.oldest_message_sequence ?? null,
        hasMoreTurns: Boolean(next.has_more_turns),
        oldestTurnCursor: next.oldest_turn_cursor ?? null,
      })
    } else {
      // R-34: reconcile snapshot activities both when settled and during RUNNING_STATES without rewinding cursor
      if (shouldAdvanceCursor(cursorRef.current, next.activity_cursor)) {
        cursorRef.current = next.activity_cursor
      }
      if (next.has_older_activities) {
        setHasOlderActivities(true)
        setOldestActivityId((prev) => (prev === null ? (next.oldest_activity_id ?? null) : prev))
      }
      dispatch({
        type: 'reconcile_snapshot',
        events: next.activities,
        cursor: next.activity_cursor,
        conversationState: next.state,
      })
      if (!callerHandlesCacheHydrationRef.current) {
        const existingCache = getCachedConversationSnapshot(client, next.conversation_id)
        if (existingCache) {
          setCachedConversationSnapshot(client, next.conversation_id, {
            ...existingCache,
            conversation: next,
            events: next.activities.length > 0 ? next.activities : existingCache.events,
            cursor: cursorRef.current || existingCache.cursor,
            hasOlderActivities: existingCache.hasOlderActivities || Boolean(next.has_older_activities),
            oldestActivityId: existingCache.oldestActivityId ?? (next.oldest_activity_id ?? null),
            hasOlderMessages: Boolean(next.has_older_messages),
            oldestMessageSequence: next.oldest_message_sequence ?? null,
            hasMoreTurns: Boolean(next.has_more_turns),
            oldestTurnCursor: next.oldest_turn_cursor ?? null,
          })
        }
      }
    }
    return next
  }, [autoActivityBlockedIdRef, client, conversationId, dispatch, setCodePermissionMode, setConversation, userChangedPermissionRef])

  const loadOlderMessages = useCallback(async (inMemoryHiddenCount = 0) => {
    if (inMemoryHiddenCount > 0) {
      const el = scrollRef.current
      if (el) {
        pendingPrependScrollRef.current = { scrollHeight: el.scrollHeight, scrollTop: el.scrollTop }
      }
      pinnedRef.current = false
      setVisibleMessageCount((prev) => prev + MESSAGE_WINDOW_STEP)
      return
    }
    if (!hasOlderMessages || oldestMessageSequence === null || loadingOlderMessagesRef.current) return
    loadingOlderMessagesRef.current = true
    setLoadingOlderMessages(true)
    try {
      const page = await listOlderConversationMessages(client, conversationId, oldestMessageSequence, MESSAGE_WINDOW_STEP)
      const el = scrollRef.current
      if (el) {
        pendingPrependScrollRef.current = { scrollHeight: el.scrollHeight, scrollTop: el.scrollTop }
      }
      pinnedRef.current = false
      for (const m of page.messages) {
        observedContentRef.current.add(`message:${m.message_id}:${m.status}:${m.content.length}`)
      }
      if (page.messages.length > 0) {
        setHistoricalMessageIds((prev) => {
          const nextIds = new Set(prev)
          for (const m of page.messages) nextIds.add(m.message_id)
          return nextIds
        })
        setConversation((current) => {
          if (!current || current.conversation_id !== conversationId) return current
          const existingIds = new Set(current.messages.map((m) => m.message_id))
          const prepended = page.messages.filter((m) => !existingIds.has(m.message_id))
          if (prepended.length === 0) return current
          const existingTurnIds = new Set(current.turns.map((t) => t.turn_id))
          const prependedTurns = page.turns.filter((t) => !existingTurnIds.has(t.turn_id))
          setVisibleMessageCount((prev) => prev + prepended.length)
          const mergedMessages = [...prepended, ...current.messages].sort(
            (a, b) => (a.sequence ?? 0) - (b.sequence ?? 0),
          )
          return {
            ...current,
            messages: mergedMessages,
            turns: [...prependedTurns, ...current.turns],
          }
        })
      }
      if (
        page.messages.length === 0 ||
        !page.has_older_messages ||
        page.oldest_message_sequence === null ||
        page.oldest_message_sequence === oldestMessageSequence
      ) {
        setHasOlderMessages(false)
        setOldestMessageSequence(null)
        if (page.has_more_turns === false || !page.has_older_messages) {
          setHasMoreTurns(false)
          setOldestTurnCursor(null)
        }
      } else {
        setHasOlderMessages(true)
        setOldestMessageSequence(page.oldest_message_sequence)
        if (typeof page.has_more_turns === 'boolean') {
          setHasMoreTurns(page.has_more_turns)
          setOldestTurnCursor(page.has_more_turns ? (page.oldest_turn_cursor ?? null) : null)
        }
      }
    } catch {
      // Ignore transient pagination errors so the user can retry by scrolling/clicking
    } finally {
      loadingOlderMessagesRef.current = false
      setLoadingOlderMessages(false)
    }
  }, [client, conversationId, hasOlderMessages, observedContentRef, oldestMessageSequence, pendingPrependScrollRef, pinnedRef, scrollRef, setConversation])

  const loadOlderTurns = useCallback(async () => {
    if (!conversationId || loadingOlderTurns || !oldestTurnCursor) return
    setLoadingOlderTurns(true)
    try {
      const page = await getConversationTurnsPage(client, conversationId, {
        limit: 15,
        beforeTurnId: oldestTurnCursor,
      })
      let minLoadedSeq: number | null = null
      if (page.messages.length > 0 || page.turns.length > 0) {
        setConversation((prev) => {
          if (!prev) return prev
          const existingMsgIds = new Set(prev.messages.map((m) => m.message_id))
          const freshMsgs = page.messages.filter((m) => !existingMsgIds.has(m.message_id))
          const existingTurnIds = new Set((prev.turns ?? []).map((t) => t.turn_id))
          const freshTurns = page.turns.filter((t) => !existingTurnIds.has(t.turn_id))
          const mergedMessages = [...freshMsgs, ...prev.messages].sort(
            (a, b) => (a.sequence ?? 0) - (b.sequence ?? 0),
          )
          if (mergedMessages.length > 0) {
            minLoadedSeq = mergedMessages[0].sequence ?? null
          }
          if (freshMsgs.length > 0) {
            setVisibleMessageCount((v) => v + freshMsgs.length)
          }
          return {
            ...prev,
            messages: mergedMessages,
            turns: [...freshTurns, ...(prev.turns ?? [])],
          }
        })
      }
      if (page.activities.length > 0) {
        dispatch({ type: 'prepend_older', events: page.activities })
      }
      if (page.unclaimedEvents.length > 0) {
        dispatch({ type: 'set_unclaimed_events', events: page.unclaimedEvents })
      }
      setHasMoreTurns(page.has_more)
      setOldestTurnCursor(page.oldest_turn_cursor)
      if (!page.has_more) {
        setHasOlderMessages(false)
        setOldestMessageSequence(null)
      } else if (minLoadedSeq !== null) {
        setOldestMessageSequence(minLoadedSeq)
      }
    } catch {
      // Preserve current turns if pagination fails transiently.
    } finally {
      setLoadingOlderTurns(false)
    }
  }, [client, conversationId, dispatch, loadingOlderTurns, oldestTurnCursor, setConversation])

  const loadOlderActivities = useCallback(async () => {
    if (!hasOlderActivities || oldestActivityId === null || loadingOlderRef.current) return
    loadingOlderRef.current = true
    setLoadingOlderActivities(true)
    const requestOldestId = oldestActivityId
    try {
      const page = await listOlderConversationActivities(client, conversationId, requestOldestId, 150)
      const scrollEl = scrollRef.current
      const nextOldest = page.has_older_activities ? page.oldest_activity_id : null
      if (scrollEl && page.activities.length > 0) {
        pendingPrependScrollRef.current = {
          scrollHeight: scrollEl.scrollHeight,
          scrollTop: scrollEl.scrollTop,
          activityId: nextOldest,
        }
      }
      if (page.activities.length === 0 || !page.has_older_activities || page.oldest_activity_id === requestOldestId) {
        if (page.activities.length > 0) {
          for (const item of page.activities) {
            observedContentRef.current.add(`activity:${item.eventId}`)
          }
          pinnedRef.current = false
          dispatch({ type: 'prepend_older', events: page.activities })
        }
        setHasOlderActivities(false)
        setOldestActivityId(null)
      } else {
        for (const item of page.activities) {
          observedContentRef.current.add(`activity:${item.eventId}`)
        }
        pinnedRef.current = false
        dispatch({ type: 'prepend_older', events: page.activities })
        setHasOlderActivities(true)
        setOldestActivityId(page.oldest_activity_id)
      }
    } catch {
      // Ignore transient pagination errors so the user can retry by scrolling/clicking
    } finally {
      loadingOlderRef.current = false
      setLoadingOlderActivities(false)
    }
  }, [client, conversationId, dispatch, hasOlderActivities, observedContentRef, oldestActivityId, pendingPrependScrollRef, pinnedRef, scrollRef])

  useEffect(() => {
    let cancelled = false
    let timer: number | undefined
    let attempts = 0
    let releaseLoadPriority: (() => void) | null = null
    let turnSyncTimer: number | undefined
    const controller = new AbortController()

    // A turn the server started on its own (queued text made the next turn, a subagent's report) is not in the
    // loaded conversation: without reading it again the chat looks idle while that turn works. The short delay
    // joins the events of one start and skips the read when the send itself already brought the turn.
    const syncStartedTurn = (turnId: string) => {
      if (cancelled || turnSyncTimer !== undefined || knownTurnIdsRef.current.has(turnId)) return
      turnSyncTimer = window.setTimeout(() => {
        turnSyncTimer = undefined
        if (cancelled || knownTurnIdsRef.current.has(turnId)) return
        void loadSnapshot(false, controller.signal).catch(() => undefined)
      }, STARTED_TURN_SYNC_DELAY_MS)
    }

    const reconnect = async (): Promise<void> => {
      if (cancelled) return
      dispatch({ type: 'connection', connection: 'connecting' })
      try {
        await streamConversationEvents(client, conversationId, cursorRef.current, {
          onEvent: (event) => {
            cursorRef.current = event.cursor
            dispatch({ type: 'event', event })
            if ((event.type === 'turn.started' || event.type === 'TURN_STARTED') && !event.parentAgentId) {
              noticeSchedulerRef.current?.cancelConversation(conversationId)
              if (event.turnId) syncStartedTurn(event.turnId)
            }
            const notice = noticeForEvent(event, {
              mode: conversationModeRef.current,
              away: windowIsAway(),
              shownIds: shownNoticesRef.current,
              system_notifications: codeSystemNotificationsRef.current,
              notify_permissions: codeNoticePrefsRef.current.notify_permissions,
              notify_completion: codeNoticePrefsRef.current.notify_completion,
              conversationId,
              projectId: projectIdRef.current ?? null,
            })
            if (notice) {
              const requestId = notice.requestId ?? resolvePermissionRequestId(event)
              const enrichedNotice = {
                ...notice,
                sound: codeNoticePrefsRef.current.notification_sound,
                conversationId,
                projectId: projectIdRef.current ?? null,
                eventType: notice.eventType ?? event.type,
                turnId: notice.turnId ?? event.turnId ?? null,
                requestId: requestId ?? null,
                dedupId: notice.dedupId ?? null,
              }
              if (notice.kind === 'done') {
                noticeSchedulerRef.current?.scheduleCompletion(conversationId, enrichedNotice)
              } else {
                noticeSchedulerRef.current?.notifyAttention(conversationId, enrichedNotice)
              }
            }
            if (
              event.type === 'notification.pushed' &&
              event.notificationMessage &&
              isFreshNotice(event.occurredAt) &&
              !shownNoticesRef.current.has(event.eventId)
            ) {
              shownNoticesRef.current.add(event.eventId)
              const body = event.notificationMessage
              const hasPendingApproval = pendingAttentionStateRef.current.pending
              if (
                !(
                  !hasPendingApproval &&
                  codeSystemNotificationsRef.current &&
                  windowIsAway() &&
                  notifySystem({
                    title: 'Orin',
                    body,
                    conversationId,
                    projectId: projectIdRef.current ?? null,
                  })
                )
              ) {
                setPushNotice({ id: event.eventId, message: body })
              }
            }
            const terminalState = !event.parentAgentId ? terminalStateFnRef.current(event) : null
            if (terminalState) {
              setConversation((current) =>
                current === null
                  ? current
                  : {
                      ...current,
                      state: terminalState,
                      turns: current.turns.map((turn) =>
                        turn.turn_id === event.turnId
                          ? { ...turn, state: terminalState, finished_at: turn.finished_at ?? event.occurredAt ?? null }
                          : turn,
                      ),
                    },
              )
              void loadSnapshot(false, controller.signal).catch(() => undefined)
              window.dispatchEvent(new Event('orin:conversations-updated'))
            }
          },
          onCursor: (cursor) => {
            cursorRef.current = cursor
            dispatch({ type: 'cursor', cursor })
          },
        }, controller.signal)
        if (cancelled || controller.signal.aborted) return
        attempts = 0
        dispatch({ type: 'connection', connection: 'live' })
        await loadSnapshot(false, controller.signal)
        if (cancelled || controller.signal.aborted) return
        timer = window.setTimeout(() => { void reconnect() }, 250)
      } catch (caught) {
        if (cancelled || controller.signal.aborted) return
        if (isResyncError(caught)) {
          // R-34: non-destructive resync preserves visible events/cursor and reconciles via snapshot merge
          dispatch({ type: 'resync' })
          try { await loadSnapshot(false, controller.signal) } catch { if (!cancelled && !controller.signal.aborted) setError('Não foi possível ressincronizar esta conversa.') }
          if (cancelled || controller.signal.aborted) return
          timer = window.setTimeout(() => { void reconnect() }, 250)
          return
        }
        attempts = Math.min(attempts + 1, 5)
        dispatch({ type: 'connection', connection: 'degraded' })
        try { await loadSnapshot(false, controller.signal) } catch { /* the retry below is the recovery */ }
        if (cancelled || controller.signal.aborted) return
        timer = window.setTimeout(() => { void reconnect() }, Math.min(5000, 400 * 2 ** attempts))
      }
    }

    const start = async () => {
      setLoadFailure(null)
      const cached = loadAttempt === 0 ? getCachedConversationSnapshot(client, conversationId) : null
      if (cached) {
        cursorRef.current = cached.cursor
        setLoading(false)
        if (!callerHandlesCacheHydrationRef.current) {
          setConversation((prev) =>
            prev?.conversation_id === conversationId ? prev : cached.conversation,
          )
          setHasOlderActivities(cached.hasOlderActivities)
          setOldestActivityId(cached.oldestActivityId)
          setHasOlderMessages(cached.hasOlderMessages)
          setOldestMessageSequence(cached.oldestMessageSequence)
          setHasMoreTurns(cached.hasMoreTurns)
          setOldestTurnCursor(cached.oldestTurnCursor)
          setHistoricalMessageIds(new Set(cached.conversation.messages.map((m) => m.message_id)))
          dispatch({ type: 'snapshot', events: cached.events, cursor: cached.cursor })
        }
        void listConversations(client, controller.signal)
          .then((list) => { if (!cancelled && !controller.signal.aborted) setChats(list.items) })
          .catch(() => undefined)
        void reconnect()
        try {
          await loadSnapshot(false, controller.signal, { timeoutMs: SNAPSHOT_LOAD_TIMEOUT_MS })
        } catch (caught) {
          if (cancelled || controller.signal.aborted) return
          if (caught instanceof ApiError && caught.status === 404) {
            invalidateConversationSnapshot(client, conversationId)
            onConversationNotFoundRef.current?.(conversationId)
            cancelled = true
            controller.abort()
            if (timer !== undefined) window.clearTimeout(timer)
            setLoadFailure(conversationLoadHeadline(caught))
            setError('Não foi possível carregar esta conversa.')
          }
          // Ignore transient revalidation errors (timeout/network) so the cached conversation stays visible.
        }
        return
      }

      cursorRef.current = '0'
      setLoading(true)
      releaseLoadPriority = beginConversationLoadPriority()
      try {
        await loadSnapshot(true, controller.signal, { timeoutMs: SNAPSHOT_LOAD_TIMEOUT_MS })
        if (cancelled || controller.signal.aborted) return
        void listConversations(client, controller.signal).then((list) => { if (!cancelled && !controller.signal.aborted) setChats(list.items) }).catch(() => undefined)
        void reconnect()
      } catch (caught) {
        if (cancelled || controller.signal.aborted) return
        if (caught instanceof ApiError && caught.status === 404) {
          invalidateConversationSnapshot(client, conversationId)
          onConversationNotFoundRef.current?.(conversationId)
        }
        setLoadFailure(conversationLoadHeadline(caught))
        setError('Não foi possível carregar esta conversa.')
      } finally {
        releaseLoadPriority?.()
        releaseLoadPriority = null
        if (!cancelled) setLoading(false)
      }
    }
    void start()

    return () => {
      cancelled = true
      controller.abort()
      releaseLoadPriority?.()
      releaseLoadPriority = null
      if (timer !== undefined) window.clearTimeout(timer)
      window.clearTimeout(turnSyncTimer)
    }
  }, [
    client,
    codeNoticePrefsRef,
    conversationId,
    conversationModeRef,
    dispatch,
    loadAttempt,
    loadSnapshot,
    noticeSchedulerRef,
    pendingAttentionStateRef,
    projectIdRef,
    setChats,
    setConversation,
    setError,
    setPushNotice,
    shownNoticesRef,
  ])

  useEffect(() => {
    if (!conversationId || typeof window === 'undefined') return
    const handlePulseUpdated = (ev: Event) => {
      const detail = (ev as CustomEvent<Record<string, unknown> | undefined>).detail
      if (!detail || typeof detail !== 'object') return
      const payload =
        detail.payload && typeof detail.payload === 'object' && !Array.isArray(detail.payload)
          ? (detail.payload as Record<string, unknown>)
          : detail
      const nested =
        payload.payload && typeof payload.payload === 'object' && !Array.isArray(payload.payload)
          ? (payload.payload as Record<string, unknown>)
          : payload
      const targetConversationId =
        typeof nested.conversation_id === 'string' ? nested.conversation_id.trim() : ''
      if (targetConversationId && targetConversationId === conversationId) {
        void loadSnapshot(false).catch(() => undefined)
      }
    }
    window.addEventListener(PULSE_UPDATED_EVENT, handlePulseUpdated)
    return () => {
      window.removeEventListener(PULSE_UPDATED_EVENT, handlePulseUpdated)
    }
  }, [conversationId, loadSnapshot])

  return {
    loading,
    setLoading,
    loadFailure,
    setLoadFailure,
    hasOlderActivities,
    setHasOlderActivities,
    oldestActivityId,
    setOldestActivityId,
    loadingOlderActivities,
    hasOlderMessages,
    setHasOlderMessages,
    oldestMessageSequence,
    setOldestMessageSequence,
    loadingOlderMessages,
    setLoadingOlderMessages,
    hasMoreTurns,
    setHasMoreTurns,
    oldestTurnCursor,
    setOldestTurnCursor,
    loadingOlderTurns,
    visibleMessageCount,
    setVisibleMessageCount,
    historicalMessageIds,
    setHistoricalMessageIds,
    cursorRef,
    loadingOlderRef,
    loadingOlderMessagesRef,
    loadSnapshot,
    loadOlderMessages,
    loadOlderTurns,
    loadOlderActivities,
  }
}
