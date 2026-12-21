import type { KeyboardEventHandler, ReactNode } from 'react'
import { Button } from './Button.tsx'
import { Modal } from './Modal.tsx'
import css from './EditorDialog.module.css'

export interface EditorDialogProps {
  open: boolean
  title: string
  closeLabel: string
  cancelLabel: string
  saveLabel: string
  editorLabel: string
  value: string
  className: string | undefined
  saveDisabled?: boolean
  cancelDisabled?: boolean
  onClose: () => void
  onChange: (value: string) => void
  onSave: () => void
  children?: ReactNode
}

/**
 * Multiline modal editor with an IME-safe save chord and an explicit footer.
 * @param props.open - whether the editor is visible.
 * @param props.title - localized dialog and textarea label.
 * @param props.closeLabel - localized close-button label.
 * @param props.cancelLabel - localized cancel-button label.
 * @param props.saveLabel - localized save-button label.
 * @param props.editorLabel - localized accessible textarea label.
 * @param props.value - current draft.
 * @param props.className - dialog sizing and overflow class.
 * @param props.saveDisabled - whether saving is unavailable.
 * @param props.cancelDisabled - whether cancellation is unavailable.
 * @param props.onClose - Escape, mask, close, or cancel action.
 * @param props.onChange - receives the edited text.
 * @param props.onSave - Ctrl/Cmd+Enter or save-button action.
 * @param props.children - editor-adjacent content such as read-only attachments or errors.
 * @returns the modal editor.
 */
export function EditorDialog({
  open, title, closeLabel, cancelLabel, saveLabel, editorLabel, value, className,
  saveDisabled = false, cancelDisabled = false, onClose, onChange, onSave, children,
}: EditorDialogProps) {
  const onKeyDown: KeyboardEventHandler<HTMLTextAreaElement> = (event) => {
    // Some WebViews report IME composition only through the legacy keyCode signal.
    const composing = event.nativeEvent.isComposing
      || Reflect.get(event.nativeEvent, 'keyCode') === 229
    if (composing) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onClose()
      return
    }
    if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey) || event.shiftKey) return
    event.preventDefault()
    if (!saveDisabled) onSave()
  }
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      closeLabel={closeLabel}
      className={className}
      footer={(
        <>
          <Button variant="ghost" aria-label={cancelLabel} disabled={cancelDisabled} onClick={onClose}>{cancelLabel}</Button>
          <Button variant="primary" aria-label={saveLabel} disabled={saveDisabled} onClick={onSave}>{saveLabel}</Button>
        </>
      )}
    >
      <>
        <textarea
          autoFocus
          rows={8}
          className={css.editor}
          aria-label={editorLabel}
          value={value}
          onChange={(event) => { onChange(event.currentTarget.value) }}
          onKeyDown={onKeyDown}
        />
        {children}
      </>
    </Modal>
  )
}
