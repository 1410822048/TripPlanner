import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import DeleteConfirm from './DeleteConfirm'

describe('DeleteConfirm', () => {
  it('keeps keyboard focus on the delete flow through both steps', () => {
    const onDelete = vi.fn()
    render(<DeleteConfirm noun="費用" onDelete={onDelete} />)
    // Mounting with the form must not steal focus from its first field.
    expect(document.activeElement).toBe(document.body)

    fireEvent.click(screen.getByRole('button', { name: '刪除費用' }))
    const cancel = screen.getByRole('button', { name: '取消', description: '確定要刪除費用嗎？' })
    expect(document.activeElement).toBe(cancel)

    fireEvent.click(cancel)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '刪除費用' }))
    expect(onDelete).not.toHaveBeenCalled()
  })
})
