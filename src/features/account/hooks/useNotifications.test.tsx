// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type { Notification } from '@/types'

const h = vi.hoisted(() => ({
  resolveRead: null as null | ((rows: unknown[]) => void),
  publish:     null as null | ((rows: unknown[]) => void),
}))
vi.mock('../services/notificationService', () => ({
  getNotifications: () => new Promise(r => { h.resolveRead = r }),
  notificationTripIdsKey: (ids: readonly string[]) => ids.join(','),
  notificationTripIdsFromKey: (key: string) => (key ? key.split(',') : []),
  subscribeToNotifications: async (_uid: string, _ids: string[], onData: (rows: unknown[]) => void) => {
    h.publish = onData
    return () => {}
  },
}))
vi.mock('@/services/sentry', () => ({ captureError: vi.fn() }))

import { useNotifications } from './useNotifications'

describe('useNotifications', () => {
  it('a late initial read does not overwrite a newer listener snapshot', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const wrapper = ({ children }: { children: ReactNode }) =>
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    const { result } = renderHook(() => useNotifications('u1', ['t1']), { wrapper })

    await waitFor(() => expect(h.publish).not.toBeNull())
    await waitFor(() => expect(h.resolveRead).not.toBeNull())
    const fresh = [{ id: 'new' }] as unknown as Notification[]
    act(() => h.publish!(fresh))
    await act(async () => { h.resolveRead!([{ id: 'old' }]) })

    await waitFor(() => expect(result.current.isFetching).toBe(false))
    expect(result.current.data).toEqual(fresh)
  })
})
