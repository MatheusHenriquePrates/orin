import { afterEach, describe, expect, it } from 'vitest'
import { ApiClient } from '../../../api/client'
import type { Conversation } from '../../../api/conversations'
import type { CustomAgent } from '../../../api/customAgents'
import type { PluginCommand } from '../../../api/plugins'
import type { SkillSummary } from '../../../api/skills'
import type { ConversationActivityEvent } from '../activityTypes'
import {
  COMPOSER_METADATA_TTL_MS,
  MAX_CACHED_CONVERSATIONS,
  MAX_CACHED_EVENTS,
  clearConversationSnapshotCache,
  getCachedConversationSnapshot,
  getCachedCustomAgents,
  getCachedPluginCommands,
  getCachedSkills,
  invalidateComposerMetadataCache,
  invalidateConversationSnapshot,
  setCachedConversationSnapshot,
  setCachedCustomAgents,
  setCachedPluginCommands,
  setCachedSkills,
} from '../conversationSnapshotCache'

function makeConversation(id: string, title = `Conversa ${id}`): Conversation {
  return {
    conversation_id: id,
    title,
    state: 'completed',
    mode: 'chat',
    permission_mode: 'ask_permissions',
    messages: [
      {
        message_id: `msg-${id}`,
        sequence: 1,
        role: 'user',
        content: `Olá ${id}`,
        status: 'completed',
        retryable: false,
        attachments: [],
        command: null,
        turn_id: `turn-${id}`,
      },
    ],
    turns: [
      {
        turn_id: `turn-${id}`,
        state: 'completed',
        created_at: '2026-12-30T10:00:00Z',
        started_at: '2026-12-30T10:00:00Z',
        finished_at: '2026-12-30T10:00:05Z',
        scheduled_by_schedule_id: null,
        code_mode: null,
      },
    ],
    provider: 'openai',
    model_id: 'gpt-5',
    activities: [],
    activity_cursor: '10',
    workspace: {
      kind: 'managed',
      path: null,
      folderName: null,
      scope: 'chat',
      projectName: null,
    },
    context_usage: null,
  }
}

function makeEvent(index: number): ConversationActivityEvent {
  return {
    eventId: `ev-${index}`,
    cursor: String(index),
    type: 'tool.finished',
    kind: 'tool',
    state: 'completed',
    agentId: 'main',
    summary: `Passo ${index}`,
  }
}

function makeClient(): ApiClient {
  return new ApiClient({ fetchImpl: async () => new Response('{}', { status: 200 }) })
}

describe('conversationSnapshotCache', () => {
  afterEach(() => {
    clearConversationSnapshotCache()
  })

  it('evicts the least-recently-used conversation beyond MAX_CACHED_CONVERSATIONS (12) and refreshes recency on read/write', () => {
    const client = makeClient()
    for (let i = 1; i <= MAX_CACHED_CONVERSATIONS; i += 1) {
      const id = `conv-${i}`
      setCachedConversationSnapshot(client, id, {
        conversation: makeConversation(id),
        events: [makeEvent(i)],
        cursor: String(i),
        hasOlderActivities: false,
        oldestActivityId: null,
        hasOlderMessages: false,
        oldestMessageSequence: null,
        hasMoreTurns: false,
        oldestTurnCursor: null,
      })
    }

    // Touch conv-1 so conv-2 becomes the least recently used entry
    const accessed = getCachedConversationSnapshot(client, 'conv-1')
    expect(accessed?.conversation.conversation_id).toBe('conv-1')

    // Adding a 13th entry evicts conv-2, while conv-1 and conv-13 remain cached
    setCachedConversationSnapshot(client, 'conv-13', {
      conversation: makeConversation('conv-13'),
      events: [makeEvent(13)],
      cursor: '13',
      hasOlderActivities: true,
      oldestActivityId: 5,
      hasOlderMessages: true,
      oldestMessageSequence: 2,
      hasMoreTurns: true,
      oldestTurnCursor: 'turn-prev',
    })

    expect(getCachedConversationSnapshot(client, 'conv-2')).toBeNull()
    expect(getCachedConversationSnapshot(client, 'conv-1')?.cursor).toBe('1')
    const conv13 = getCachedConversationSnapshot(client, 'conv-13')
    expect(conv13).not.toBeNull()
    expect(conv13?.hasOlderActivities).toBe(true)
    expect(conv13?.oldestActivityId).toBe(5)
    expect(conv13?.hasOlderMessages).toBe(true)
    expect(conv13?.oldestMessageSequence).toBe(2)
    expect(conv13?.hasMoreTurns).toBe(true)
    expect(conv13?.oldestTurnCursor).toBe('turn-prev')
    expect(typeof conv13?.cachedAt).toBe('number')
  })

  it('caps stored events to the latest MAX_CACHED_EVENTS (400) and guards against mismatched conversation ids', () => {
    const client = makeClient()
    const events = Array.from({ length: MAX_CACHED_EVENTS + 50 }, (_, idx) => makeEvent(idx + 1))

    setCachedConversationSnapshot(client, 'conv-big', {
      conversation: makeConversation('conv-big'),
      events,
      cursor: '450',
      hasOlderActivities: true,
      oldestActivityId: 1,
      hasOlderMessages: false,
      oldestMessageSequence: null,
      hasMoreTurns: false,
      oldestTurnCursor: null,
    })

    // Mismatched conversation_id must never overwrite another entry
    setCachedConversationSnapshot(client, 'conv-big', {
      conversation: makeConversation('conv-other'),
      events: [],
      cursor: '0',
      hasOlderActivities: false,
      oldestActivityId: null,
      hasOlderMessages: false,
      oldestMessageSequence: null,
      hasMoreTurns: false,
      oldestTurnCursor: null,
    })

    const cached = getCachedConversationSnapshot(client, 'conv-big')
    expect(cached).not.toBeNull()
    expect(cached?.conversation.conversation_id).toBe('conv-big')
    expect(cached?.events).toHaveLength(MAX_CACHED_EVENTS)
    expect(cached?.events[0]?.eventId).toBe('ev-51')
    expect(cached?.events[MAX_CACHED_EVENTS - 1]?.eventId).toBe('ev-450')
  })

  it('isolates cache entries by ApiClient and supports targeted invalidation and clearing', () => {
    const clientA = makeClient()
    const clientB = makeClient()

    setCachedConversationSnapshot(clientA, 'conv-shared', {
      conversation: makeConversation('conv-shared', 'Cliente A'),
      events: [],
      cursor: '1',
      hasOlderActivities: false,
      oldestActivityId: null,
      hasOlderMessages: false,
      oldestMessageSequence: null,
      hasMoreTurns: false,
      oldestTurnCursor: null,
    })
    setCachedConversationSnapshot(clientB, 'conv-shared', {
      conversation: makeConversation('conv-shared', 'Cliente B'),
      events: [],
      cursor: '2',
      hasOlderActivities: false,
      oldestActivityId: null,
      hasOlderMessages: false,
      oldestMessageSequence: null,
      hasMoreTurns: false,
      oldestTurnCursor: null,
    })

    expect(getCachedConversationSnapshot(clientA, 'conv-shared')?.conversation.title).toBe('Cliente A')
    expect(getCachedConversationSnapshot(clientB, 'conv-shared')?.conversation.title).toBe('Cliente B')

    invalidateConversationSnapshot(clientA, 'conv-shared')
    expect(getCachedConversationSnapshot(clientA, 'conv-shared')).toBeNull()
    expect(getCachedConversationSnapshot(clientB, 'conv-shared')?.conversation.title).toBe('Cliente B')

    clearConversationSnapshotCache(clientB)
    expect(getCachedConversationSnapshot(clientB, 'conv-shared')).toBeNull()
  })

  it('caches global composer metadata per ApiClient with a 60s TTL', () => {
    const clientA = makeClient()
    const clientB = makeClient()
    const t0 = 1_000_000

    const agents: CustomAgent[] = [
      {
        name: 'revisor',
        description: 'Revisa código',
        prompt: 'Revise',
        provider: null,
        models: [],
        tools: null,
        disallowedTools: [],
        effort: null,
        permissionMode: null,
        maxTurns: null,
        enabled: true,
        updatedAt: null,
      },
    ]
    const commands: PluginCommand[] = [
      {
        command_id: 'cmd-1',
        slug: 'lint',
        plugin_id: 'plug-1',
        description: 'Roda lint',
        argument_hint: '',
        qualified: false,
      },
    ]
    const skills: SkillSummary[] = [
      {
        id: 'sk-1',
        name: 'debug',
        description: 'Depuração',
        version: '1.0.0',
        tags: [],
        source: 'local',
        available: true,
      },
    ]

    setCachedCustomAgents(clientA, agents, t0)
    setCachedPluginCommands(clientA, commands, t0)
    setCachedSkills(clientA, skills, t0)

    expect(getCachedCustomAgents(clientA, t0 + COMPOSER_METADATA_TTL_MS - 1)).toEqual(agents)
    expect(getCachedPluginCommands(clientA, t0 + COMPOSER_METADATA_TTL_MS - 1)).toEqual(commands)
    expect(getCachedSkills(clientA, t0 + COMPOSER_METADATA_TTL_MS - 1)).toEqual(skills)

    // Other client is completely isolated
    expect(getCachedCustomAgents(clientB, t0)).toBeNull()
    expect(getCachedPluginCommands(clientB, t0)).toBeNull()
    expect(getCachedSkills(clientB, t0)).toBeNull()

    // Expired at TTL boundary
    expect(getCachedCustomAgents(clientA, t0 + COMPOSER_METADATA_TTL_MS)).toBeNull()
    expect(getCachedPluginCommands(clientA, t0 + COMPOSER_METADATA_TTL_MS)).toBeNull()
    expect(getCachedSkills(clientA, t0 + COMPOSER_METADATA_TTL_MS)).toBeNull()

    setCachedCustomAgents(clientA, agents, t0)
    invalidateComposerMetadataCache(clientA)
    expect(getCachedCustomAgents(clientA, t0)).toBeNull()
  })
})
