// @vitest-environment jsdom
import { renderHook } from '@testing-library/react'
import { expect, it } from 'vitest'
import { useExpenseItems } from './useExpenseItems'

it('opens a saved receipt with each line\'s people in their saved order', () => {
  // ¥7 at 1:20:20 is [0, 3, 4]; sorted by the form's member order it would be
  // [0, 4, 3], so an unchanged save would charge someone else.
  const line = {
    id: 'i1', name: '茶', amountMinor: 7,
    allocations: [{ memberId: 'a', shares: 1 }, { memberId: 'b', shares: 20 }, { memberId: 'c', shares: 20 }],
  }
  const { result } = renderHook(() => useExpenseItems([line], 'JPY', ['b', 'c', 'a']))
  expect(result.current.items[0]!.allocations).toEqual(line.allocations)
})
