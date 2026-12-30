import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { UpdateBanner } from '../../src/components/UpdateBanner'
import { I18nProvider } from '../../src/i18n'

type Candidate = { currentVersion: string; latestVersion: string }

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

describe('UpdateBanner', () => {
  let listener: ((update: Candidate) => void) | undefined
  const applyUpdate = vi.fn<() => Promise<boolean>>()
  let jobState: Record<string, unknown>
  let calls: Array<{ url: string; method: string }>

  beforeEach(() => {
    listener = undefined
    calls = []
    jobState = { state: 'idle', current_version: '0.1.10' }
    applyUpdate.mockReset()
    applyUpdate.mockResolvedValue(true)
    window.localStorage.clear()
    window.orinDesktop = {
      onUpdateAvailable: (callback) => { listener = callback; return () => { listener = undefined } },
      applyUpdate,
    }
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request, init?: globalThis.RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      calls.push({ url, method })
      if (method === 'POST' && url.endsWith('/update/prepare')) {
        jobState = { state: 'ready', current_version: '0.1.10', version: '0.1.11', notes: 'Mais rápido' }
        return Promise.resolve(json(jobState, 202))
      }
      return Promise.resolve(json(jobState))
    }))
  })

  afterEach(() => {
    delete window.orinDesktop
    vi.unstubAllGlobals()
  })

  it('announces the release, downloads in the background, then restarts onto it', async () => {
    render(
      <I18nProvider initialLocale="en">
        <UpdateBanner />
      </I18nProvider>,
    )
    act(() => listener?.({ currentVersion: '0.1.10', latestVersion: '0.1.11' }))

    expect(await screen.findByText('Orin 0.1.11 is available.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Download update' }))

    expect(await screen.findByText('Orin 0.1.11 is ready to install.')).toBeInTheDocument()
    expect(screen.getByText('Mais rápido')).toBeInTheDocument()
    expect(applyUpdate).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Restart and update' }))

    await waitFor(() => expect(applyUpdate).toHaveBeenCalledOnce())
    expect(await screen.findByText('Loading...')).toBeInTheDocument()
  })

  it('shows live progress while the backend downloads', async () => {
    jobState = { state: 'downloading', current_version: '0.1.10', version: '0.1.11', label: 'Downloading 0.1.11', progress: 0.42, bytes_done: 63_000_000, bytes_total: 150_000_000 }
    render(
      <I18nProvider initialLocale="en">
        <UpdateBanner />
      </I18nProvider>,
    )

    expect(await screen.findByText('Downloading 0.1.11 — 42%')).toBeInTheDocument()
    expect(screen.getByRole('progressbar', { name: 'Downloading Orin 0.1.11...' })).toBeInTheDocument()
    expect(screen.getByText(/Version 0\.1\.11/)).toBeInTheDocument()
  })

  it('offers a retry with the reason when the download fails', async () => {
    jobState = { state: 'failed', current_version: '0.1.10', error: { message: 'Signature check failed.', hint: 'Nothing was installed.' } }
    render(
      <I18nProvider initialLocale="en">
        <UpdateBanner />
      </I18nProvider>,
    )

    expect(await screen.findByText(/Signature check failed/)).toBeInTheDocument()
    expect(screen.getByText('Nothing was installed.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
  })

  it('tells the person once when an update undid itself, and remembers it was read', async () => {
    jobState = { state: 'idle', current_version: '0.1.10', last_attempt: { status: 'rolled_back', version: '0.1.11', restored: '0.1.10', message: 'the new version did not start', at: '2026-10-05T10:00:00+0000' } }
    const { unmount } = render(
      <I18nProvider initialLocale="en">
        <UpdateBanner />
      </I18nProvider>,
    )

    expect(await screen.findByText('Version 0.1.10')).toBeInTheDocument()
    expect(screen.getByText('the new version did not start')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss update notice' }))
    await waitFor(() => expect(screen.queryByText('the new version did not start')).not.toBeInTheDocument())

    unmount()
    render(
      <I18nProvider initialLocale="en">
        <UpdateBanner />
      </I18nProvider>,
    )
    await waitFor(() => expect(calls.length).toBeGreaterThan(1))
    expect(screen.queryByText('the new version did not start')).not.toBeInTheDocument()
  })

  it('welcomes the new version after a successful update', async () => {
    jobState = { state: 'idle', current_version: '0.1.11', last_attempt: { status: 'updated', version: '0.1.11', at: '2026-10-05T10:00:00+0000' } }
    render(
      <I18nProvider initialLocale="en">
        <UpdateBanner />
      </I18nProvider>,
    )

    expect(await screen.findByText('Version 0.1.11')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Dismiss update notice' })).toBeInTheDocument()
  })

  it('stays hidden on local web when no update is available', async () => {
    delete window.orinDesktop
    const { container } = render(
      <I18nProvider initialLocale="en">
        <UpdateBanner />
      </I18nProvider>,
    )

    await waitFor(() => expect(calls.length).toBeGreaterThan(0))
    expect(container).toBeEmptyDOMElement()
  })

  it('shows the reason when the last attempt failed and the same version is still ready', async () => {
    jobState = {
      state: 'ready',
      current_version: '0.11.6',
      version: '0.12.1',
      last_attempt: { status: 'failed', version: '0.12.1', message: 'X' },
    }
    render(
      <I18nProvider initialLocale="en">
        <UpdateBanner />
      </I18nProvider>,
    )

    expect(await screen.findByText('Attention needed')).toBeInTheDocument()
    expect(screen.getByText('Orin 0.12.1 is ready to install.')).toBeInTheDocument()
    expect(screen.getByText('X')).toBeInTheDocument()
    const retryButton = screen.getByRole('button', { name: 'Try again' })
    fireEvent.click(retryButton)
    await waitFor(() => expect(applyUpdate).toHaveBeenCalledOnce())
  })

  it('renders localized Portuguese copy when I18nProvider is set to pt-BR', async () => {
    render(
      <I18nProvider initialLocale="pt-BR">
        <UpdateBanner />
      </I18nProvider>,
    )
    act(() => listener?.({ currentVersion: '0.1.10', latestVersion: '0.1.11' }))

    expect(await screen.findByText('Orin 0.1.11 está disponível.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Baixar atualização' }))
    expect(await screen.findByText('Orin 0.1.11 está pronto para instalar.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Reiniciar e atualizar' })).toBeInTheDocument()
  })

  it("não mostra 'pronta' para a versão que já está rodando", async () => {
    jobState = {
      state: 'ready',
      current_version: '0.12.1',
      version: '0.12.1',
    }
    const { container } = render(<UpdateBanner />)

    await waitFor(() => expect(calls.length).toBeGreaterThan(0))
    expect(container).toBeEmptyDOMElement()
  })

  it('não mostra falha nem anúncio para a versão que já está rodando', async () => {
    jobState = {
      state: 'ready',
      current_version: '0.12.1',
      version: '0.12.1',
      last_attempt: { status: 'failed', version: '0.12.1', message: 'X' },
    }
    const { container } = render(<UpdateBanner />)

    await waitFor(() => expect(calls.length).toBeGreaterThan(0))
    act(() => listener?.({ currentVersion: '0.12.1', latestVersion: '0.12.1' }))
    expect(container).toBeEmptyDOMElement()
  })

  it('allows dismissing an available update via the × button, persists across reloads, and reappears for a newer version', async () => {
    const first = render(
      <I18nProvider initialLocale="pt-BR">
        <UpdateBanner />
      </I18nProvider>,
    )
    act(() => listener?.({ currentVersion: '1.4.2', latestVersion: '1.4.3' }))
    expect(await screen.findByText('Orin 1.4.3 está disponível.')).toBeInTheDocument()

    const closeBtn = screen.getByTestId('update-banner-close')
    fireEvent.click(closeBtn)
    expect(screen.queryByTestId('update-banner')).not.toBeInTheDocument()
    expect(window.localStorage.getItem('orin.update.dismissed-release')).toBe('1.4.3')

    // Remounting with the same version stays dismissed
    first.unmount()
    render(
      <I18nProvider initialLocale="pt-BR">
        <UpdateBanner />
      </I18nProvider>,
    )
    act(() => listener?.({ currentVersion: '1.4.2', latestVersion: '1.4.3' }))
    expect(screen.queryByTestId('update-banner')).not.toBeInTheDocument()

    // A newer release appears again
    act(() => listener?.({ currentVersion: '1.4.2', latestVersion: '1.4.4' }))
    expect(await screen.findByText('Orin 1.4.4 está disponível.')).toBeInTheDocument()
  })

  it('allows dismissing a ready-to-install or failed update banner with ×', async () => {
    jobState = { state: 'ready', current_version: '1.4.2', version: '1.4.3', notes: 'Correções' }
    render(
      <I18nProvider initialLocale="pt-BR">
        <UpdateBanner />
      </I18nProvider>,
    )
    expect(await screen.findByText('Orin 1.4.3 está pronto para instalar.')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('update-banner-close'))
    expect(screen.queryByTestId('update-banner')).not.toBeInTheDocument()
  })

  it('auto-dismisses a completed update notice after 8s, persists dismissal, and only reappears for a new attempt', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const flushAsync = async () => {
      for (let i = 0; i < 6; i += 1) {
        await act(async () => {
          await new Promise<void>((resolve) => {
            queueMicrotask(resolve)
          })
        })
      }
    }
    try {
      jobState = {
        state: 'idle',
        current_version: '1.7.1',
        last_attempt: { status: 'updated', version: '1.7.1', at: '2026-12-30T10:00:00+0000' },
      }
      const first = render(
        <I18nProvider initialLocale="pt-BR">
          <UpdateBanner />
        </I18nProvider>,
      )

      await flushAsync()
      expect(screen.getByText('Versão 1.7.1')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Dispensar aviso de atualização' })).toHaveTextContent('Concluído')

      // Still visible right before 8s
      await act(async () => {
        await vi.advanceTimersByTimeAsync(7800)
      })
      expect(screen.getByTestId('update-banner')).toBeInTheDocument()
      expect(window.localStorage.getItem('orin.update.dismissed-attempt')).toBeNull()

      // Auto-dismisses at 8s and records the attempt as seen
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300)
      })
      expect(screen.queryByTestId('update-banner')).not.toBeInTheDocument()
      expect(window.localStorage.getItem('orin.update.dismissed-attempt')).toBe('2026-12-30T10:00:00+0000')

      // Reopening / remounting for the same attempt keeps it hidden
      first.unmount()
      const second = render(
        <I18nProvider initialLocale="pt-BR">
          <UpdateBanner />
        </I18nProvider>,
      )
      await flushAsync()
      expect(screen.queryByTestId('update-banner')).not.toBeInTheDocument()

      // A newer completed update attempt shows again
      second.unmount()
      jobState = {
        state: 'idle',
        current_version: '1.7.2',
        last_attempt: { status: 'updated', version: '1.7.2', at: '2026-12-31T10:00:00+0000' },
      }
      render(
        <I18nProvider initialLocale="pt-BR">
          <UpdateBanner />
        </I18nProvider>,
      )
      await flushAsync()
      expect(screen.getByText('Versão 1.7.2')).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does NOT auto-dismiss available, in-progress, failed, or rolled-back update banners after 8s', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const flushAsync = async () => {
      for (let i = 0; i < 6; i += 1) {
        await act(async () => {
          await new Promise<void>((resolve) => {
            queueMicrotask(resolve)
          })
        })
      }
    }
    try {
      // 1. Available update
      const avail = render(
        <I18nProvider initialLocale="pt-BR">
          <UpdateBanner />
        </I18nProvider>,
      )
      await flushAsync()
      act(() => listener?.({ currentVersion: '1.7.1', latestVersion: '1.7.2' }))
      expect(screen.getByText('Orin 1.7.2 está disponível.')).toBeInTheDocument()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(12_000)
      })
      expect(screen.getByText('Orin 1.7.2 está disponível.')).toBeInTheDocument()
      avail.unmount()

      // 2. Downloading (in progress)
      jobState = {
        state: 'downloading',
        current_version: '1.7.1',
        version: '1.7.2',
        label: 'Baixando 1.7.2',
        progress: 0.5,
      }
      const dl = render(
        <I18nProvider initialLocale="pt-BR">
          <UpdateBanner />
        </I18nProvider>,
      )
      await flushAsync()
      expect(screen.getByText('Baixando 1.7.2 — 50%')).toBeInTheDocument()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(12_000)
      })
      expect(screen.getByText('Baixando 1.7.2 — 50%')).toBeInTheDocument()
      dl.unmount()

      // 3. Failed job
      jobState = {
        state: 'failed',
        current_version: '1.7.1',
        error: { message: 'Falha ao baixar', hint: 'Tente novamente.' },
      }
      const failed = render(
        <I18nProvider initialLocale="pt-BR">
          <UpdateBanner />
        </I18nProvider>,
      )
      await flushAsync()
      expect(screen.getByText('Falha ao baixar')).toBeInTheDocument()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(12_000)
      })
      expect(screen.getByText('Falha ao baixar')).toBeInTheDocument()
      failed.unmount()

      // 4. Rolled-back last attempt
      jobState = {
        state: 'idle',
        current_version: '1.7.1',
        last_attempt: {
          status: 'rolled_back',
          version: '1.7.2',
          restored: '1.7.1',
          message: 'A nova versão não iniciou',
          at: '2026-12-30T11:00:00+0000',
        },
      }
      render(
        <I18nProvider initialLocale="pt-BR">
          <UpdateBanner />
        </I18nProvider>,
      )
      await flushAsync()
      expect(screen.getByText('A nova versão não iniciou')).toBeInTheDocument()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(12_000)
      })
      expect(screen.getByText('A nova versão não iniciou')).toBeInTheDocument()
      expect(window.localStorage.getItem('orin.update.dismissed-attempt')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})
