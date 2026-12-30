import type { ApiClient } from '../../api/client'
import type { Conversation } from '../../api/conversations'
import type { CustomAgent } from '../../api/customAgents'
import type { PluginCommand } from '../../api/plugins'
import type { SkillSummary } from '../../api/skills'
import type { ConversationActivityEvent } from './activityTypes'

export const MAX_CACHED_CONVERSATIONS = 12
export const MAX_CACHED_EVENTS = 400
export const COMPOSER_METADATA_TTL_MS = 60_000

export type CachedConversationEntry = {
  conversation: Conversation
  events: ConversationActivityEvent[]
  cursor: string
  hasOlderActivities: boolean
  oldestActivityId: number | null
  hasOlderMessages: boolean
  oldestMessageSequence: number | null
  hasMoreTurns: boolean
  oldestTurnCursor: string | null
  cachedAt: number
}

export type CachedConversationInput = Omit<CachedConversationEntry, 'cachedAt'> & {
  cachedAt?: number
}

type TimedValue<T> = {
  value: T
  fetchedAt: number
}

type ComposerMetadataCacheBucket = {
  customAgents?: TimedValue<CustomAgent[]>
  pluginCommands?: TimedValue<PluginCommand[]>
  skills?: TimedValue<SkillSummary[]>
}

let snapshotCaches = new WeakMap<object, Map<string, CachedConversationEntry>>()
let composerMetadataCaches = new WeakMap<object, Map<string, ComposerMetadataCacheBucket>>()

function scopeOf(client: ApiClient): object {
  return typeof client.cacheScope === 'function' ? client.cacheScope() : client
}

function sessionBucketId(client: ApiClient): string {
  return typeof client.socketCsrfToken === 'function' ? (client.socketCsrfToken() ?? '') : ''
}

function scopedConversationKey(client: ApiClient, id: string): string {
  const sessionId = sessionBucketId(client)
  return sessionId ? `${sessionId}\0${id}` : id
}

function normalizeConversationId(conversationId: string): string {
  return typeof conversationId === 'string' ? conversationId.trim() : ''
}

function getOrCreateSnapshotMap(client: ApiClient): Map<string, CachedConversationEntry> {
  const scope = scopeOf(client)
  let map = snapshotCaches.get(scope)
  if (!map) {
    map = new Map<string, CachedConversationEntry>()
    snapshotCaches.set(scope, map)
  }
  return map
}

function trimEvents(events: ConversationActivityEvent[]): ConversationActivityEvent[] {
  if (events.length <= MAX_CACHED_EVENTS) {
    return events.slice()
  }
  return events.slice(events.length - MAX_CACHED_EVENTS)
}

/**
 * Retrieves a cached conversation snapshot for `(client, conversationId)` and
 * refreshes its LRU recency position.
 */
export function getCachedConversationSnapshot(
  client: ApiClient,
  conversationId: string,
): CachedConversationEntry | null {
  const id = normalizeConversationId(conversationId)
  if (!id) return null
  const map = snapshotCaches.get(scopeOf(client))
  if (!map) return null
  const key = scopedConversationKey(client, id)
  const entry = map.get(key)
  if (!entry) return null
  // Refresh LRU recency: move accessed key to the tail of the Map.
  map.delete(key)
  map.set(key, entry)
  return entry
}

/**
 * Stores a conversation snapshot in the per-client LRU cache, capping events to
 * `MAX_CACHED_EVENTS` and evicting the least-recently-used entry past
 * `MAX_CACHED_CONVERSATIONS`.
 */
export function setCachedConversationSnapshot(
  client: ApiClient,
  conversationId: string,
  entry: CachedConversationInput,
): void {
  const id = normalizeConversationId(conversationId)
  if (!id) return
  if (!entry.conversation || entry.conversation.conversation_id !== id) return

  const map = getOrCreateSnapshotMap(client)
  const key = scopedConversationKey(client, id)
  const normalized: CachedConversationEntry = {
    conversation: entry.conversation,
    events: trimEvents(entry.events),
    cursor: entry.cursor || '0',
    hasOlderActivities: Boolean(entry.hasOlderActivities),
    oldestActivityId: entry.oldestActivityId ?? null,
    hasOlderMessages: Boolean(entry.hasOlderMessages),
    oldestMessageSequence: entry.oldestMessageSequence ?? null,
    hasMoreTurns: Boolean(entry.hasMoreTurns),
    oldestTurnCursor: entry.oldestTurnCursor ?? null,
    cachedAt: typeof entry.cachedAt === 'number' && Number.isFinite(entry.cachedAt) ? entry.cachedAt : Date.now(),
  }

  if (map.has(key)) {
    map.delete(key)
  }
  map.set(key, normalized)

  while (map.size > MAX_CACHED_CONVERSATIONS) {
    const oldestKey = map.keys().next().value
    if (oldestKey === undefined) break
    map.delete(oldestKey)
  }
}

export function invalidateConversationSnapshot(
  client: ApiClient,
  conversationId: string,
): void {
  const id = normalizeConversationId(conversationId)
  if (!id) return
  const map = snapshotCaches.get(scopeOf(client))
  map?.delete(scopedConversationKey(client, id))
}

export function clearConversationSnapshotCache(client?: ApiClient): void {
  if (client) {
    const scope = scopeOf(client)
    snapshotCaches.delete(scope)
    composerMetadataCaches.delete(scope)
    return
  }
  snapshotCaches = new WeakMap<object, Map<string, CachedConversationEntry>>()
  composerMetadataCaches = new WeakMap<object, Map<string, ComposerMetadataCacheBucket>>()
}

// ---------- Per-client short TTL cache for global composer metadata ----------

function readFreshMetadata<T>(entry: TimedValue<T> | undefined, now: number): T | null {
  if (!entry) return null
  if (now - entry.fetchedAt >= COMPOSER_METADATA_TTL_MS) return null
  return entry.value
}

function getMetadataBucket(client: ApiClient): ComposerMetadataCacheBucket | undefined {
  return composerMetadataCaches.get(scopeOf(client))?.get(sessionBucketId(client))
}

function getOrCreateMetadataBucket(client: ApiClient): ComposerMetadataCacheBucket {
  const scope = scopeOf(client)
  let bySession = composerMetadataCaches.get(scope)
  if (!bySession) {
    bySession = new Map<string, ComposerMetadataCacheBucket>()
    composerMetadataCaches.set(scope, bySession)
  }
  const sessionId = sessionBucketId(client)
  let bucket = bySession.get(sessionId)
  if (!bucket) {
    bucket = {}
    bySession.set(sessionId, bucket)
  }
  return bucket
}

export function getCachedCustomAgents(client: ApiClient, now = Date.now()): CustomAgent[] | null {
  return readFreshMetadata(getMetadataBucket(client)?.customAgents, now)
}

export function setCachedCustomAgents(
  client: ApiClient,
  agents: CustomAgent[],
  now = Date.now(),
): void {
  const bucket = getOrCreateMetadataBucket(client)
  bucket.customAgents = { value: agents.slice(), fetchedAt: now }
}

export function getCachedPluginCommands(client: ApiClient, now = Date.now()): PluginCommand[] | null {
  return readFreshMetadata(getMetadataBucket(client)?.pluginCommands, now)
}

export function setCachedPluginCommands(
  client: ApiClient,
  commands: PluginCommand[],
  now = Date.now(),
): void {
  const bucket = getOrCreateMetadataBucket(client)
  bucket.pluginCommands = { value: commands.slice(), fetchedAt: now }
}

export function getCachedSkills(client: ApiClient, now = Date.now()): SkillSummary[] | null {
  return readFreshMetadata(getMetadataBucket(client)?.skills, now)
}

export function setCachedSkills(
  client: ApiClient,
  skills: SkillSummary[],
  now = Date.now(),
): void {
  const bucket = getOrCreateMetadataBucket(client)
  bucket.skills = { value: skills.slice(), fetchedAt: now }
}

export function invalidateComposerMetadataCache(client?: ApiClient): void {
  if (client) {
    composerMetadataCaches.delete(scopeOf(client))
    return
  }
  composerMetadataCaches = new WeakMap<object, Map<string, ComposerMetadataCacheBucket>>()
}
