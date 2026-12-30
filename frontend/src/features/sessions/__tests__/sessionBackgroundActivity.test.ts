import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiClient } from '../../../api/client'
import type { AgentRunItem } from '../../../api/conversations'
import {
  clearRunningSubagents,
  publishRunningSubagents,
} from '../../conversations/liveSubagentsStore'
import {
  beginConversationLoadPriority,
  clearConversationBackgroundActivity,
  countActiveBackgroundWorkTasks,
  formatSessionActivityReason,
  isLongLivedIdleServiceTask,
  reportConversationBackgroundActivity,
  resolveSessionActivity,
  useWatchSessionsBackgroundActivity,
} from '../sessionBackgroundActivity'
import {
  DELETE_UNDO_MS,
  confirmDelete,
  getSessionStore,
  requestDelete,
  resetSessionStore,
  updateSessionState,
  useSessionStore,
  formatSessionActivityReason as reExportedFormatReason,
  resolveSessionActivity as reExportedResolveActivity,
  reportConversationBackgroundActivity as reExportedReportActivity,
  clearConversationBackgroundActivity as reExportedClearActivity,
  useWatchSessionsBackgroundActivity as reExportedWatchHook,
} from '../sessionStore'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function makeAgentRun(
  overrides: Partial<AgentRunItem> & Pick<AgentRunItem, 'agent_id'>,
): AgentRunItem {
  return {
    user_id: 'user-1',
    conversation_id: 'conv-live',
    turn_id: null,
    parent_agent_id: null,
    subagent_type: 'general',
    provider: null,
    model_id: null,
    effort: null,
    state: 'running',
    task_digest: '',
    history_path: null,
    worktree_path: null,
    pipeline_run_id: null,
    last_activity_at: null,
    elapsed_seconds: null,
    current_tool: null,
    tool_calls: 0,
    input_tokens: 0,
    output_tokens: 0,
    cost_usd: null,
    result_ref: null,
    created_at: null,
    finished_at: null,
    stalled: false,
    merge_state: null,
    ...overrides,
  }
}

function setDocumentHidden(hidden: boolean): void {
  Object.defineProperty(document, 'hidden', {
    configurable: true,
    get: () => hidden,
  })
}

describe('sessionBackgroundActivity — formatting and resolution', () => {
  beforeEach(() => {
    window.localStorage.clear()
    resetSessionStore()
    clearRunningSubagents()
  })

  afterEach(() => {
    clearRunningSubagents()
    resetSessionStore()
    window.localStorage.clear()
    vi.restoreAllMocks()
  })

  it('re-exports the full public contract from sessionStore', () => {
    expect(reExportedFormatReason).toBe(formatSessionActivityReason)
    expect(reExportedResolveActivity).toBe(resolveSessionActivity)
    expect(reExportedReportActivity).toBe(reportConversationBackgroundActivity)
    expect(reExportedClearActivity).toBe(clearConversationBackgroundActivity)
    expect(reExportedWatchHook).toBe(useWatchSessionsBackgroundActivity)
  })

  it('formats all pt-BR activity reason combinations cleanly', () => {
    expect(
      formatSessionActivityReason({
        mainActive: false,
        runningSubagents: 0,
        stalledSubagents: 0,
        runningProcesses: 0,
      }),
    ).toBeNull()

    expect(
      formatSessionActivityReason({
        mainActive: true,
        runningSubagents: 0,
        runningProcesses: 0,
      }),
    ).toBe('Agente principal trabalhando')

    expect(
      formatSessionActivityReason({
        mainActive: false,
        runningSubagents: 1,
        runningProcesses: 0,
      }),
    ).toBe('1 subagente trabalhando')

    expect(
      formatSessionActivityReason({
        mainActive: false,
        runningSubagents: 2,
        stalledSubagents: 1,
        runningProcesses: 0,
      }),
    ).toBe('3 subagentes trabalhando')

    expect(
      formatSessionActivityReason({
        mainActive: false,
        runningSubagents: 0,
        stalledSubagents: 1,
        runningProcesses: 0,
      }),
    ).toBe('1 subagente trabalhando')

    expect(
      formatSessionActivityReason({
        mainActive: false,
        runningSubagents: 0,
        runningProcesses: 1,
      }),
    ).toBe('1 processo em segundo plano')

    expect(
      formatSessionActivityReason({
        mainActive: false,
        runningSubagents: 0,
        runningProcesses: 3,
      }),
    ).toBe('3 processos em segundo plano')

    expect(
      formatSessionActivityReason({
        mainActive: true,
        runningSubagents: 1,
        runningProcesses: 0,
      }),
    ).toBe('Agente principal e 1 subagente trabalhando')

    expect(
      formatSessionActivityReason({
        mainActive: true,
        runningSubagents: 3,
        runningProcesses: 0,
      }),
    ).toBe('Agente principal e 3 subagentes trabalhando')

    expect(
      formatSessionActivityReason({
        mainActive: true,
        runningSubagents: 0,
        runningProcesses: 1,
      }),
    ).toBe('Agente principal e 1 processo em segundo plano')

    expect(
      formatSessionActivityReason({
        mainActive: true,
        runningSubagents: 0,
        runningProcesses: 2,
      }),
    ).toBe('Agente principal e 2 processos em segundo plano')

    expect(
      formatSessionActivityReason({
        mainActive: false,
        runningSubagents: 2,
        runningProcesses: 1,
      }),
    ).toBe('2 subagentes e 1 processo em segundo plano')

    expect(
      formatSessionActivityReason({
        mainActive: true,
        runningSubagents: 2,
        runningProcesses: 1,
      }),
    ).toBe('Agente principal, 2 subagentes e 1 processo em segundo plano')

    expect(
      formatSessionActivityReason({
        mainActive: false,
        waitingUser: true,
        runningSubagents: 0,
        runningProcesses: 0,
      }),
    ).toBe('Aguardando sua resposta')

    expect(
      formatSessionActivityReason({
        mainActive: false,
        waitingUser: true,
        runningSubagents: 2,
        runningProcesses: 0,
      }),
    ).toBe('Aguardando sua resposta · 2 subagentes trabalhando')

    expect(
      formatSessionActivityReason({
        mainActive: false,
        waitingUser: true,
        runningSubagents: 1,
        runningProcesses: 2,
      }),
    ).toBe('Aguardando sua resposta · 1 subagente e 2 processos em segundo plano')
  })

  it('resolves effective session activity from store state and background activity', () => {
    // Idle with nothing in background -> no activity
    expect(resolveSessionActivity('c1', 'completed')).toEqual({
      state: 'completed',
      reason: null,
      hasActivity: false,
      hasBackgroundWork: false,
      runningSubagents: 0,
      stalledSubagents: 0,
      runningProcesses: 0,
    })

    // Main active alone
    updateSessionState('c1', 'streaming')
    expect(resolveSessionActivity('c1', undefined)).toEqual({
      state: 'running',
      reason: 'Agente principal trabalhando',
      hasActivity: true,
      hasBackgroundWork: false,
      runningSubagents: 0,
      stalledSubagents: 0,
      runningProcesses: 0,
    })

    // Main finished, but stalled subagent keeps dot lit
    updateSessionState('c1', 'completed')
    reportConversationBackgroundActivity('c1', { stalledSubagents: 1 })
    expect(resolveSessionActivity('c1', 'completed')).toEqual({
      state: 'running',
      reason: '1 subagente trabalhando',
      hasActivity: true,
      hasBackgroundWork: true,
      runningSubagents: 0,
      stalledSubagents: 1,
      runningProcesses: 0,
    })

    // Partial merge adds runningProcesses without clobbering stalledSubagents
    reportConversationBackgroundActivity('c1', { runningSubagents: 1, runningProcesses: 2 })
    expect(resolveSessionActivity('c1', 'completed')).toEqual({
      state: 'running',
      reason: '2 subagentes e 2 processos em segundo plano',
      hasActivity: true,
      hasBackgroundWork: true,
      runningSubagents: 1,
      stalledSubagents: 1,
      runningProcesses: 2,
    })

    // waiting_user keeps waiting_user state while still reporting background work
    expect(resolveSessionActivity('c1', 'waiting_user')).toEqual({
      state: 'waiting_user',
      reason: 'Aguardando sua resposta · 2 subagentes e 2 processos em segundo plano',
      hasActivity: true,
      hasBackgroundWork: true,
      runningSubagents: 1,
      stalledSubagents: 1,
      runningProcesses: 2,
    })

    // Zeroing everything turns off the dot
    reportConversationBackgroundActivity('c1', {
      runningSubagents: 0,
      stalledSubagents: 0,
      runningProcesses: 0,
    })
    expect(resolveSessionActivity('c1', 'completed')).toEqual({
      state: 'completed',
      reason: null,
      hasActivity: false,
      hasBackgroundWork: false,
      runningSubagents: 0,
      stalledSubagents: 0,
      runningProcesses: 0,
    })
  })

  it('avoids notifying store subscribers when reported numbers do not change', () => {
    let renders = 0
    const { unmount } = renderHook(() => {
      renders += 1
      return useSessionStore()
    })
    expect(renders).toBe(1)

    act(() => {
      // Reporting all zeroes on an absent conversation is a no-op
      reportConversationBackgroundActivity('c-noop', {
        runningSubagents: 0,
        stalledSubagents: 0,
        runningProcesses: 0,
      })
    })
    expect(renders).toBe(1)

    act(() => {
      reportConversationBackgroundActivity('c-noop', { runningSubagents: 2 })
    })
    expect(renders).toBe(2)

    act(() => {
      reportConversationBackgroundActivity('c-noop', { runningSubagents: 2 })
    })
    expect(renders).toBe(2)

    act(() => {
      clearConversationBackgroundActivity('c-noop')
    })
    expect(renders).toBe(3)
    expect(getSessionStore().backgroundActivity['c-noop']).toBeUndefined()
    unmount()
  })

  it('clears cached background activity when a deleted conversation finishes removing', async () => {
    vi.useFakeTimers()
    try {
      reportConversationBackgroundActivity('c-del', { runningSubagents: 1, runningProcesses: 1 })
      expect(getSessionStore().backgroundActivity['c-del']).toBeDefined()

      requestDelete({ id: 'c-del', title: 'Apagar' })
      const remove = vi.fn().mockResolvedValue(undefined)
      confirmDelete(remove)

      // Still inside undo window -> cache not dropped yet
      expect(getSessionStore().backgroundActivity['c-del']).toBeDefined()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(DELETE_UNDO_MS + 50)
      })
      expect(remove).toHaveBeenCalledWith('c-del')
      expect(getSessionStore().backgroundActivity['c-del']).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('useWatchSessionsBackgroundActivity', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    setDocumentHidden(false)
    window.localStorage.clear()
    resetSessionStore()
    clearRunningSubagents()
  })

  afterEach(() => {
    clearRunningSubagents()
    resetSessionStore()
    setDocumentHidden(false)
    window.localStorage.clear()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('deduplicates polling across simultaneous mounts and cleans up timers on final unmount', async () => {
    let subCalls = 0
    let taskCalls = 0
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : String(input)
      if (url.includes('/subagents/mode')) {
        subCalls += 1
        return jsonResponse({ running_subagents: 1, stalled_subagents: 0 })
      }
      if (url.includes('/background-tasks')) {
        taskCalls += 1
        return jsonResponse({ processes: [] })
      }
      return jsonResponse({})
    })
    const client = new ApiClient({ fetchImpl, maxAttempts: 1 })

    const mountA = renderHook(() =>
      useWatchSessionsBackgroundActivity(client, ['conv-1'], { activeConversationId: 'conv-1' }),
    )
    const mountB = renderHook(() =>
      useWatchSessionsBackgroundActivity(client, ['conv-1', 'conv-1']),
    )

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(subCalls).toBe(1)
    // /background-tasks starts after the initial 1.5s stagger so it never competes with boot
    expect(taskCalls).toBe(0)
    expect(resolveSessionActivity('conv-1', 'completed').reason).toBe('1 subagente trabalhando')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500)
    })
    expect(taskCalls).toBe(1)

    // Unmounting A keeps B polling on the 10s subagent cadence
    mountA.unmount()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8_500)
    })
    expect(subCalls).toBe(2)

    // Unmounting B stops all timers completely
    mountB.unmount()
    const subsAfterStop = subCalls
    const tasksAfterStop = taskCalls
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000)
    })
    expect(subCalls).toBe(subsAfterStop)
    expect(taskCalls).toBe(tasksAfterStop)
  })

  it('tracks active subagents and running/starting/queued processes, ignoring exited ones, and turns off when both finish', async () => {
    let runningSubagents = 1
    let stalledSubagents = 1
    let processes: Array<{ pid: number; status: string }> = [
      { pid: 101, status: 'running' },
      { pid: 102, status: 'starting' },
      { pid: 103, status: 'queued' },
      { pid: 104, status: 'exited' },
      { pid: 105, status: 'stopped' },
      { pid: 106, status: 'failed' },
      { pid: 107, status: 'completed' },
    ]
    let taskCalls = 0

    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : String(input)
      if (url.includes('/subagents/mode')) {
        return jsonResponse({
          running_subagents: runningSubagents,
          stalled_subagents: stalledSubagents,
        })
      }
      if (url.includes('/background-tasks')) {
        taskCalls += 1
        return jsonResponse({ processes })
      }
      return jsonResponse({})
    })
    const client = new ApiClient({ fetchImpl, maxAttempts: 1 })

    const { unmount } = renderHook(() =>
      useWatchSessionsBackgroundActivity(client, ['conv-bg']),
    )

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await vi.advanceTimersByTimeAsync(1_500)
    })

    expect(taskCalls).toBe(1)
    expect(resolveSessionActivity('conv-bg', 'completed')).toEqual({
      state: 'running',
      reason: '2 subagentes e 3 processos em segundo plano',
      hasActivity: true,
      hasBackgroundWork: true,
      runningSubagents: 1,
      stalledSubagents: 1,
      runningProcesses: 3,
    })

    // Because runningProcesses > 0, /background-tasks polls every 25s (not 12s)
    runningSubagents = 0
    stalledSubagents = 0
    processes = [
      { pid: 101, status: 'exited' },
      { pid: 102, status: 'stopped' },
    ]

    await act(async () => {
      await vi.advanceTimersByTimeAsync(24_000)
    })
    expect(taskCalls).toBe(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000)
    })

    expect(taskCalls).toBe(2)
    expect(resolveSessionActivity('conv-bg', 'completed')).toEqual({
      state: 'completed',
      reason: null,
      hasActivity: false,
      hasBackgroundWork: false,
      runningSubagents: 0,
      stalledSubagents: 0,
      runningProcesses: 0,
    })

    // Now idle -> /background-tasks slows down to 60s (no call at +25s)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(25_000)
    })
    expect(taskCalls).toBe(2)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(35_000)
    })
    expect(taskCalls).toBe(3)

    unmount()
  })

  it('caps watched conversations to 24, limits concurrency to 1, and limits background-tasks polling to 8 priority conversations plus active ones', async () => {
    let currentInFlight = 0
    let maxInFlight = 0
    const seenSubagentIds = new Set<string>()
    const seenTaskIds = new Set<string>()
    const pendingResolvers: Array<() => void> = []

    const fetchImpl = vi.fn<typeof fetch>().mockImplementation((input) => {
      const url = typeof input === 'string' ? input : String(input)
      const subMatch = url.match(/\/v1\/conversations\/([^/]+)\/subagents\/mode/)
      if (subMatch) seenSubagentIds.add(decodeURIComponent(subMatch[1]))
      const taskMatch = url.match(/\/v1\/conversations\/([^/]+)\/background-tasks/)
      if (taskMatch) seenTaskIds.add(decodeURIComponent(taskMatch[1]))
      currentInFlight += 1
      maxInFlight = Math.max(maxInFlight, currentInFlight)
      return new Promise<Response>((resolve) => {
        pendingResolvers.push(() => {
          currentInFlight -= 1
          resolve(
            url.includes('/subagents/mode')
              ? jsonResponse({ running_subagents: 0, stalled_subagents: 0 })
              : jsonResponse({ processes: [] }),
          )
        })
      })
    })
    const client = new ApiClient({ fetchImpl, maxAttempts: 1 })

    const thirtyIds = Array.from({ length: 30 }, (_, idx) => `c-${idx + 1}`)
    const { unmount } = renderHook(() =>
      useWatchSessionsBackgroundActivity(client, thirtyIds, { activeConversationId: 'c-30' }),
    )

    // Strict concurrency cap of 1 (never saturates Electron's 6 HTTP/1.1 sockets)
    expect(currentInFlight).toBe(1)
    expect(maxInFlight).toBe(1)

    const drainPending = async () => {
      while (pendingResolvers.length > 0) {
        await act(async () => {
          const next = pendingResolvers.shift()
          next?.()
          await Promise.resolve()
          await Promise.resolve()
        })
      }
    }

    // Advance in small slices past all initial staggers (24 * 150ms = 3.6s; 1.5s + 7 * 500ms = 5s)
    await drainPending()
    for (let step = 0; step < 30; step += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200)
      })
      await drainPending()
    }

    expect(maxInFlight).toBe(1)
    expect(seenSubagentIds.size).toBe(24)
    expect(seenSubagentIds.has('c-30')).toBe(true)
    expect(seenSubagentIds.has('c-1')).toBe(true)
    expect(seenSubagentIds.has('c-24')).toBe(false)

    // Only top 8 priority conversations (active c-30 + c-1..c-7) poll /background-tasks
    expect(seenTaskIds.size).toBe(8)
    expect(seenTaskIds.has('c-30')).toBe(true)
    expect(seenTaskIds.has('c-7')).toBe(true)
    expect(seenTaskIds.has('c-8')).toBe(false)

    // A non-top-8 conversation that already has runningProcesses > 0 still gets /background-tasks polled
    act(() => {
      reportConversationBackgroundActivity('c-15', { runningProcesses: 1 })
    })
    for (let step = 0; step < 5; step += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_500)
      })
      await drainPending()
    }
    expect(seenTaskIds.has('c-15')).toBe(true)
    expect(maxInFlight).toBe(1)

    unmount()
  })

  it('pauses the queue during beginConversationLoadPriority, aborts in-flight background-tasks without counting errors, and resumes after release', async () => {
    let taskRequests = 0
    let abortedTaskSignals = 0
    let blockSecondTask = true
    let resolveBlockedTask: (() => void) | null = null

    const fetchImpl = vi.fn<typeof fetch>().mockImplementation((input, init) => {
      const url = typeof input === 'string' ? input : String(input)
      if (url.includes('/subagents/mode')) {
        return Promise.resolve(jsonResponse({ running_subagents: 0, stalled_subagents: 0 }))
      }
      if (url.includes('/background-tasks')) {
        taskRequests += 1
        if (taskRequests === 1) {
          return Promise.resolve(
            jsonResponse({
              processes: [
                { pid: 201, status: 'running' },
                { pid: 202, status: 'running' },
              ],
            }),
          )
        }
        if (taskRequests === 2 && blockSecondTask) {
          return new Promise<Response>((resolve, reject) => {
            const onAbort = () => {
              abortedTaskSignals += 1
              reject(new DOMException('Aborted', 'AbortError'))
            }
            if (init?.signal?.aborted) {
              onAbort()
              return
            }
            init?.signal?.addEventListener('abort', onAbort, { once: true })
            resolveBlockedTask = () => {
              init?.signal?.removeEventListener('abort', onAbort)
              resolve(jsonResponse({ processes: [{ pid: 201, status: 'running' }] }))
            }
          })
        }
        return Promise.resolve(jsonResponse({ processes: [{ pid: 201, status: 'running' }] }))
      }
      return Promise.resolve(jsonResponse({}))
    })
    const client = new ApiClient({ fetchImpl, maxAttempts: 1 })

    const { unmount } = renderHook(() =>
      useWatchSessionsBackgroundActivity(client, ['conv-prio'], { activeConversationId: 'conv-prio' }),
    )

    // Initial subagents + tasks (at 1.5s) populate 2 running processes
    await act(async () => {
      await Promise.resolve()
      await vi.advanceTimersByTimeAsync(1_500)
    })
    expect(taskRequests).toBe(1)
    expect(resolveSessionActivity('conv-prio', 'completed').runningProcesses).toBe(2)

    // Advance 25s so the 2nd /background-tasks poll starts and stays in-flight
    await act(async () => {
      await vi.advanceTimersByTimeAsync(25_000)
    })
    expect(taskRequests).toBe(2)
    expect(resolveBlockedTask).not.toBeNull()

    // Interactive conversation load begins -> aborts in-flight /background-tasks and pauses queue
    const releaseA = beginConversationLoadPriority()
    const releaseB = beginConversationLoadPriority()
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(abortedTaskSignals).toBe(1)
    // Aborting for priority must NOT clear state or count as a failure
    expect(resolveSessionActivity('conv-prio', 'completed').runningProcesses).toBe(2)

    const requestsWhilePaused = fetchImpl.mock.calls.length
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000)
    })
    expect(fetchImpl.mock.calls.length).toBe(requestsWhilePaused)

    // Releasing only one nested priority (or calling releaseA twice) keeps the queue paused
    releaseA()
    releaseA()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000)
    })
    expect(fetchImpl.mock.calls.length).toBe(requestsWhilePaused)

    // Final release resumes after the 350ms breathing window and retries the aborted /background-tasks
    blockSecondTask = false
    releaseB()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200)
    })
    expect(taskRequests).toBe(2)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(200)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(taskRequests).toBe(3)
    expect(resolveSessionActivity('conv-prio', 'completed').runningProcesses).toBe(1)

    unmount()
  })

  it('pauses while document.hidden, staggers subagents on focus without bursting background-tasks, and throttles focus by 8s', async () => {
    const subEvents: Array<{ id: string; at: number }> = []
    let taskCalls = 0
    let runningSubagents = 0
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : String(input)
      const subMatch = url.match(/\/v1\/conversations\/([^/]+)\/subagents\/mode/)
      if (subMatch) {
        subEvents.push({ id: decodeURIComponent(subMatch[1]), at: Date.now() })
        return jsonResponse({ running_subagents: runningSubagents, stalled_subagents: 0 })
      }
      if (url.includes('/background-tasks')) {
        taskCalls += 1
        return jsonResponse({ processes: [] })
      }
      return jsonResponse({})
    })
    const client = new ApiClient({ fetchImpl, maxAttempts: 1 })

    setDocumentHidden(true)
    const { unmount } = renderHook(() =>
      useWatchSessionsBackgroundActivity(client, ['conv-2', 'conv-3'], {
        activeConversationId: 'conv-active',
      }),
    )

    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000)
    })
    expect(subEvents).toHaveLength(0)
    expect(taskCalls).toBe(0)

    // Tab becomes visible -> staggers subagents by 250ms starting with activeConversationId
    runningSubagents = 2
    const visibleAt = Date.now()
    await act(async () => {
      setDocumentHidden(false)
      document.dispatchEvent(new Event('visibilitychange'))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(subEvents.map((e) => e.id)).toEqual(['conv-active'])
    expect(resolveSessionActivity('conv-active', 'completed').reason).toBe('2 subagentes trabalhando')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(250)
    })
    expect(subEvents.map((e) => e.id)).toEqual(['conv-active', 'conv-2'])

    await act(async () => {
      await vi.advanceTimersByTimeAsync(250)
    })
    expect(subEvents.map((e) => e.id)).toEqual(['conv-active', 'conv-2', 'conv-3'])
    expect(subEvents[1].at - visibleAt).toBeGreaterThanOrEqual(250)
    expect(subEvents[2].at - visibleAt).toBeGreaterThanOrEqual(500)

    // Let initial /background-tasks polls settle (each schedules next idle poll at +60s)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_500)
    })
    const tasksAfterInitial = taskCalls
    expect(tasksAfterInitial).toBe(3)

    // Window focus within 8s is throttled
    const subsBeforeThrottledFocus = subEvents.length
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
      await Promise.resolve()
    })
    expect(subEvents.length).toBe(subsBeforeThrottledFocus)

    // After > 8s, window focus staggers /subagents/mode again but NEVER bursts /background-tasks
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_500)
    })
    const subsBeforeFocus = subEvents.length
    const tasksBeforeFocus = taskCalls
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(subEvents.length).toBe(subsBeforeFocus + 1)
    expect(subEvents[subEvents.length - 1].id).toBe('conv-active')
    expect(taskCalls).toBe(tasksBeforeFocus)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500)
    })
    expect(subEvents.length).toBe(subsBeforeFocus + 3)
    expect(taskCalls).toBe(tasksBeforeFocus)

    unmount()
  })

  it('tolerates transient network failures, resets after 2 consecutive failures, clears on 404 with 120s backoff, and ignores partial mocks silently', async () => {
    let modeBehavior: 'ok' | 'fail' | '404' = 'ok'
    let modeCalls = 0
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : String(input)
      if (url.includes('/subagents/mode')) {
        modeCalls += 1
        if (modeBehavior === 'ok') return jsonResponse({ running_subagents: 2, stalled_subagents: 0 })
        if (modeBehavior === '404') return jsonResponse({ error: { code: 'not_found' } }, 404)
        throw new Error('network down')
      }
      if (url.includes('/background-tasks')) {
        return jsonResponse({ processes: [] })
      }
      return jsonResponse({})
    })
    const client = new ApiClient({ fetchImpl, maxAttempts: 1 })

    const { unmount } = renderHook(() =>
      useWatchSessionsBackgroundActivity(client, ['conv-err']),
    )

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(resolveSessionActivity('conv-err', 'completed').runningSubagents).toBe(2)

    // 1st transient failure preserves last known state
    modeBehavior = 'fail'
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(resolveSessionActivity('conv-err', 'completed').runningSubagents).toBe(2)

    // 2nd consecutive failure resets subagent counts to 0
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(resolveSessionActivity('conv-err', 'completed').runningSubagents).toBe(0)

    // Recover then hit 404 -> removes entry completely and backs off for 120s
    modeBehavior = 'ok'
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(getSessionStore().backgroundActivity['conv-err']?.runningSubagents).toBe(2)

    modeBehavior = '404'
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(getSessionStore().backgroundActivity['conv-err']).toBeUndefined()

    // Within the 120s 404 backoff window, neither timers nor focus retry the endpoint
    const callsAt404 = modeCalls
    modeBehavior = 'ok'
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
      window.dispatchEvent(new Event('focus'))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(modeCalls).toBe(callsAt404)

    // Once 120s backoff expires, polling resumes cleanly
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })
    expect(modeCalls).toBe(callsAt404 + 1)
    unmount()

    // Partial mock returning undefined from fetchImpl must not throw or leave unhandled rejections
    const brokenClient = new ApiClient({ fetchImpl: vi.fn<typeof fetch>(), maxAttempts: 1 })
    const broken = renderHook(() =>
      useWatchSessionsBackgroundActivity(brokenClient, ['conv-undefined']),
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(getSessionStore().backgroundActivity['conv-undefined']).toBeUndefined()
    broken.unmount()
  })

  it('syncs immediately from liveSubagentsStore without double-counting stalled subagents', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : String(input)
      if (url.includes('/subagents/mode')) {
        return jsonResponse({ running_subagents: 0, stalled_subagents: 0 })
      }
      return jsonResponse({ processes: [] })
    })
    const client = new ApiClient({ fetchImpl, maxAttempts: 1 })

    const { unmount } = renderHook(() =>
      useWatchSessionsBackgroundActivity(client, ['conv-live']),
    )

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    act(() => {
      publishRunningSubagents('conv-live', [
        makeAgentRun({
          agent_id: 'sub-1',
          name: 'Explorer',
          subagent_type: 'explore',
          state: 'running',
          health: 'healthy',
        }),
        makeAgentRun({
          agent_id: 'sub-2',
          name: 'Worker',
          subagent_type: 'general',
          state: 'stalled',
          health: 'stalled',
          stalled: true,
        }),
      ])
    })

    expect(resolveSessionActivity('conv-live', 'completed')).toEqual({
      state: 'running',
      reason: '2 subagentes trabalhando',
      hasActivity: true,
      hasBackgroundWork: true,
      runningSubagents: 1,
      stalledSubagents: 1,
      runningProcesses: 0,
    })

    unmount()
  })

  it('keeps the dot off when only long-lived idle services run, and lights up for real background work', async () => {
    let processes: Array<{
      pid: number
      status: string
      command: string
      kind?: string
      url?: string | null
    }> = [
      {
        pid: 301,
        status: 'running',
        command: 'ssh -N -L 6094:127.0.0.1:6094 host',
      },
      {
        pid: 302,
        status: 'running',
        kind: 'preview',
        command: 'node custom-server.mjs',
        url: 'http://127.0.0.1:5173',
      },
    ]

    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : String(input)
      if (url.includes('/subagents/mode')) {
        return jsonResponse({ running_subagents: 0, stalled_subagents: 0 })
      }
      if (url.includes('/background-tasks')) {
        return jsonResponse({ processes })
      }
      return jsonResponse({})
    })
    const client = new ApiClient({ fetchImpl, maxAttempts: 1 })

    const { unmount } = renderHook(() =>
      useWatchSessionsBackgroundActivity(client, ['conv-tunnel'], {
        activeConversationId: 'conv-tunnel',
      }),
    )

    // Initial poll settles: only SSH tunnel + preview server running -> dot stays off
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await vi.advanceTimersByTimeAsync(1_500)
    })

    expect(resolveSessionActivity('conv-tunnel', 'completed')).toEqual({
      state: 'completed',
      reason: null,
      hasActivity: false,
      hasBackgroundWork: false,
      runningSubagents: 0,
      stalledSubagents: 0,
      runningProcesses: 0,
    })

    // A real background job (`py -c ...`) starts alongside the SSH tunnel -> counts only 1 real process
    processes = [
      {
        pid: 301,
        status: 'running',
        command: 'ssh -N -L 6094:127.0.0.1:6094 host',
      },
      {
        pid: 303,
        status: 'running',
        command: 'py -c "import time; time.sleep(60)"',
      },
    ]

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })

    expect(resolveSessionActivity('conv-tunnel', 'completed')).toEqual({
      state: 'running',
      reason: '1 processo em segundo plano',
      hasActivity: true,
      hasBackgroundWork: true,
      runningSubagents: 0,
      stalledSubagents: 0,
      runningProcesses: 1,
    })

    // Remote SSH command without tunnel flags (`ssh host "build.sh"`) also keeps dot lit
    processes = [
      {
        pid: 301,
        status: 'running',
        command: 'ssh -N -L 6094:127.0.0.1:6094 host',
      },
      {
        pid: 304,
        status: 'running',
        command: 'ssh host "build.sh"',
      },
    ]

    await act(async () => {
      await vi.advanceTimersByTimeAsync(25_000)
    })

    expect(resolveSessionActivity('conv-tunnel', 'completed')).toEqual({
      state: 'running',
      reason: '1 processo em segundo plano',
      hasActivity: true,
      hasBackgroundWork: true,
      runningSubagents: 0,
      stalledSubagents: 0,
      runningProcesses: 1,
    })

    // Once real job exits and only tunnel remains -> dot turns back off
    processes = [
      {
        pid: 301,
        status: 'running',
        command: 'ssh -N -L 6094:127.0.0.1:6094 host',
      },
      {
        pid: 304,
        status: 'exited',
        command: 'ssh host "build.sh"',
      },
    ]

    await act(async () => {
      await vi.advanceTimersByTimeAsync(25_000)
    })

    expect(resolveSessionActivity('conv-tunnel', 'completed')).toEqual({
      state: 'completed',
      reason: null,
      hasActivity: false,
      hasBackgroundWork: false,
      runningSubagents: 0,
      stalledSubagents: 0,
      runningProcesses: 0,
    })

    unmount()
  })
})

describe('isLongLivedIdleServiceTask and countActiveBackgroundWorkTasks', () => {
  it('treats preview kind and non-empty url as long-lived idle services', () => {
    expect(isLongLivedIdleServiceTask({ kind: 'preview', command: 'node app.js' })).toBe(true)
    expect(isLongLivedIdleServiceTask({ kind: 'PREVIEW', command: '' })).toBe(true)
    expect(
      isLongLivedIdleServiceTask({
        kind: 'shell',
        url: 'http://127.0.0.1:5173',
        command: 'node custom.mjs',
      }),
    ).toBe(true)
    expect(
      isLongLivedIdleServiceTask({
        kind: 'shell',
        url: '   ',
        command: 'node script.mjs',
      }),
    ).toBe(false)
    expect(isLongLivedIdleServiceTask(null)).toBe(false)
    expect(isLongLivedIdleServiceTask(undefined)).toBe(false)
  })

  it('detects SSH/autossh port-forward tunnels without flagging remote SSH work commands', () => {
    const tunnelCommands = [
      'ssh -N -L 6094:127.0.0.1:6094 host',
      'ssh.exe -NL 6094:127.0.0.1:6094 user@example.com',
      '"C:\\Windows\\System32\\OpenSSH\\ssh.exe" -N -L 6094:127.0.0.1:6094 host',
      'ssh -fN -L 8080:localhost:80 host',
      'ssh -NfL 6094:127.0.0.1:6094 host',
      'ssh -CNL 5900:127.0.0.1:5900 host',
      'ssh -R 9000:127.0.0.1:3000 host',
      'ssh -D 1080 host',
      'ssh -o ServerAliveInterval=30 -o ExitOnForwardFailure=yes -N -L 6094:127.0.0.1:6094 host',
      'autossh -M 0 -N -L 6094:127.0.0.1:6094 host',
      'bash -lc "ssh -N -L 6094:127.0.0.1:6094 host >/dev/null 2>&1 &"',
    ]
    for (const command of tunnelCommands) {
      expect(isLongLivedIdleServiceTask({ command }), command).toBe(true)
    }

    const realSshWorkCommands = [
      'ssh host "ls -la"',
      'ssh host "python run.py"',
      'ssh host "comando"',
      'ssh host "build.sh"',
      'ssh -i ~/.ssh/id_ed25519 -o StrictHostKeyChecking=no -o LogLevel=ERROR host "ls -L -R"',
      'ssh -p 2222 user@host "python script.py -N --watch"',
    ]
    for (const command of realSshWorkCommands) {
      expect(isLongLivedIdleServiceTask({ command }), command).toBe(false)
    }
  })

  it('detects remote desktop, VNC, noVNC, websockify and external tunnels', () => {
    const remoteDisplayAndTunnels = [
      'websockify --web /usr/share/novnc 6080 localhost:5900',
      'python -m websockify 6080 localhost:5900',
      'novnc --listen 6080',
      '/usr/share/novnc/utils/novnc_proxy --vnc localhost:5900',
      'x11vnc -display :99 -forever',
      'vncserver :1',
      'tigervnc :1',
      'Xtigervnc :1 -geometry 1280x720',
      'Xvfb :99 -screen 0 1280x720x24',
      'sshuttle -r host 0/0',
      'cloudflared tunnel --url http://localhost:3000',
      'cloudflared --no-autoupdate tunnel run my-tunnel',
      'ngrok http 3000',
      'localtunnel --port 3000',
      'npx -y localtunnel --port 3000',
      'lt --port 3000',
      'npx lt --port=3000',
      'chisel client example.com:8080 R:3000:localhost:3000',
      'frpc -c frpc.toml',
    ]
    for (const command of remoteDisplayAndTunnels) {
      expect(isLongLivedIdleServiceTask({ command }), command).toBe(true)
    }

    expect(isLongLivedIdleServiceTask({ command: 'cloudflared --version' })).toBe(false)
    expect(isLongLivedIdleServiceTask({ command: 'xvfb-run pytest' })).toBe(false)
  })

  it('detects local dev servers and continuous watchers', () => {
    const serversAndWatchers = [
      'uvicorn app.main:app --reload',
      'py -m uvicorn app.main:app --port 8000',
      'gunicorn app:app -w 4',
      'nodemon index.js',
      'npx nodemon server.ts',
      'python -m http.server 8000',
      'py -3 -m http.server 8080',
      'live-server --port=8080',
      'npx live-server',
      'storybook dev -p 6006',
      'npx storybook -p 6006',
      'flask run --port 5000',
      'python -m flask --app app run',
      'python manage.py runserver 0.0.0.0:8000',
      'py ./backend/manage.py runserver',
      'php -S 127.0.0.1:8000 -t public',
      'next dev',
      'npx next dev -p 3000',
      'vite',
      'npx vite --port 5173',
      'vite preview --port 4173',
      'npm run dev',
      'npm start',
      'npm run start',
      'npm run serve',
      'npm run preview',
      'pnpm dev',
      'pnpm run dev',
      'pnpm start',
      'pnpm serve',
      'pnpm preview',
      'yarn dev',
      'yarn run start',
      'yarn serve',
      'yarn preview',
      'bun dev',
      'bun run dev',
      'bun start',
      'bun serve',
      'bun preview',
      'cd frontend && NODE_ENV=development npm run dev',
      'tsc --watch',
      'vitest --watch',
      'vite build --watch',
      'node --watch server.mjs',
      'tail -f /var/log/app.log',
      'tail -n 50 -F server.log',
      'tail --follow app.log',
      'Get-Content app.log -Wait',
      'powershell -Command "Get-Content app.log -Tail 20 -Wait"',
    ]
    for (const command of serversAndWatchers) {
      expect(isLongLivedIdleServiceTask({ command }), command).toBe(true)
    }
  })

  it('never false-positives on bounded real background jobs', () => {
    const realTasks = [
      'ssh host "comando"',
      'vite build',
      'npx vite build',
      'vite optimize',
      'vite --version',
      'npm run build',
      'pnpm build',
      'pytest',
      'py -m pytest tests/unit/',
      'vitest',
      'npx vitest run',
      'ffmpeg -i input.mp4 output.mp4',
      'blender -b scene.blend -a',
      'py -c "import time; time.sleep(60)"',
      'py -c "print(\'--watch uvicorn\')"',
      'node script.mjs',
      'curl http://127.0.0.1:8000/health',
      'tail -n 100 app.log',
      'Get-Content app.log -Tail 20',
      'python manage.py migrate',
      'flask db upgrade',
      'php script.php',
      'next build',
      'storybook build',
    ]
    for (const command of realTasks) {
      expect(isLongLivedIdleServiceTask({ command }), command).toBe(false)
    }
  })

  it('counts only active non-service tasks across both status and state fields', () => {
    expect(
      countActiveBackgroundWorkTasks([
        { status: 'running', command: 'ssh -N -L 6094:127.0.0.1:6094 host' },
        { state: 'running', kind: 'preview', command: 'vite', url: 'http://127.0.0.1:5173' },
        { status: 'running', command: 'py -c "import time; time.sleep(60)"' },
        { state: 'running', command: 'ssh host "build.sh"' },
        { status: 'exited', command: 'ffmpeg -i a.mp4 b.mp4' },
        { state: 'finished', command: 'pytest' },
      ]),
    ).toBe(2)
  })
})
