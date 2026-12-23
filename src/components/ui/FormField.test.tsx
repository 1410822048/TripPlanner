import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, test, vi } from 'vitest'
import FormField from './FormField'
import CurrencyPicker from './CurrencyPicker'
import { DatePicker, TimePicker } from './pickers'

const noop = () => undefined

describe('FormField', () => {
  test('the title names the input it wraps', () => {
    render(
      <FormField label="標題" required>
        <input value="" onChange={noop} placeholder="例：壽司大" />
      </FormField>,
    )
    expect(screen.getByRole('textbox', { name: /^標題/ })).toBe(screen.getByPlaceholderText('例：壽司大'))
    expect(screen.queryByRole('group')).toBeNull()
  })

  test('htmlFor reaches an input that sits inside another element', () => {
    render(
      <FormField label="目的地" htmlFor="dest">
        <div><input id="dest" value="" onChange={noop} /></div>
      </FormField>,
    )
    expect(screen.getByRole('textbox', { name: '目的地' })).toBeTruthy()
    expect(screen.queryByRole('group')).toBeNull()
  })

  test('pickers announce the title and the current value, and open from the title', () => {
    render(
      <>
        <FormField label="開始日"><DatePicker value="2026-12-23" onChange={noop} /></FormField>
        <FormField label="時刻"><TimePicker value="14:18" onChange={noop} /></FormField>
        <FormField label="幣別"><CurrencyPicker value="JPY" onChange={noop} /></FormField>
      </>,
    )
    expect(screen.getByRole('button', { name: '時刻 14:18' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '幣別 ¥ 日圓 (JPY)' })).toBeTruthy()
    const date = screen.getByRole('button', { name: '開始日 2026/12/23' })

    fireEvent.click(screen.getByText('開始日'))
    expect(screen.getByRole('dialog', { name: '選擇日期' })).toBeTruthy()
    expect(document.activeElement).toBe(date)
  })

  test('content that is not one input becomes a group with the title as its name', () => {
    render(<FormField label="分類"><div><button type="button">餐飲</button></div></FormField>)
    expect(within(screen.getByRole('group', { name: '分類' })).getByRole('button', { name: '餐飲' })).toBeTruthy()
  })
})

describe('date and time clear button', () => {
  test('is offered only when the field is clearable', () => {
    render(<><DatePicker value="2026-12-23" onChange={noop} /><TimePicker value="14:18" onChange={noop} /></>)
    expect(screen.queryByRole('button', { name: /清除/ })).toBeNull()
  })

  test('clears the value without opening the picker and keeps the focus on the field', () => {
    const onDate = vi.fn()
    const onTime = vi.fn()
    render(<><DatePicker clearable value="2026-12-23" onChange={onDate} /><TimePicker clearable value="14:18" onChange={onTime} /></>)
    fireEvent.click(screen.getByRole('button', { name: '清除日期' }))
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '2026/12/23' }))
    fireEvent.click(screen.getByRole('button', { name: '清除時間' }))
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '14:18' }))
    expect(onDate.mock.calls).toEqual([['']])
    expect(onTime.mock.calls).toEqual([['']])
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
