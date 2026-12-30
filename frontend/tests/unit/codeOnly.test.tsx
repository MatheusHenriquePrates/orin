import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiClient } from '../../src/api/client'
import { Home } from '../../src/app/Home'

const READY_SESSION = { status: 'ready', csrfToken: 'csrf-code-only' } as const
const MODEL = {
  provider: 'openrouter', model_id: 'anthropic/model-a', display_name: 'Model A', context_window: 128000,
  capabilities: [], input_modalities: ['text'], output_modalities: ['text'], pricing: null, is_favorite: true, refreshed_at: null,
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function renderHome(entry: string) {
  const created: Array<Record<string, unknown>> = []
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : ((input as Request).url ?? String(input))
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET')
    if (url.includes('/models')) return json({ items: [MODEL] })
    if (url.includes('/v1/conversations') && method === 'POST') {
      const raw = init?.body ?? (input instanceof Request ? await input.clone().text() : '{}')
      created.push(JSON.parse(String(raw)) as Record<string, unknown>)
      return json({ conversation_id: 'chat_1', title: 'Nova', turn_id: 'turn_1', message_id: 'm', state: 'queued' }, 201)
    }
    return json({ items: [] })
  })
  render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/" element={<Home client={new ApiClient({ fetchImpl, maxAttempts: 1 })} bootstrap={READY_SESSION} />} />
        <Route path="/chats/:conversationId" element={<p>Conversa aberta</p>} />
      </Routes>
    </MemoryRouter>,
  )
  return created
}

describe('Orin Code only', () => {
  beforeEach(() => {
    window.localStorage.clear()
    vi.stubEnv('VITE_ORIN_CHAT_MODE', '')
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  // An old link or shortcut may still ask for Chat; it has to land in Code too.
  it.each(['/', '/?mode=chat'])('hides the Chat choice and creates a Code conversation from %s', async (entry) => {
    const created = renderHome(entry)
    const box = await screen.findByRole('textbox', { name: 'Mensagem' })
    expect(screen.queryByTestId('home-mode-toggle')).toBeNull()
    expect(screen.queryByTestId('sidebar-new-code')).toBeNull()
    expect(screen.queryByRole('button', { name: /Modo Code/i })).toBeNull()
    await waitFor(() => expect(screen.getAllByText(/Model A/).length).toBeGreaterThan(0))
    await userEvent.type(box, 'arruma o menu')
    await userEvent.click(screen.getByRole('button', { name: 'Enviar mensagem' }))
    await screen.findByText('Conversa aberta')
    expect(created).toHaveLength(1)
    expect(created[0].code_mode).toBe('code')
  })
})
