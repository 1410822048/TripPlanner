// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import type { ReactElement } from 'react'

const h = vi.hoisted(() => ({ resolvers: [] as Array<(f: File) => void> }))
vi.mock('@/utils/image', () => ({
  cropImage: vi.fn(() => new Promise<File>(r => { h.resolvers.push(r) })),
}))
vi.mock('./useBlobUrl', () => ({ useBlobUrl: (f: File | null) => (f ? 'blob:x' : null) }))
vi.mock('@/components/ui/ImageCropDialog', () => ({ default: () => null }))

import { useImageCropFlow } from './useImageCropFlow'

type DialogProps = { onConfirm: (a: unknown) => Promise<void>; onCancel: () => void }
const img = (name: string) => new File(['x'], name, { type: 'image/png' })
const area = { x: 0, y: 0, width: 1, height: 1 }

beforeEach(() => { h.resolvers = [] })

function setup() {
  const onCropped = vi.fn()
  const hook = renderHook(() => useImageCropFlow(onCropped))
  const dialog = () => (hook.result.current.dialog as ReactElement<DialogProps>).props
  return { onCropped, hook, dialog }
}

describe('useImageCropFlow', () => {
  it('a double confirm crops and delivers once', async () => {
    const { onCropped, hook, dialog } = setup()
    act(() => hook.result.current.intercept(img('a.png')))
    const { onConfirm } = dialog()
    let p1!: Promise<void>, p2!: Promise<void>
    act(() => { p1 = onConfirm(area); p2 = onConfirm(area) })
    expect(h.resolvers).toHaveLength(1)
    await act(async () => { h.resolvers[0]!(img('out.png')); await p1; await p2 })
    expect(onCropped).toHaveBeenCalledTimes(1)
  })

  it('a crop finishing after the user picked a newer file is dropped', async () => {
    const { onCropped, hook, dialog } = setup()
    act(() => hook.result.current.intercept(img('a.png')))
    let p!: Promise<void>
    act(() => { p = dialog().onConfirm(area) })
    act(() => hook.result.current.intercept(img('b.png')))
    await act(async () => { h.resolvers[0]!(img('stale.png')); await p })
    expect(onCropped).not.toHaveBeenCalled()
    expect(hook.result.current.dialog).not.toBeNull()
  })
})
