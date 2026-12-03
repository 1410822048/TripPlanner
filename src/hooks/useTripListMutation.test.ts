// @vitest-environment jsdom
import { QueryClient, QueryClientProvider, hashKey } from '@tanstack/react-query'
import { describe, expect, it, vi, afterEach } from 'vitest'
import { renderHook, act, waitFor } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'

const auth = vi.hoisted(() => ({ assertSignedInAs: vi.fn(async (_uid: string) => {}) }))
vi.mock('@/hooks/useAuth', () => ({ assertSignedInAs: auth.assertSignedInAs, useUid: () => 'uid-1' }))

import { onlineManager } from '@tanstack/react-query'
import { isWorkerAmbiguousError, useTripListMutation } from './useTripListMutation'
import { createListOverlay, OVERLAY_AMBIGUOUS_SETTLE_MS } from './listOverlay'
import { MUTATION_ACTION } from '@/services/queryClient'

interface Row { id: string }

const KEY = ['things', 'trip-1', 'uid-1'] as const
const KEY_HASH = hashKey(KEY)

const ambiguousErr = () => Object.assign(new Error('lost'), { name: 'WorkerAmbiguous' })
const rejectedErr  = () => Object.assign(new Error('403'), { name: 'WorkerRejected' })

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('useTripListMutation ambiguous classification', () => {
  it('classifies WorkerAmbiguous by error name only', () => {
    expect(isWorkerAmbiguousError({ name: 'WorkerAmbiguous' })).toBe(true)
    expect(isWorkerAmbiguousError({ name: 'WorkerRejected' })).toBe(false)
    expect(isWorkerAmbiguousError(new Error('network'))).toBe(false)
  })
})

describe('useTripListMutation overlay wiring', () => {
  function renderMutation(
    mutate: () => Promise<unknown>,
    overlay = createListOverlay<Row>({ insert: 'head', source: 'factory-test' }),
    authoritativeFetch: () => Promise<Row[]> = async () => [],
  ) {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: qc }, children)

    const hook = renderHook(
      () =>
        useTripListMutation<Row, { id: string }>({
          tripId:     'trip-1',
          keyFactory: (tripId, uid) => ['things', tripId, uid] as const,
          mutate,
          overlay: {
            controller: overlay,
            op: ({ id }) => ({
              kind: 'create',
              row:  { id },
              confirms: base => base.some(r => r.id === id),
              authoritativeFetch,
            }),
          },
          action: MUTATION_ACTION.DELETE,
        }),
      { wrapper },
    )
    return { hook, overlay }
  }

  it('shows the optimistic row while the write is in flight', async () => {
    const { hook, overlay } = renderMutation(() => new Promise(() => {}))

    await act(async () => {
      hook.result.current.mutate({ id: 'new' })
      await Promise.resolve()
    })

    expect(overlay.merge([{ id: 'old' }], overlay.getSnapshot(KEY_HASH)).map(r => r.id))
      .toEqual(['new', 'old'])
  })

  it('drops only the failed operation on a definitive error', async () => {
    const { hook, overlay } = renderMutation(() => Promise.reject(rejectedErr()))

    await act(async () => {
      await hook.result.current.mutateAsync({ id: 'new' }).catch(() => {})
    })

    expect(overlay.getSnapshot(KEY_HASH)).toHaveLength(0)
  })

  it('holds an ambiguous failure until server truth settles it', async () => {
    vi.useFakeTimers()
    const { hook, overlay } = renderMutation(() => Promise.reject(ambiguousErr()))

    await act(async () => {
      await hook.result.current.mutateAsync({ id: 'new' }).catch(() => {})
    })

    // The write may still be committing, so the row stays put for now.
    expect(overlay.getSnapshot(KEY_HASH)).toHaveLength(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(OVERLAY_AMBIGUOUS_SETTLE_MS)
    })

    expect(overlay.getSnapshot(KEY_HASH)).toHaveLength(0)
  })

  it('keeps a successful operation until the list actually agrees', async () => {
    const { hook, overlay } = renderMutation(() => Promise.resolve())

    await act(async () => {
      await hook.result.current.mutateAsync({ id: 'new' })
    })

    // Success alone proves nothing about what the list currently holds.
    expect(overlay.getSnapshot(KEY_HASH)).toHaveLength(1)

    overlay.reconcile(KEY_HASH, [{ id: 'new' }])
    expect(overlay.getSnapshot(KEY_HASH)).toHaveLength(0)
  })
})

describe('useTripListMutation networkMode', () => {
  function renderWith(networkMode: 'online' | 'always' | undefined, mutate: () => Promise<unknown>) {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: qc }, children)
    return renderHook(
      () => useTripListMutation<Row, { id: string }>({
        tripId:     'trip-1',
        keyFactory: (tripId, uid) => ['things', tripId, uid] as const,
        mutate,
        action:     MUTATION_ACTION.UPDATE,
        ...(networkMode ? { networkMode } : {}),
      }),
      { wrapper },
    )
  }

  afterEach(() => { onlineManager.setOnline(true) })

  it("default: TanStack pauses the write while offline, so the SDK queue never sees it", async () => {
    const mutate = vi.fn(() => Promise.resolve())
    const hook = renderWith(undefined, mutate)
    onlineManager.setOnline(false)

    await act(async () => { hook.result.current.mutate({ id: 'a' }) })
    await waitFor(() => expect(hook.result.current.isPaused).toBe(true))

    expect(mutate).not.toHaveBeenCalled()
  })

  it("'always': the client-SDK write runs offline and lands in the SDK's own queue", async () => {
    const mutate = vi.fn(() => Promise.resolve())
    const hook = renderWith('always', mutate)
    onlineManager.setOnline(false)

    await act(async () => { await hook.result.current.mutateAsync({ id: 'a' }) })

    expect(mutate).toHaveBeenCalledTimes(1)
  })
})

describe('useTripListMutation scope binding', () => {
  afterEach(() => { onlineManager.setOnline(true) })

  function renderForTrip(mutate: (vars: { id: string }, ctx: { tripId: string; uid: string }) => Promise<unknown>) {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: qc }, children)
    return renderHook(
      ({ tripId }: { tripId: string }) => useTripListMutation<Row, { id: string }>({
        tripId,
        keyFactory: (t, uid) => ['things', t, uid] as const,
        mutate,
        action:     MUTATION_ACTION.UPDATE,
      }),
      { wrapper, initialProps: { tripId: 'trip-A' } },
    )
  }

  it('a paused write resumes against the trip it was issued for, not the newly selected one', async () => {
    // TanStack hands a pending mutation the observer's newest options, so a
    // closure over the hook's tripId would send A's draft to trip B.
    const mutate = vi.fn((_vars: { id: string }, _ctx: { tripId: string; uid: string }) => Promise.resolve())
    const hook = renderForTrip(mutate)
    onlineManager.setOnline(false)
    await act(async () => { hook.result.current.mutate({ id: 'draft-from-A' }) })
    await waitFor(() => expect(hook.result.current.isPaused).toBe(true))

    hook.rerender({ tripId: 'trip-B' })
    await act(async () => { onlineManager.setOnline(true) })

    await waitFor(() => expect(mutate).toHaveBeenCalledTimes(1))
    expect(mutate).toHaveBeenCalledWith({ id: 'draft-from-A' }, { tripId: 'trip-A', uid: 'uid-1' })
  })

  it('refuses a write once the signed-in account is no longer the issuing one', async () => {
    auth.assertSignedInAs.mockRejectedValueOnce(new Error('帳號已切換，這筆變更沒有送出。'))
    const mutate = vi.fn(() => Promise.resolve())
    const hook = renderForTrip(mutate)

    await act(async () => {
      await expect(hook.result.current.mutateAsync({ id: 'x' })).rejects.toThrow('帳號已切換')
    })
    expect(auth.assertSignedInAs).toHaveBeenCalledWith('uid-1')
    expect(mutate).not.toHaveBeenCalled()
  })
})
