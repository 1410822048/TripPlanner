import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import SplitsSection from './SplitsSection'
import type { TripMember } from '@/features/trips/types'

const members: TripMember[] = [
  { id: 'a', displayName: 'Alice', avatarLabel: 'A', color: '#000', bg: '#fff' },
  { id: 'b', displayName: 'Bob', avatarLabel: 'B', color: '#000', bg: '#fff' },
]

function renderSplits(mode: 'equal' | 'custom') {
  const onToggleIncluded = vi.fn()
  render(
    <SplitsSection
      error={undefined} mode={mode} members={members} included={new Set(['a'])} custom={{}}
      symbol="¥" currency="JPY" amountMinor={900} equalSplits={{ a: 900 }}
      customAmountOf={() => 0} customSum={0} customDiff={900}
      onSwitchMode={() => {}} onToggleIncluded={onToggleIncluded} onSetCustom={() => {}}
    />,
  )
  return onToggleIncluded
}

describe('SplitsSection', () => {
  it('names each checkbox after its member and toggles from anywhere on the row', () => {
    const onToggleIncluded = renderSplits('equal')
    expect(screen.getByRole('checkbox', { name: 'Alice', checked: true })).toBeTruthy()
    expect(screen.getByRole('checkbox', { name: 'Bob', checked: false })).toBeTruthy()
    fireEvent.click(screen.getByText('Bob'))
    expect(onToggleIncluded.mock.calls).toEqual([['b']])
  })

  it('says whose custom amount each input is', () => {
    renderSplits('custom')
    expect(screen.getByRole('textbox', { name: 'Alice 的分攤金額' })).toBeTruthy()
    expect(screen.getByRole('textbox', { name: 'Bob 的分攤金額' })).toBeTruthy()
  })
})
