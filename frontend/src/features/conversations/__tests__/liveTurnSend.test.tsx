import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiClient } from '../../../api/client'
import { ConversationPane } from '../ConversationPane'
import { clearConversationSnapshotCache } from '../conversationSnapshotCache'

type Turn = { turn_id: string; state: string }

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function fullTurn(turn: Turn) {
  return { ...turn, created_at: '2026-12-30T20:00:00+00:00', started_at: null, finished_at: null }
}

/** A server whose turns the test changes, and an event stream the test writes to. */
function createServer(initialTurns: Turn[]) {
  const server = {
    turns: initialTurns,
    snapshotTurns: null as Turn[] | null,
    newestFails: false,
    snapshotReads: 0,
    sent: [] as Array<{ path: string; message: string }>,
    emit: (_event: Record<string, unknown>) => {},
  }
  const encoder = new TextEncoder()
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://localhost')
    const method = (init?.method ?? 'GET').toUpperCase()
    const base = '/v1/conversations/conv_a'
    if (url.pathname === `${base}/events`) {
      return new Response(new ReadableStream({
        start(controller) {
          server.emit = (event) => {
            controller.enqueue(encoder.encode(`id: ${String(event.cursor)}\nevent: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`))
          }
          init?.signal?.addEventListener('abort', () => { try { controller.close() } catch { /* already closed */ } })
        },
      }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    }
    if (method === 'POST' && (url.pathname === `${base}/messages` || url.pathname === `${base}/queue`)) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { message: string }
      server.sent.push({ path: url.pathname.slice(base.length), message: body.message })
      return url.pathname.endsWith('/queue')
        ? json({ queued: true, queue_id: 'queue_1', attachments: [] }, 201)
        : json({ conversation_id: 'conv_a', turn_id: 'turn_new', message_id: 'm_new', state: 'queued' }, 201)
    }
    if (method === 'GET' && url.pathname === `${base}/messages`) {
      if (server.newestFails) return json({ error: { code: 'internal' } }, 500)
      const newest = server.turns.at(-1)
      return json({ messages: [], turns: newest ? [fullTurn(newest)] : [], has_older_messages: false, oldest_message_sequence: null })
    }
    if (url.pathname === base) {
      server.snapshotReads += 1
      const turns = server.snapshotTurns ?? server.turns
      return json({
        conversation_id: 'conv_a', title: 'Conversa A', mode: 'code', permission_mode: 'full_autonomy', project_id: null,
        state: turns.at(-1)?.state ?? 'completed', provider: 'anthropic', model_id: 'claude-sonnet-4-5',
        messages: [{ message_id: 'm1', role: 'user', content: 'Pedido anterior', status: 'completed', turn_id: turns[0]?.turn_id, sequence: 1 }],
        turns: turns.map(fullTurn), activities: [], activity_cursor: 'a.1',
        workspace: { kind: 'managed', path: null, folder_name: null, scope: 'chat', project_name: null },
      })
    }
    if (url.pathname === `${base}/queue`) return json({ items: [] })
    return json({ items: [] })
  })
  return { server, client: new ApiClient({ fetchImpl, maxAttempts: 1 }) }
}

async function typeAndSend(text: string) {
  const user = userEvent.setup()
  const box = await screen.findByRole('textbox')
  await user.type(box, text)
  await user.keyboard('{Enter}')
}

describe('sending while the server runs a turn the screen does not show', () => {
  beforeEach(() => {
    window.localStorage.clear()
    clearConversationSnapshotCache()
    document.head.innerHTML = '<meta name="agentos-auth-mode" content="loopback">'
  })
  afterEach(() => vi.restoreAllMocks())

  it('hands the text to the live turn instead of starting a turn behind it', async () => {
    const { server, client } = createServer([{ turn_id: 'turn_1', state: 'completed' }])
    render(<ConversationPane conversationId="conv_a" client={client} variant="panel" />)
    await screen.findByText('Pedido anterior')

    // The server started another turn and this screen still shows the chat as idle.
    server.turns = [...server.turns, { turn_id: 'turn_2', state: 'running' }]
    await typeAndSend('Resume pra mim')

    await waitFor(() => expect(server.sent).toEqual([{ path: '/queue', message: 'Resume pra mim' }]))
    expect(screen.getByRole('textbox')).toHaveValue('')
  })

  it('sends a normal message when the chat is really idle', async () => {
    const { server, client } = createServer([{ turn_id: 'turn_1', state: 'completed' }])
    render(<ConversationPane conversationId="conv_a" client={client} variant="panel" />)
    await screen.findByText('Pedido anterior')
    await typeAndSend('Pedido novo')
    await waitFor(() => expect(server.sent).toEqual([{ path: '/messages', message: 'Pedido novo' }]))
  })

  it('still sends when the check fails', async () => {
    const { server, client } = createServer([{ turn_id: 'turn_1', state: 'completed' }])
    server.newestFails = true
    render(<ConversationPane conversationId="conv_a" client={client} variant="panel" />)
    await screen.findByText('Pedido anterior')
    await typeAndSend('Sem checagem')
    await waitFor(() => expect(server.sent).toEqual([{ path: '/messages', message: 'Sem checagem' }]))
  })

  it('keeps a skill command in the composer while a turn runs', async () => {
    const { server, client } = createServer([{ turn_id: 'turn_1', state: 'completed' }])
    render(<ConversationPane conversationId="conv_a" client={client} variant="panel" />)
    await screen.findByText('Pedido anterior')
    server.turns = [...server.turns, { turn_id: 'turn_2', state: 'running' }]
    await typeAndSend('/minha-skill agora')
    expect(await screen.findByText(/Espere o turno atual terminar/)).toBeInTheDocument()
    expect(server.sent).toEqual([])
    expect(screen.getByRole('textbox')).toHaveValue('/minha-skill agora')
  })

  it('reads the conversation again when the server starts a turn on its own', async () => {
    const { server, client } = createServer([{ turn_id: 'turn_1', state: 'completed' }])
    render(<ConversationPane conversationId="conv_a" client={client} variant="panel" />)
    await screen.findByText('Pedido anterior')
    await waitFor(() => expect(server.snapshotReads).toBeGreaterThan(0))
    const before = server.snapshotReads

    server.turns = [...server.turns, { turn_id: 'turn_2', state: 'running' }]
    for (const cursor of ['a.2', 'a.3', 'a.4']) {
      server.emit({ cursor, event_id: cursor, type: 'turn.started', turn_id: 'turn_2', summary: 'Turn started', occurred_at: '2026-12-30T20:00:05+00:00', payload: {} })
    }
    // One read for the three events of the same start, and the chat now shows it is working.
    await waitFor(() => expect(server.snapshotReads).toBe(before + 1))
    expect(await screen.findByRole('button', { name: /Parar/ })).toBeInTheDocument()
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(server.snapshotReads).toBe(before + 1)
  })
})
