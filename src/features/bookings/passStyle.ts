import type { Booking } from '@/types'

export interface BookingPassTone {
  from: string
  to: string
  ink: string
}

export const BOOKING_PASS_TONE: Record<Booking['type'], BookingPassTone> = {
  flight: { from: '#2F7263', to: '#398373', ink: '#FFFFFF' },
  hotel:  { from: '#D3A94E', to: '#F1D38A', ink: '#1F2A2E' },
  train:  { from: '#3F617C', to: '#4D7595', ink: '#FFFFFF' },
  bus:    { from: '#8E9C72', to: '#B8C58D', ink: '#1F2A2E' },
  other:  { from: '#67597F', to: '#7E6F9B', ink: '#FFFFFF' },
}
