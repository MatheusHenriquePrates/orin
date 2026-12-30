import { useEffect, useState } from 'react'
import type { ApiClient } from '../../api/client'
import {
  getRunningSubagents,
  getSubagentHealth,
  subscribeRunningSubagents,
} from '../conversations/liveSubagentsStore'
import type { SessionStoreSnapshot } from './sessionStore'

export const ACTIVE_SESSION_STATES: ReadonlySet<string> = new Set([
  'queued',
  'starting',
  'running',
  'streaming',
  'cancelling',
])

export type ConversationBackgroundActivity = {
  runningSubagents: number
  stalledSubagents: number
  runningProcesses: number
  updatedAt: number
}

export type EffectiveSessionActivity = {
  state: string
  reason: string | null
  hasActivity: boolean
  hasBackgroundWork: boolean
  runningSubagents: number
  stalledSubagents: number
  runningProcesses: number
}

type SessionActivitySnapshot = Pick<SessionStoreSnapshot, 'states' | 'backgroundActivity'>

const MAX_WATCHED_CONVERSATIONS = 24
const MAX_TASKS_WATCHED_CONVERSATIONS = 8
const MAX_CONCURRENT_REQUESTS = 1
const SUBAGENT_POLL_INTERVAL_MS = 10_000
const SUBAGENT_INITIAL_STAGGER_MS = 150
const TASKS_POLL_IDLE_INTERVAL_MS = 60_000
const TASKS_POLL_ACTIVE_INTERVAL_MS = 25_000
const TASKS_INITIAL_DELAY_MS = 1_500
const TASKS_INITIAL_STAGGER_MS = 500
const FOCUS_REFRESH_THROTTLE_MS = 8_000
const FOCUS_SUBAGENT_STAGGER_MS = 250
const NOT_FOUND_BACKOFF_MS = 120_000
const PRIORITY_RESUME_DELAY_MS = 350
const TRANSIENT_FAILURE_RESET_THRESHOLD = 2

const ACTIVE_PROCESS_STATUSES: ReadonlySet<string> = new Set([
  'running',
  'starting',
  'queued',
])

function sanitizeCount(value: number | null | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return Math.floor(value)
}

function normalizeConversationIds(ids: readonly string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of ids) {
    if (typeof raw !== 'string') continue
    const id = raw.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

// ---------- Activity formatting & resolution ----------

function formatBackgroundPart(subCount: number, procCount: number): string | null {
  if (subCount > 0 && procCount > 0) {
    const subLabel = subCount === 1 ? '1 subagente' : `${subCount} subagentes`
    const procLabel =
      procCount === 1 ? '1 processo em segundo plano' : `${procCount} processos em segundo plano`
    return `${subLabel} e ${procLabel}`
  }
  if (subCount > 0) {
    return subCount === 1 ? '1 subagente trabalhando' : `${subCount} subagentes trabalhando`
  }
  if (procCount > 0) {
    return procCount === 1 ? '1 processo em segundo plano' : `${procCount} processos em segundo plano`
  }
  return null
}

/**
 * Formats a human-readable pt-BR description for the active session dot/tooltip.
 *
 * In Orin's backend (`background_watchdog.py` / `background_agents.py`),
 * `running_subagents` (running/queued healthy or slow) and `stalled_subagents`
 * are disjoint counts, so total active subagents is their sum without double-counting.
 */
export function formatSessionActivityReason(input: {
  mainActive: boolean
  waitingUser?: boolean
  runningSubagents: number
  stalledSubagents?: number
  runningProcesses: number
}): string | null {
  const mainActive = Boolean(input.mainActive)
  const waitingUser = Boolean(input.waitingUser)
  const subCount = sanitizeCount(input.runningSubagents) + sanitizeCount(input.stalledSubagents)
  const procCount = sanitizeCount(input.runningProcesses)

  if (waitingUser) {
    const bgPart = formatBackgroundPart(subCount, procCount)
    return bgPart ? `Aguardando sua resposta · ${bgPart}` : 'Aguardando sua resposta'
  }

  if (!mainActive && subCount === 0 && procCount === 0) {
    return null
  }

  if (mainActive) {
    if (subCount === 0 && procCount === 0) {
      return 'Agente principal trabalhando'
    }
    if (subCount > 0 && procCount === 0) {
      const subPart =
        subCount === 1 ? '1 subagente trabalhando' : `${subCount} subagentes trabalhando`
      return `Agente principal e ${subPart}`
    }
    if (subCount === 0 && procCount > 0) {
      const procPart =
        procCount === 1 ? '1 processo em segundo plano' : `${procCount} processos em segundo plano`
      return `Agente principal e ${procPart}`
    }
    const subLabel = subCount === 1 ? '1 subagente' : `${subCount} subagentes`
    const procLabel =
      procCount === 1 ? '1 processo em segundo plano' : `${procCount} processos em segundo plano`
    return `Agente principal, ${subLabel} e ${procLabel}`
  }

  return formatBackgroundPart(subCount, procCount)
}

// ---------- Store bridge (acyclic: sessionStore subscribes to this module) ----------

type BackgroundActivityListener = (
  next: Readonly<Record<string, ConversationBackgroundActivity>>,
) => void

let backgroundActivityMap: Readonly<Record<string, ConversationBackgroundActivity>> = {}
const backgroundActivityListeners = new Set<BackgroundActivityListener>()
let sessionSnapshotReader: (() => SessionActivitySnapshot) | null = null

export function getBackgroundActivityMap(): Readonly<Record<string, ConversationBackgroundActivity>> {
  return backgroundActivityMap
}

export function subscribeBackgroundActivity(listener: BackgroundActivityListener): () => void {
  backgroundActivityListeners.add(listener)
  return () => {
    backgroundActivityListeners.delete(listener)
  }
}

export function registerSessionSnapshotReader(reader: () => SessionActivitySnapshot): void {
  sessionSnapshotReader = reader
}

function emitBackgroundActivity(
  next: Readonly<Record<string, ConversationBackgroundActivity>>,
): void {
  backgroundActivityMap = next
  for (const listener of backgroundActivityListeners) {
    listener(backgroundActivityMap)
  }
}

function readDefaultSessionSnapshot(): SessionActivitySnapshot {
  if (sessionSnapshotReader) return sessionSnapshotReader()
  return { states: {}, backgroundActivity: backgroundActivityMap }
}

export function resolveSessionActivity(
  sessionId: string,
  rawState: string | undefined,
  snapshot?: SessionStoreSnapshot | SessionActivitySnapshot,
): EffectiveSessionActivity {
  const snap = snapshot ?? readDefaultSessionSnapshot()
  const normalizedRaw = typeof rawState === 'string' && rawState.length > 0 ? rawState : undefined
  const baseState = normalizedRaw ?? snap.states[sessionId] ?? 'idle'
  const bg = snap.backgroundActivity[sessionId]

  const runningSubagents = sanitizeCount(bg?.runningSubagents)
  const stalledSubagents = sanitizeCount(bg?.stalledSubagents)
  const runningProcesses = sanitizeCount(bg?.runningProcesses)
  const activeSubagents = runningSubagents + stalledSubagents

  const mainActive = ACTIVE_SESSION_STATES.has(baseState)
  const waitingUser = baseState === 'waiting_user'
  const hasBackgroundWork = activeSubagents > 0 || runningProcesses > 0
  const hasActivity = mainActive || hasBackgroundWork
  const state = waitingUser ? 'waiting_user' : hasActivity ? 'running' : baseState
  const reason = formatSessionActivityReason({
    mainActive,
    waitingUser,
    runningSubagents,
    stalledSubagents,
    runningProcesses,
  })

  return {
    state,
    reason,
    hasActivity,
    hasBackgroundWork,
    runningSubagents,
    stalledSubagents,
    runningProcesses,
  }
}

export function reportConversationBackgroundActivity(
  conversationId: string,
  partial: Partial<
    Pick<
      ConversationBackgroundActivity,
      'runningSubagents' | 'stalledSubagents' | 'runningProcesses'
    >
  >,
): void {
  const id = typeof conversationId === 'string' ? conversationId.trim() : ''
  if (!id) return

  const prev = backgroundActivityMap[id]
  const nextRunningSubagents =
    partial.runningSubagents !== undefined
      ? sanitizeCount(partial.runningSubagents)
      : (prev?.runningSubagents ?? 0)
  const nextStalledSubagents =
    partial.stalledSubagents !== undefined
      ? sanitizeCount(partial.stalledSubagents)
      : (prev?.stalledSubagents ?? 0)
  const nextRunningProcesses =
    partial.runningProcesses !== undefined
      ? sanitizeCount(partial.runningProcesses)
      : (prev?.runningProcesses ?? 0)

  if (
    prev &&
    prev.runningSubagents === nextRunningSubagents &&
    prev.stalledSubagents === nextStalledSubagents &&
    prev.runningProcesses === nextRunningProcesses
  ) {
    return
  }

  if (
    !prev &&
    nextRunningSubagents === 0 &&
    nextStalledSubagents === 0 &&
    nextRunningProcesses === 0
  ) {
    return
  }

  emitBackgroundActivity({
    ...backgroundActivityMap,
    [id]: {
      runningSubagents: nextRunningSubagents,
      stalledSubagents: nextStalledSubagents,
      runningProcesses: nextRunningProcesses,
      updatedAt: Date.now(),
    },
  })

  if (nextRunningProcesses > 0) {
    const entry = pollEntries.get(id)
    if (entry && !entry.tasksInFlight && !Number.isFinite(entry.tasksNextAt)) {
      entry.tasksNextAt = Date.now() + TASKS_POLL_ACTIVE_INTERVAL_MS
      scheduleNextTick()
    }
  }
}

function removeConversationBackgroundActivity(conversationId: string): void {
  if (!(conversationId in backgroundActivityMap)) return
  const next = { ...backgroundActivityMap }
  delete next[conversationId]
  emitBackgroundActivity(next)
}

export function clearConversationBackgroundActivity(conversationId?: string): void {
  if (conversationId !== undefined) {
    const id = conversationId.trim()
    if (!id) return
    const entry = pollEntries.get(id)
    if (entry) {
      entry.subagentsFailures = 0
      entry.tasksFailures = 0
      entry.subagentsBackoffUntil = 0
      entry.tasksBackoffUntil = 0
      entry.tasksAbortedForPriority = false
    }
    removeConversationBackgroundActivity(id)
    return
  }

  for (const entry of pollEntries.values()) {
    entry.subagentsFailures = 0
    entry.tasksFailures = 0
    entry.subagentsBackoffUntil = 0
    entry.tasksBackoffUntil = 0
    entry.tasksAbortedForPriority = false
  }
  conversationLoadPriorityCount = 0
  clearPriorityResumeTimer()
  lastResumeRefreshAt = Number.NEGATIVE_INFINITY
  if (Object.keys(backgroundActivityMap).length > 0) {
    emitBackgroundActivity({})
  }
}

// ---------- Long-lived idle service detection ----------

export type BackgroundTaskLike = {
  kind?: string | null
  command?: string | null
  description?: string | null
  label?: string | null
  url?: string | null
  detected_url?: string | null
  status?: string | null
  state?: string | null
}

const MAX_COMMAND_UNWRAP_DEPTH = 3

const SSH_OPTIONS_WITH_ARG: ReadonlySet<string> = new Set([
  'B',
  'b',
  'c',
  'D',
  'E',
  'e',
  'F',
  'I',
  'i',
  'J',
  'L',
  'l',
  'm',
  'O',
  'o',
  'P',
  'p',
  'Q',
  'R',
  'S',
  'W',
  'w',
])

const SSH_TUNNEL_FLAGS: ReadonlySet<string> = new Set(['N', 'L', 'R', 'D'])

const DIRECT_LONG_LIVED_EXECUTABLES: ReadonlySet<string> = new Set([
  'websockify',
  'novnc',
  'novnc_proxy',
  'novnc_server',
  'x11vnc',
  'vncserver',
  'tigervnc',
  'tigervncserver',
  'xtigervnc',
  'xvfb',
  'sshuttle',
  'ngrok',
  'localtunnel',
  'chisel',
  'frpc',
  'uvicorn',
  'gunicorn',
  'nodemon',
  'live-server',
  'start-storybook',
])

const PACKAGE_MANAGER_EXECUTABLES: ReadonlySet<string> = new Set(['npm', 'pnpm', 'yarn', 'bun'])

const PACKAGE_SERVICE_SCRIPTS: ReadonlySet<string> = new Set(['dev', 'start', 'serve', 'preview'])

const PYTHON_SERVICE_MODULES: ReadonlySet<string> = new Set([
  'http.server',
  'uvicorn',
  'gunicorn',
  'websockify',
])

const VITE_NON_SERVICE_SUBCOMMANDS: ReadonlySet<string> = new Set(['build', 'optimize', 'help'])

const VITE_FLAGS_WITH_ARG: ReadonlySet<string> = new Set([
  '-c',
  '--config',
  '--base',
  '-l',
  '--logLevel',
  '--loglevel',
  '-m',
  '--mode',
  '--port',
  '--host',
  '--outDir',
  '--outdir',
  '--assetsDir',
  '--assetsdir',
])

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/
const REDIR_OPERATOR_ONLY_RE = /^(?:\d+)?(?:>>?|<<?|<&|>&|&>>?)$/
const REDIR_WITH_TARGET_RE = /^(?:\d+)?(?:>>?|<<?|<&|>&|&>>?).+$/
const PYTHON_EXECUTABLE_RE = /^(?:py|python|pythonw|python3(?:\.\d+)*|python2(?:\.\d+)*)$/

function normalizeExecutableName(rawToken: string): string {
  const parts = rawToken.split(/[\\/]/).filter(Boolean)
  const base = (parts[parts.length - 1] ?? rawToken).toLowerCase()
  if (base === 'manage.py') return base
  return base.replace(/\.(?:exe|cmd|bat|ps1|sh)$/i, '')
}

function hasPathSegment(rawToken: string, segmentLower: string): boolean {
  return rawToken
    .toLowerCase()
    .split(/[\\/]/)
    .some((part) => part === segmentLower)
}

function splitCommandSegments(command: string): string[][] {
  const segments: string[][] = []
  let currentSegment: string[] = []
  let currentToken = ''
  let hasToken = false
  let quote: "'" | '"' | null = null

  const pushToken = () => {
    if (!hasToken) return
    currentSegment.push(currentToken)
    currentToken = ''
    hasToken = false
  }

  const pushSegment = () => {
    pushToken()
    if (currentSegment.length > 0) {
      segments.push(currentSegment)
      currentSegment = []
    }
  }

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (quote === "'") {
      if (ch === "'") {
        quote = null
      } else {
        currentToken += ch
      }
      continue
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null
      } else if (ch === '\\' && i + 1 < command.length && (command[i + 1] === '"' || command[i + 1] === '\\')) {
        currentToken += command[i + 1]
        i += 1
      } else {
        currentToken += ch
      }
      continue
    }

    if (ch === "'" || ch === '"') {
      quote = ch
      hasToken = true
      continue
    }

    if (ch === ' ' || ch === '\t') {
      pushToken()
      continue
    }

    if (ch === ';' || ch === '\n' || ch === '\r') {
      pushSegment()
      continue
    }

    if (ch === '|') {
      pushSegment()
      if (command[i + 1] === '|') i += 1
      continue
    }

    if (ch === '&') {
      const prevChar = currentToken.length > 0 ? currentToken[currentToken.length - 1] : ''
      const nextChar = command[i + 1] ?? ''
      if (prevChar === '>' || nextChar === '>') {
        currentToken += ch
        hasToken = true
        continue
      }
      pushSegment()
      if (nextChar === '&') i += 1
      continue
    }

    currentToken += ch
    hasToken = true
  }

  pushSegment()
  return segments
}

function stripRedirections(tokens: readonly string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (REDIR_OPERATOR_ONLY_RE.test(token)) {
      i += 1
      continue
    }
    if (REDIR_WITH_TARGET_RE.test(token)) {
      continue
    }
    out.push(token)
  }
  return out
}

function unwrapCommandTokens(rawTokens: readonly string[]): string[] {
  const tokens = stripRedirections(rawTokens)
  let idx = 0

  for (let guard = 0; guard < 16 && idx < tokens.length; guard += 1) {
    const current = tokens[idx]
    if (ENV_ASSIGNMENT_RE.test(current)) {
      idx += 1
      continue
    }

    const exe = normalizeExecutableName(current)
    if (exe === 'nohup' || exe === 'exec' || exe === 'setsid' || exe === 'cross-env') {
      idx += 1
      continue
    }

    if (exe === 'env') {
      idx += 1
      while (idx < tokens.length) {
        const arg = tokens[idx]
        if (arg === '--') {
          idx += 1
          break
        }
        if (arg === '-u' || arg === '-C' || arg === '--unset' || arg === '--chdir') {
          idx += 2
          continue
        }
        if (arg.startsWith('-') && arg.length > 1) {
          idx += 1
          continue
        }
        if (ENV_ASSIGNMENT_RE.test(arg)) {
          idx += 1
          continue
        }
        break
      }
      continue
    }

    if (exe === 'sudo') {
      idx += 1
      while (idx < tokens.length) {
        const arg = tokens[idx]
        if (arg === '--') {
          idx += 1
          break
        }
        if (arg === '-u' || arg === '-g' || arg === '-C' || arg === '-h' || arg === '-p' || arg === '-r' || arg === '-t') {
          idx += 2
          continue
        }
        if (arg.startsWith('-') && arg.length > 1) {
          idx += 1
          continue
        }
        break
      }
      continue
    }

    if (exe === 'stdbuf') {
      idx += 1
      while (idx < tokens.length) {
        const arg = tokens[idx]
        if (arg === '-i' || arg === '-o' || arg === '-e') {
          idx += 2
          continue
        }
        if (arg.startsWith('-') && arg.length > 1) {
          idx += 1
          continue
        }
        break
      }
      continue
    }

    if (exe === 'nice') {
      idx += 1
      if (idx < tokens.length && (tokens[idx] === '-n' || tokens[idx] === '--adjustment')) {
        idx += 2
      } else if (idx < tokens.length && (tokens[idx].startsWith('-n') || tokens[idx].startsWith('--adjustment='))) {
        idx += 1
      }
      continue
    }

    if (exe === 'npx' || exe === 'pnpx' || exe === 'bunx') {
      idx += 1
      while (idx < tokens.length) {
        const arg = tokens[idx]
        if (arg === '--') {
          idx += 1
          break
        }
        if (arg === '-p' || arg === '--package') {
          idx += 2
          continue
        }
        if (arg.startsWith('-') && arg.length > 1) {
          idx += 1
          continue
        }
        break
      }
      continue
    }

    if (exe === 'uv' || exe === 'poetry' || exe === 'pipenv' || exe === 'conda') {
      let scan = idx + 1
      while (scan < tokens.length && tokens[scan].startsWith('-')) {
        const flag = tokens[scan]
        if (
          flag === '--project' ||
          flag === '--directory' ||
          flag === '-C' ||
          flag === '--with' ||
          flag === '-n' ||
          flag === '--name' ||
          flag === '-p' ||
          flag === '--prefix'
        ) {
          scan += 2
        } else {
          scan += 1
        }
      }
      if (scan < tokens.length && tokens[scan].toLowerCase() === 'run') {
        scan += 1
        while (scan < tokens.length && tokens[scan].startsWith('-')) {
          const flag = tokens[scan]
          if (flag === '--') {
            scan += 1
            break
          }
          if (
            flag === '--with' ||
            flag === '--python' ||
            flag === '-p' ||
            flag === '-n' ||
            flag === '--name' ||
            flag === '--cwd'
          ) {
            scan += 2
          } else {
            scan += 1
          }
        }
        idx = scan
        continue
      }
    }

    break
  }

  return tokens.slice(idx)
}

function hasWatchFlag(args: readonly string[]): boolean {
  for (const arg of args) {
    const lower = arg.toLowerCase()
    if (lower === '--watch') return true
    if (lower.startsWith('--watch=') && lower !== '--watch=false' && lower !== '--watch=0') {
      return true
    }
  }
  return false
}

function isInfoOnlyInvocation(args: readonly string[]): boolean {
  if (args.length === 0) return false
  const first = args[0].toLowerCase()
  if (args.length === 1 && (first === 'version' || first === 'help')) return true
  return args.every((arg) => {
    const lower = arg.toLowerCase()
    return lower === '--version' || lower === '-v' || lower === '--help' || lower === '-h'
  })
}

function hasSshTunnelFlag(args: readonly string[], isAutossh: boolean): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]
    if (token === '--') return false
    if (!token.startsWith('-') || token.length < 2) {
      // First positional argument is the destination host; anything after it belongs to the remote command.
      return false
    }
    if (token.startsWith('--')) continue

    const flags = token.slice(1)
    for (let j = 0; j < flags.length; j += 1) {
      const ch = flags[j]
      if (SSH_TUNNEL_FLAGS.has(ch)) {
        return true
      }
      if (SSH_OPTIONS_WITH_ARG.has(ch) || (isAutossh && ch === 'M')) {
        if (j === flags.length - 1) {
          i += 1
        }
        break
      }
    }
  }
  return false
}

function hasCloudflaredTunnelArg(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg.toLowerCase() === 'tunnel') return true
  }
  return false
}

function hasLtPortArg(args: readonly string[]): boolean {
  for (const arg of args) {
    const lower = arg.toLowerCase()
    if (lower === '--port' || lower === '-p' || lower.startsWith('--port=') || /^-p\d+$/.test(lower)) {
      return true
    }
  }
  return false
}

function isFlaskRunArgs(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    const lower = arg.toLowerCase()
    if (lower === '-a' || lower === '--app' || lower === '-e' || lower === '--env-file') {
      i += 1
      continue
    }
    if (arg.startsWith('-')) continue
    return lower === 'run'
  }
  return false
}

function isManagePyRunserverArgs(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg.startsWith('-')) continue
    const lower = arg.toLowerCase()
    return lower === 'runserver' || lower === 'runserver_plus'
  }
  return false
}

function isPhpBuiltInServerArgs(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '--') return false
    if (arg === '-S' || arg.startsWith('-S')) return true
    if (arg === '-r' || arg === '-R' || arg === '-B' || arg === '-E' || arg === '-F') {
      return false
    }
    if (arg === '-c' || arg === '-d' || arg === '-f' || arg === '-t' || arg === '-z') {
      i += 1
      continue
    }
    if (!arg.startsWith('-')) {
      return false
    }
  }
  return false
}

function isNextServerArgs(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg.startsWith('-')) continue
    const lower = arg.toLowerCase()
    if (lower === 'dev' || lower === 'start') return true
    return hasWatchFlag(args)
  }
  return false
}

function isStorybookServiceArgs(args: readonly string[]): boolean {
  if (isInfoOnlyInvocation(args)) return false
  for (const arg of args) {
    if (arg.startsWith('-')) continue
    const lower = arg.toLowerCase()
    if (lower === 'build') return hasWatchFlag(args)
    return true
  }
  return true
}

function isViteServiceArgs(args: readonly string[]): boolean {
  for (const arg of args) {
    const lower = arg.toLowerCase()
    if (lower === '--version' || lower === '-v' || lower === '--help' || lower === '-h') {
      return false
    }
  }
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (VITE_FLAGS_WITH_ARG.has(arg)) {
      i += 1
      continue
    }
    if (arg.startsWith('-')) continue
    const lower = arg.toLowerCase()
    if (VITE_NON_SERVICE_SUBCOMMANDS.has(lower)) {
      return hasWatchFlag(args)
    }
    return true
  }
  return true
}

function isTailFollowArgs(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '--') return false
    const lower = arg.toLowerCase()
    if (lower === '--follow' || lower.startsWith('--follow=')) return true
    if (
      arg === '-n' ||
      arg === '-c' ||
      arg === '-s' ||
      lower === '--lines' ||
      lower === '--bytes' ||
      lower === '--sleep-interval' ||
      lower === '--pid'
    ) {
      i += 1
      continue
    }
    if (arg.startsWith('-') && !arg.startsWith('--')) {
      const flags = arg.slice(1)
      for (let j = 0; j < flags.length; j += 1) {
        const ch = flags[j]
        if (ch === 'f' || ch === 'F') return true
        if (ch === 'n' || ch === 'c' || ch === 's') break
      }
    }
  }
  return false
}

function isGetContentWaitArgs(args: readonly string[]): boolean {
  return args.some((arg) => {
    const lower = arg.toLowerCase()
    return lower === '-wait' || lower === '-wait:true' || lower === '-wait:$true'
  })
}

function isPythonLongLivedService(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '-c') {
      // Inline script (e.g. `py -c "import time; time.sleep(60)"`) is a real bounded task.
      return false
    }
    if (arg === '-m') {
      const mod = (args[i + 1] ?? '').toLowerCase()
      const rest = args.slice(i + 2)
      if (PYTHON_SERVICE_MODULES.has(mod)) {
        return !isInfoOnlyInvocation(rest)
      }
      if (mod === 'flask') {
        return isFlaskRunArgs(rest)
      }
      return hasWatchFlag(rest)
    }
    if (arg === '-W' || arg === '-X') {
      i += 1
      continue
    }
    if (arg.startsWith('-')) continue

    const scriptBase = normalizeExecutableName(arg)
    const rest = args.slice(i + 1)
    if (scriptBase === 'manage.py') {
      return isManagePyRunserverArgs(rest)
    }
    return hasWatchFlag(rest)
  }
  return false
}

function isNodeLongLivedService(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    const lower = arg.toLowerCase()
    if (lower === '--watch' || lower === '--watch-path' || lower.startsWith('--watch-path=') || lower.startsWith('--watch=')) {
      if (lower !== '--watch=false' && lower !== '--watch=0') return true
    }
    if (lower === '-e' || lower === '--eval' || lower === '-p' || lower === '--print') {
      return false
    }
    if (
      lower === '-r' ||
      lower === '--require' ||
      lower === '--import' ||
      lower === '--loader' ||
      lower === '--experimental-loader' ||
      lower === '--env-file' ||
      lower === '-c' ||
      lower === '--conditions'
    ) {
      i += 1
      continue
    }
    if (arg.startsWith('-')) continue

    const scriptName = normalizeExecutableName(arg).replace(/\.(?:m?js|cjs|ts)$/i, '')
    const rest = args.slice(i + 1)
    if (scriptName === 'vite') return isViteServiceArgs(rest)
    if (scriptName === 'next') return isNextServerArgs(rest)
    if (scriptName === 'nodemon' || scriptName === 'live-server') return !isInfoOnlyInvocation(rest)
    if (scriptName === 'storybook') return isStorybookServiceArgs(rest)
    return hasWatchFlag(rest)
  }
  return false
}

function isPackageManagerServiceArgs(
  exe: string,
  args: readonly string[],
  depth: number,
): boolean {
  let idx = 0
  while (idx < args.length && args[idx].startsWith('-')) {
    const flag = args[idx]
    if (
      flag === '--prefix' ||
      flag === '-C' ||
      flag === '--cwd' ||
      flag === '--dir' ||
      flag === '--filter' ||
      flag === '-F' ||
      flag === '-w' ||
      flag === '--workspace' ||
      flag === '--userconfig' ||
      flag === '--cache' ||
      flag === '--registry' ||
      flag === '--loglevel' ||
      flag === '--config' ||
      flag === '-c' ||
      flag === '--env-file'
    ) {
      idx += 2
    } else {
      idx += 1
    }
  }
  if (idx >= args.length) return hasWatchFlag(args)

  const sub = args[idx].toLowerCase()
  const rest = args.slice(idx + 1)

  if (sub === 'exec' || sub === 'dlx' || (exe === 'bun' && sub === 'x')) {
    let innerIdx = 0
    while (innerIdx < rest.length && rest[innerIdx].startsWith('-')) {
      const flag = rest[innerIdx]
      if (flag === '--') {
        innerIdx += 1
        break
      }
      if (flag === '-p' || flag === '--package') {
        innerIdx += 2
      } else {
        innerIdx += 1
      }
    }
    return isLongLivedSegment(rest.slice(innerIdx), depth + 1)
  }

  if (sub === 'run' || sub === 'run-script') {
    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i]
      if (token === '--') break
      if (token.startsWith('-')) continue
      if (PACKAGE_SERVICE_SCRIPTS.has(token.toLowerCase())) {
        return true
      }
      return hasWatchFlag(rest.slice(i + 1))
    }
    return false
  }

  if (PACKAGE_SERVICE_SCRIPTS.has(sub)) {
    return true
  }

  return hasWatchFlag(rest)
}

function unwrapShellPayload(
  exe: string,
  args: readonly string[],
): { commandText?: string; inlineTokens?: string[] } | null {
  if (exe === 'bash' || exe === 'sh' || exe === 'zsh' || exe === 'dash' || exe === 'fish') {
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]
      if (arg === '--') return null
      if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg) && i + 1 < args.length) {
        return { commandText: args[i + 1] }
      }
    }
    return null
  }

  if (exe === 'cmd') {
    for (let i = 0; i < args.length; i += 1) {
      const lower = args[i].toLowerCase()
      if ((lower === '/c' || lower === '/k') && i + 1 < args.length) {
        const rest = args.slice(i + 1)
        return rest.length === 1 ? { commandText: rest[0] } : { inlineTokens: rest }
      }
    }
    return null
  }

  if (exe === 'powershell' || exe === 'pwsh') {
    for (let i = 0; i < args.length; i += 1) {
      const lower = args[i].toLowerCase()
      if ((lower === '-c' || lower === '-command') && i + 1 < args.length) {
        const rest = args.slice(i + 1)
        return rest.length === 1 ? { commandText: rest[0] } : { inlineTokens: rest }
      }
    }
    return null
  }

  return null
}

function isLongLivedSegment(rawTokens: readonly string[], depth: number): boolean {
  if (depth > MAX_COMMAND_UNWRAP_DEPTH) return false
  const tokens = unwrapCommandTokens(rawTokens)
  if (tokens.length === 0) return false

  const rawExe = tokens[0]
  const exe = normalizeExecutableName(rawExe)
  const args = tokens.slice(1)

  const shellPayload = unwrapShellPayload(exe, args)
  if (shellPayload) {
    if (shellPayload.commandText) {
      return isLongLivedCommand(shellPayload.commandText, depth + 1)
    }
    if (shellPayload.inlineTokens) {
      return isLongLivedSegment(shellPayload.inlineTokens, depth + 1)
    }
  }

  if (exe === 'ssh' || exe === 'autossh') {
    return hasSshTunnelFlag(args, exe === 'autossh')
  }

  if (PYTHON_EXECUTABLE_RE.test(exe)) {
    return isPythonLongLivedService(args)
  }

  if (exe === 'node' || exe === 'deno' || exe === 'tsx' || exe === 'ts-node') {
    return isNodeLongLivedService(args)
  }

  if (DIRECT_LONG_LIVED_EXECUTABLES.has(exe)) {
    return !isInfoOnlyInvocation(args)
  }

  if (hasPathSegment(rawExe, 'novnc')) {
    return true
  }

  if (exe === 'cloudflared') {
    return hasCloudflaredTunnelArg(args)
  }

  if (exe === 'lt') {
    return hasLtPortArg(args)
  }

  if (exe === 'storybook') {
    return isStorybookServiceArgs(args)
  }

  if (exe === 'flask') {
    return isFlaskRunArgs(args)
  }

  if (exe === 'manage.py') {
    return isManagePyRunserverArgs(args)
  }

  if (exe === 'php') {
    return isPhpBuiltInServerArgs(args)
  }

  if (exe === 'next') {
    return isNextServerArgs(args)
  }

  if (exe === 'vite') {
    return isViteServiceArgs(args)
  }

  if (PACKAGE_MANAGER_EXECUTABLES.has(exe)) {
    return isPackageManagerServiceArgs(exe, args, depth)
  }

  if (exe === 'tail') {
    return isTailFollowArgs(args)
  }

  if (exe === 'get-content') {
    return isGetContentWaitArgs(args)
  }

  return hasWatchFlag(args)
}

function isLongLivedCommand(command: string, depth: number): boolean {
  if (depth > MAX_COMMAND_UNWRAP_DEPTH) return false
  const trimmed = command.trim()
  if (!trimmed) return false
  const segments = splitCommandSegments(trimmed)
  for (const segment of segments) {
    if (isLongLivedSegment(segment, depth)) {
      return true
    }
  }
  return false
}

/**
 * Returns true when an active background task represents a long-lived idle
 * service (SSH/port-forward tunnels, remote desktop/VNC/noVNC/external tunnels,
 * local dev servers, preview servers, or continuous file/build watchers) that
 * should not keep the session activity indicator lit on its own.
 */
export function isLongLivedIdleServiceTask(
  task: BackgroundTaskLike | null | undefined,
): boolean {
  if (!task || typeof task !== 'object') return false

  if (typeof task.kind === 'string' && task.kind.trim().toLowerCase() === 'preview') {
    return true
  }

  if (typeof task.url === 'string' && task.url.trim().length > 0) {
    return true
  }

  if (typeof task.detected_url === 'string' && task.detected_url.trim().length > 0) {
    return true
  }

  if (typeof task.command === 'string' && task.command.trim().length > 0) {
    return isLongLivedCommand(task.command, 0)
  }

  return false
}

function isTaskStatusActive(task: BackgroundTaskLike): boolean {
  const rawStatus =
    typeof task.status === 'string' && task.status.trim().length > 0
      ? task.status
      : typeof task.state === 'string'
        ? task.state
        : ''
  return ACTIVE_PROCESS_STATUSES.has(rawStatus.trim().toLowerCase())
}

export function countActiveBackgroundWorkTasks(
  tasks: readonly (BackgroundTaskLike | null | undefined)[],
): number {
  let count = 0
  for (const item of tasks) {
    if (!item || typeof item !== 'object') continue
    if (!isTaskStatusActive(item)) continue
    if (isLongLivedIdleServiceTask(item)) continue
    count += 1
  }
  return count
}

// ---------- Endpoint parsers ----------

function parseSubagentModeCounts(value: unknown): {
  runningSubagents: number
  stalledSubagents: number
} {
  if (!value || typeof value !== 'object') {
    return { runningSubagents: 0, stalledSubagents: 0 }
  }
  const data = value as Record<string, unknown>
  const rawRunning =
    typeof data.running_subagents === 'number'
      ? data.running_subagents
      : typeof data.runningSubagents === 'number'
        ? data.runningSubagents
        : 0
  const rawStalled =
    typeof data.stalled_subagents === 'number'
      ? data.stalled_subagents
      : typeof data.stalledSubagents === 'number'
        ? data.stalledSubagents
        : 0
  return {
    runningSubagents: sanitizeCount(rawRunning),
    stalledSubagents: sanitizeCount(rawStalled),
  }
}

function parseRunningProcessCount(value: unknown): number {
  if (!value || typeof value !== 'object') return 0
  const data = value as Record<string, unknown>
  const items = Array.isArray(data.processes)
    ? data.processes
    : Array.isArray(data.tasks)
      ? data.tasks
      : null
  if (!items) return 0
  return countActiveBackgroundWorkTasks(items as BackgroundTaskLike[])
}

function extractErrorStatus(error: unknown): number | null {
  if (!error || typeof error !== 'object') return null
  const raw = (error as { status?: unknown }).status
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  return (error as { name?: unknown }).name === 'AbortError'
}

// ---------- Global ref-counted polling coordinator ----------

type PollKind = 'subagents' | 'tasks'

type WatcherRegistration = {
  client: ApiClient
  ids: readonly string[]
  activeConversationId: string | null
}

type PollEntry = {
  conversationId: string
  client: ApiClient
  subagentsNextAt: number
  tasksNextAt: number
  subagentsBackoffUntil: number
  tasksBackoffUntil: number
  subagentsInFlight: boolean
  tasksInFlight: boolean
  tasksAbortedForPriority: boolean
  subagentsFailures: number
  tasksFailures: number
  subagentsController: AbortController | null
  tasksController: AbortController | null
  unsubscribeLiveSubagents: (() => void) | null
}

const watchers = new Map<symbol, WatcherRegistration>()
const pollEntries = new Map<string, PollEntry>()
let watchedOrder: string[] = []
let inFlightCount = 0
let scheduleTimer: ReturnType<typeof setTimeout> | null = null
let priorityResumeTimer: ReturnType<typeof setTimeout> | null = null
let conversationLoadPriorityCount = 0
let listenersAttached = false
let lastResumeRefreshAt = Number.NEGATIVE_INFINITY

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden === true
}

function clearScheduleTimer(): void {
  if (scheduleTimer !== null) {
    clearTimeout(scheduleTimer)
    scheduleTimer = null
  }
}

function clearPriorityResumeTimer(): void {
  if (priorityResumeTimer !== null) {
    clearTimeout(priorityResumeTimer)
    priorityResumeTimer = null
  }
}

function isTasksPollingEligible(conversationId: string, orderIndex: number): boolean {
  if (orderIndex < MAX_TASKS_WATCHED_CONVERSATIONS) return true
  return (backgroundActivityMap[conversationId]?.runningProcesses ?? 0) > 0
}

function abortInFlightTasksForPriority(): void {
  for (const entry of pollEntries.values()) {
    if (entry.tasksInFlight && entry.tasksController) {
      entry.tasksAbortedForPriority = true
      entry.tasksController.abort()
    }
  }
}

/**
 * Temporarily yields the HTTP/1.1 connection pool to an interactive conversation
 * snapshot load: pauses the background polling queue and aborts any in-flight
 * `/background-tasks` poll (without counting a failure or clearing activity),
 * resuming after a short breathing window once all active loads finish.
 */
export function beginConversationLoadPriority(): () => void {
  let released = false
  conversationLoadPriorityCount += 1
  clearPriorityResumeTimer()
  if (conversationLoadPriorityCount === 1) {
    clearScheduleTimer()
    abortInFlightTasksForPriority()
  }

  return () => {
    if (released) return
    released = true
    conversationLoadPriorityCount = Math.max(0, conversationLoadPriorityCount - 1)
    if (conversationLoadPriorityCount === 0 && pollEntries.size > 0 && !isDocumentHidden()) {
      clearPriorityResumeTimer()
      priorityResumeTimer = setTimeout(() => {
        priorityResumeTimer = null
        if (conversationLoadPriorityCount === 0 && pollEntries.size > 0 && !isDocumentHidden()) {
          pumpQueue()
        }
      }, PRIORITY_RESUME_DELAY_MS)
    }
  }
}

function syncFromLiveSubagentsStore(conversationId: string): void {
  const runningSet = getRunningSubagents(conversationId)
  const health = getSubagentHealth(conversationId)
  const stalledCount = health.stalledIds.size
  let runningOnlyCount = 0
  for (const agentId of runningSet) {
    if (!health.stalledIds.has(agentId)) {
      runningOnlyCount += 1
    }
  }
  reportConversationBackgroundActivity(conversationId, {
    runningSubagents: runningOnlyCount,
    stalledSubagents: stalledCount,
  })
}

function disposePollEntry(entry: PollEntry): void {
  entry.subagentsController?.abort()
  entry.tasksController?.abort()
  entry.subagentsController = null
  entry.tasksController = null
  entry.unsubscribeLiveSubagents?.()
  entry.unsubscribeLiveSubagents = null
}

function handleVisibilityChange(): void {
  if (isDocumentHidden()) {
    clearScheduleTimer()
    return
  }
  triggerResumeRefresh()
}

function handleWindowFocus(): void {
  if (isDocumentHidden()) return
  triggerResumeRefresh()
}

function attachGlobalListeners(): void {
  if (listenersAttached) return
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibilityChange)
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('focus', handleWindowFocus)
  }
  listenersAttached = true
}

function detachGlobalListeners(): void {
  if (!listenersAttached) return
  if (typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', handleVisibilityChange)
  }
  if (typeof window !== 'undefined') {
    window.removeEventListener('focus', handleWindowFocus)
  }
  listenersAttached = false
}

function triggerResumeRefresh(): void {
  if (pollEntries.size === 0 || isDocumentHidden() || conversationLoadPriorityCount > 0) return
  const now = Date.now()
  if (now - lastResumeRefreshAt < FOCUS_REFRESH_THROTTLE_MS) {
    scheduleNextTick()
    return
  }
  lastResumeRefreshAt = now
  let slot = 0
  for (const id of watchedOrder) {
    const entry = pollEntries.get(id)
    if (!entry || entry.subagentsInFlight) continue
    if (entry.subagentsBackoffUntil > now) continue
    entry.subagentsNextAt = now + slot * FOCUS_SUBAGENT_STAGGER_MS
    slot += 1
  }
  pumpQueue()
}

function scheduleNextTick(): void {
  clearScheduleTimer()
  if (pollEntries.size === 0 || isDocumentHidden() || conversationLoadPriorityCount > 0) return

  let earliest = Number.POSITIVE_INFINITY
  for (let idx = 0; idx < watchedOrder.length; idx += 1) {
    const id = watchedOrder[idx]
    const entry = pollEntries.get(id)
    if (!entry) continue
    if (!entry.subagentsInFlight && entry.subagentsNextAt < earliest) {
      earliest = entry.subagentsNextAt
    }
    if (
      isTasksPollingEligible(id, idx) &&
      !entry.tasksInFlight &&
      entry.tasksNextAt < earliest
    ) {
      earliest = entry.tasksNextAt
    }
  }

  if (!Number.isFinite(earliest)) return
  const delayMs = Math.max(0, earliest - Date.now())
  scheduleTimer = setTimeout(() => {
    scheduleTimer = null
    pumpQueue()
  }, delayMs)
}

function findNextDueTask(now: number): { entry: PollEntry; kind: PollKind } | null {
  for (let idx = 0; idx < watchedOrder.length; idx += 1) {
    const id = watchedOrder[idx]
    const entry = pollEntries.get(id)
    if (!entry) continue
    if (!entry.subagentsInFlight && entry.subagentsNextAt <= now) {
      return { entry, kind: 'subagents' }
    }
  }
  for (let idx = 0; idx < watchedOrder.length; idx += 1) {
    const id = watchedOrder[idx]
    const entry = pollEntries.get(id)
    if (!entry) continue
    if (
      isTasksPollingEligible(id, idx) &&
      !entry.tasksInFlight &&
      entry.tasksNextAt <= now
    ) {
      return { entry, kind: 'tasks' }
    }
  }
  return null
}

function clearPartOrRemove(conversationId: string, kind: PollKind): void {
  const prev = backgroundActivityMap[conversationId]
  if (!prev) return
  const remainingRunningSub = kind === 'subagents' ? 0 : prev.runningSubagents
  const remainingStalledSub = kind === 'subagents' ? 0 : prev.stalledSubagents
  const remainingProcesses = kind === 'tasks' ? 0 : prev.runningProcesses
  if (remainingRunningSub === 0 && remainingStalledSub === 0 && remainingProcesses === 0) {
    removeConversationBackgroundActivity(conversationId)
    return
  }
  reportConversationBackgroundActivity(conversationId, {
    runningSubagents: remainingRunningSub,
    stalledSubagents: remainingStalledSub,
    runningProcesses: remainingProcesses,
  })
}

async function runPollTask(entry: PollEntry, kind: PollKind): Promise<void> {
  const { conversationId, client } = entry
  if (!client || typeof client.request !== 'function') return

  const controller = new AbortController()
  let hitNotFound = false
  if (kind === 'subagents') {
    entry.subagentsInFlight = true
    entry.subagentsController = controller
  } else {
    entry.tasksInFlight = true
    entry.tasksAbortedForPriority = false
    entry.tasksController = controller
  }
  inFlightCount += 1

  try {
    if (kind === 'subagents') {
      const counts = await client.request({
        path: `/v1/conversations/${encodeURIComponent(conversationId)}/subagents/mode`,
        method: 'GET',
        signal: controller.signal,
        parse: parseSubagentModeCounts,
      })
      if (controller.signal.aborted || pollEntries.get(conversationId) !== entry) return
      entry.subagentsFailures = 0
      reportConversationBackgroundActivity(conversationId, {
        runningSubagents: counts.runningSubagents,
        stalledSubagents: counts.stalledSubagents,
      })
    } else {
      const runningProcesses = await client.request({
        path: `/v1/conversations/${encodeURIComponent(conversationId)}/background-tasks`,
        method: 'GET',
        signal: controller.signal,
        parse: parseRunningProcessCount,
      })
      if (controller.signal.aborted || pollEntries.get(conversationId) !== entry) return
      entry.tasksFailures = 0
      reportConversationBackgroundActivity(conversationId, {
        runningProcesses,
      })
    }
  } catch (error) {
    if (controller.signal.aborted || isAbortError(error)) return
    if (pollEntries.get(conversationId) !== entry) return

    const status = extractErrorStatus(error)
    if (status === 404 || status === 410) {
      hitNotFound = true
      if (kind === 'subagents') entry.subagentsFailures = 0
      else entry.tasksFailures = 0
      clearPartOrRemove(conversationId, kind)
    } else if (kind === 'subagents') {
      entry.subagentsFailures += 1
      if (entry.subagentsFailures >= TRANSIENT_FAILURE_RESET_THRESHOLD) {
        reportConversationBackgroundActivity(conversationId, {
          runningSubagents: 0,
          stalledSubagents: 0,
        })
      }
    } else {
      entry.tasksFailures += 1
      if (entry.tasksFailures >= TRANSIENT_FAILURE_RESET_THRESHOLD) {
        reportConversationBackgroundActivity(conversationId, {
          runningProcesses: 0,
        })
      }
    }
  } finally {
    inFlightCount = Math.max(0, inFlightCount - 1)
    const now = Date.now()
    if (kind === 'subagents') {
      if (entry.subagentsController === controller) entry.subagentsController = null
      entry.subagentsInFlight = false
      if (hitNotFound) {
        entry.subagentsNextAt = now + NOT_FOUND_BACKOFF_MS
        entry.subagentsBackoffUntil = entry.subagentsNextAt
      } else {
        entry.subagentsBackoffUntil = 0
        entry.subagentsNextAt = now + SUBAGENT_POLL_INTERVAL_MS
      }
    } else {
      if (entry.tasksController === controller) entry.tasksController = null
      entry.tasksInFlight = false
      if (entry.tasksAbortedForPriority) {
        entry.tasksAbortedForPriority = false
        entry.tasksNextAt = now
      } else if (hitNotFound) {
        entry.tasksNextAt = now + NOT_FOUND_BACKOFF_MS
        entry.tasksBackoffUntil = entry.tasksNextAt
      } else {
        entry.tasksBackoffUntil = 0
        const hasRunningProcesses = (backgroundActivityMap[conversationId]?.runningProcesses ?? 0) > 0
        const interval = hasRunningProcesses
          ? TASKS_POLL_ACTIVE_INTERVAL_MS
          : TASKS_POLL_IDLE_INTERVAL_MS
        entry.tasksNextAt = now + interval
      }
    }
    if (pollEntries.size > 0 && !isDocumentHidden() && conversationLoadPriorityCount === 0) {
      pumpQueue()
    } else {
      scheduleNextTick()
    }
  }
}

function pumpQueue(): void {
  if (pollEntries.size === 0 || isDocumentHidden() || conversationLoadPriorityCount > 0) {
    clearScheduleTimer()
    return
  }
  const now = Date.now()
  while (inFlightCount < MAX_CONCURRENT_REQUESTS) {
    const task = findNextDueTask(now)
    if (!task) break
    void runPollTask(task.entry, task.kind)
  }
  scheduleNextTick()
}

function reconcileWatchers(): void {
  if (watchers.size === 0) {
    clearScheduleTimer()
    clearPriorityResumeTimer()
    detachGlobalListeners()
    for (const entry of pollEntries.values()) {
      disposePollEntry(entry)
    }
    pollEntries.clear()
    watchedOrder = []
    lastResumeRefreshAt = Number.NEGATIVE_INFINITY
    return
  }

  const targetClients = new Map<string, ApiClient>()
  const nextOrder: string[] = []

  const pushTarget = (id: string | null, client: ApiClient) => {
    if (!id || targetClients.has(id) || nextOrder.length >= MAX_WATCHED_CONVERSATIONS) return
    targetClients.set(id, client)
    nextOrder.push(id)
  }

  for (const reg of watchers.values()) {
    pushTarget(reg.activeConversationId, reg.client)
  }
  for (const reg of watchers.values()) {
    for (const id of reg.ids) {
      pushTarget(id, reg.client)
      if (nextOrder.length >= MAX_WATCHED_CONVERSATIONS) break
    }
    if (nextOrder.length >= MAX_WATCHED_CONVERSATIONS) break
  }

  watchedOrder = nextOrder

  for (const [id, entry] of pollEntries.entries()) {
    if (!targetClients.has(id)) {
      disposePollEntry(entry)
      pollEntries.delete(id)
    }
  }

  const now = Date.now()
  for (let idx = 0; idx < nextOrder.length; idx += 1) {
    const id = nextOrder[idx]
    const client = targetClients.get(id)!
    const existing = pollEntries.get(id)
    if (existing) {
      existing.client = client
      if (
        isTasksPollingEligible(id, idx) &&
        !existing.tasksInFlight &&
        !Number.isFinite(existing.tasksNextAt)
      ) {
        existing.tasksNextAt = now + TASKS_INITIAL_DELAY_MS + idx * TASKS_INITIAL_STAGGER_MS
      }
      continue
    }
    const entry: PollEntry = {
      conversationId: id,
      client,
      subagentsNextAt: now + idx * SUBAGENT_INITIAL_STAGGER_MS,
      tasksNextAt: isTasksPollingEligible(id, idx)
        ? now + TASKS_INITIAL_DELAY_MS + idx * TASKS_INITIAL_STAGGER_MS
        : Number.POSITIVE_INFINITY,
      subagentsBackoffUntil: 0,
      tasksBackoffUntil: 0,
      subagentsInFlight: false,
      tasksInFlight: false,
      tasksAbortedForPriority: false,
      subagentsFailures: 0,
      tasksFailures: 0,
      subagentsController: null,
      tasksController: null,
      unsubscribeLiveSubagents: subscribeRunningSubagents(id, () => {
        syncFromLiveSubagentsStore(id)
      }),
    }
    pollEntries.set(id, entry)
  }

  if (pollEntries.size === 0) {
    clearScheduleTimer()
    clearPriorityResumeTimer()
    detachGlobalListeners()
    return
  }

  attachGlobalListeners()
  pumpQueue()
}

function upsertWatcher(
  token: symbol,
  client: ApiClient,
  ids: readonly string[],
  activeConversationId: string | null,
): void {
  watchers.set(token, { client, ids, activeConversationId })
  reconcileWatchers()
}

function unregisterWatcher(token: symbol): void {
  if (!watchers.delete(token)) return
  reconcileWatchers()
}

/**
 * Registers visible conversation IDs in the global ref-counted background
 * activity poller (subagents + background shell tasks). Multiple mounted
 * components watching the same conversations share a single polling schedule.
 */
export function useWatchSessionsBackgroundActivity(
  client: ApiClient | null | undefined,
  conversationIds: readonly string[],
  options?: { activeConversationId?: string | null; enabled?: boolean },
): void {
  const [watcherToken] = useState(() => Symbol('session-bg-watcher'))
  const idsKey = normalizeConversationIds(conversationIds).join('\n')
  const activeId =
    typeof options?.activeConversationId === 'string' && options.activeConversationId.trim()
      ? options.activeConversationId.trim()
      : null
  const enabled = options?.enabled !== false && Boolean(client)

  useEffect(() => {
    if (!enabled || !client || (!idsKey && !activeId)) {
      unregisterWatcher(watcherToken)
      return
    }
    const ids = idsKey ? idsKey.split('\n') : []
    upsertWatcher(watcherToken, client, ids, activeId)
  }, [watcherToken, client, idsKey, activeId, enabled])

  useEffect(() => {
    return () => {
      unregisterWatcher(watcherToken)
    }
  }, [watcherToken])
}
