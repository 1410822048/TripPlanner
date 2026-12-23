import { describe, it, expect } from 'vitest'
import type { Booking } from '@/types'
import { bookingPassTheme } from './bookingPassTheme'

function booking(overrides: Partial<Booking>): Booking {
  const now = {} as Booking['createdAt']
  return {
    id: 'b1',
    tripId: 't1',
    type: 'flight',
    title: 'NH802',
    provider: undefined,
    origin: 'TPE',
    destination: 'NRT',
    checkIn: '2026-05-01T07:30',
    checkOut: undefined,
    address: undefined,
    confirmationCode: undefined,
    note: undefined,
    memberIds: [],
    createdBy: 'u1',
    updatedBy: 'u1',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

describe('bookingPassTheme', () => {
  it('lets OTA platform brands override type fallback for flight bookings', () => {
    const theme = bookingPassTheme(booking({ type: 'flight', provider: 'Trip.com' }))
    expect(theme.brand?.label).toBe('Trip')
    expect(theme.accent).toBe('#287DFC')
  })

  it('falls back to the type-specific brand when no platform matches', () => {
    const theme = bookingPassTheme(booking({ type: 'flight', provider: 'ANA' }))
    expect(theme.brand?.label).toBe('ANA')
    expect(theme.accent).toBe('#13448F')
  })
})
