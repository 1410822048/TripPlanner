// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest'
import { renderHook } from '@testing-library/react'

const h = vi.hoisted(() => ({
  observer: null as null | ((u: { uid: string } | null) => void),
  calls:    [] as string[],
  release:  new Map<string, () => void>(),
}))

vi.mock('@/services/firebase', () => ({
  getFirebaseAuth: async () => ({
    auth: { authStateReady: async () => {} },
    onAuthStateChanged: (_auth: unknown, cb: (u: { uid: string } | null) => void) => { h.observer = cb },
    getRedirectResult: async () => null,
  }),
}))
vi.mock('@/store/accountScope', () => ({
  reconcileAccountScope: (uid: string | null) => {
    h.calls.push(`start:${uid}`)
    return new Promise<void>(resolve => h.release.set(String(uid), () => {
      h.calls.push(`end:${uid}`)
      resolve()
    }))
  },
}))
vi.mock('@/features/schedule/services/routeOptimizationService', () => ({
  clearRoutePlaceSearchCache: () => { h.calls.push('route cache cleared') },
}))

import { useAuth } from './useAuth'

const flush = () => new Promise(r => setTimeout(r, 0))

describe('auth observer account reconcile', () => {
  it('runs each reconcile only after the previous one settled (A→B→A burst)', async () => {
    renderHook(() => useAuth(true))
    await vi.waitFor(() => expect(h.observer).not.toBeNull())

    h.observer!({ uid: 'B' })
    h.observer!({ uid: 'A' })
    await flush()
    expect(h.calls).toEqual(['start:B'])

    h.release.get('B')!()
    await flush()
    expect(h.calls).toEqual(['start:B', 'end:B', 'start:A'])
    h.release.get('A')!()
    // Lazy import: unawaited, it can outlive the test environment and fail the whole run.
    await vi.waitFor(() => expect(h.calls.at(-1)).toBe('route cache cleared'))
  })
})
