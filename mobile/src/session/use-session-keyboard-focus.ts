import { useFocusEffect } from 'expo-router'
import { useCallback, type RefObject } from 'react'

// Keep the real editor as the IME target before the first key, never replay keydown as text.
export function useSessionKeyboardFocus(
  field: RefObject<{ focus(): void } | null>,
  session: string | null
): void {
  useFocusEffect(
    useCallback(() => {
      if (!session || typeof document === 'undefined') {
        return
      }
      const focus = (): void => {
        const target = field.current
        const active = document.activeElement
        if (
          document.documentElement.dataset.orcaKeyboard !== 'true' ||
          document.hidden ||
          !(target instanceof HTMLElement) ||
          !target.getClientRects().length ||
          target === active ||
          target.closest('[inert], [aria-hidden="true"], [aria-readonly="true"]') ||
          active?.matches('input, textarea, [contenteditable="true"], [role="textbox"]') ||
          document.querySelector('[aria-modal="true"], dialog[open]') ||
          window.getSelection()?.isCollapsed === false
        ) {
          return
        }
        target.focus({ preventScroll: true })
      }
      focus()
      window.addEventListener('orca-keyboard', focus)
      document.addEventListener('visibilitychange', focus)
      return () => {
        window.removeEventListener('orca-keyboard', focus)
        document.removeEventListener('visibilitychange', focus)
      }
    }, [field, session])
  )
}
