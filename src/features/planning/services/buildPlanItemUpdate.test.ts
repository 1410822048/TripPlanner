import { describe, expect, it, vi } from 'vitest'

vi.mock('@/services/firebase', () => ({ getFirebase: vi.fn() }))

import { buildPlanItemUpdate } from './planningService'
import type { PlanItem } from '@/types/planning'

const opened = { id: 'p1', category: 'packing', title: '護照', note: '放上層' } as PlanItem

describe('buildPlanItemUpdate', () => {
  it('sends only what the user changed in this form', () => {
    // Another member may have edited `title` since this form opened; a
    // note-only edit must not write the open-time title back over theirs.
    expect(buildPlanItemUpdate(opened, { category: 'packing', title: '護照', note: '放下層' }))
      .toEqual({ note: '放下層' })
  })

  it('is empty when nothing changed', () => {
    expect(buildPlanItemUpdate(opened, { category: 'packing', title: '護照', note: '放上層' })).toEqual({})
  })

  it('treats a cleared note as a change, and absent vs empty as the same', () => {
    expect(buildPlanItemUpdate(opened, { category: 'packing', title: '護照', note: '' })).toEqual({ note: '' })
    expect(buildPlanItemUpdate({ ...opened, note: undefined }, { category: 'packing', title: '護照', note: '' })).toEqual({})
  })
})
