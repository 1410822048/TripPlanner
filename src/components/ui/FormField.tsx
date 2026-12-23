// src/components/ui/FormField.tsx
// 表單欄位（label + child input + error message）
import { cloneElement, isValidElement, useId } from 'react'

/** FormField 交給單一輸入元件的屬性：標題成為它的名稱，點標題也會到它。 */
export interface FieldProps {
  id?: string
  'aria-labelledby'?: string
}

interface FormFieldProps {
  label: string
  error?: string
  required?: boolean
  children: React.ReactNode
  /** 輸入框外面還包了一層（例如左側圖示）時，填輸入框的 id。 */
  htmlFor?: string
  /** flex-basis（套在整個 field wrapper） */
  className?: string
}

export default function FormField({ label, error, required, children, htmlFor, className }: FormFieldProps) {
  const id = useId()
  const labelId = `${id}-label`
  // 受控輸入（input、textarea、各種 picker）都有 value，標題直接綁到它；
  // 其他內容（選項按鈕、附件、唯讀資料）整塊成為以標題命名的 group。
  const input = isValidElement<FieldProps>(children) && 'value' in children.props ? children : null
  const inputId = input ? id : htmlFor

  return (
    <div
      role={inputId ? undefined : 'group'}
      aria-labelledby={inputId ? undefined : labelId}
      className={`flex flex-col gap-1.5 min-w-0 ${className ?? ''}`}
    >
      <label
        id={labelId}
        htmlFor={inputId}
        // self-start：只有文字可點；手機上點旁邊空白是要收鍵盤，不是開選擇器。
        className={[
          'self-start text-[11px] font-semibold uppercase tracking-[0.08em]',
          error ? 'text-danger' : 'text-muted',
        ].join(' ')}
      >
        {label}
        {required && <span className="text-danger ml-[3px]">*</span>}
      </label>
      {input ? cloneElement(input, { id, 'aria-labelledby': labelId }) : children}
      {error && <span className="text-[11px] text-danger">{error}</span>}
    </div>
  )
}
