import { useSessionKeyboardFocus } from '../../use-session-keyboard-focus'
import { useMemo, useRef } from 'react'
import { Text, View, type TextInputInstance } from 'react-native'
import { structuredAgentSessionComposerSnapshot } from '#shared/agent-session/options/permissions/agent-session-interaction-mode'
import { useThemedStyles } from '../../../theme/themed-styles'
import { stylesSheet } from '../mobile-native-chat-view-styles'
import { useMobileTranslation } from '../../../i18n/use-mobile-translation'
import { MobileNativeChatComposer } from './MobileNativeChatComposer'
import type { MobileNativeChatComposerProps } from './mobile-native-chat-composer-props'
import { useMobileNativeChatDraft } from './drafts/mobile-native-chat-draft-store'

/** The running session's options without its interaction mode while a switch to another agent is staged. */
function useMobileNativeChatDraftSessionOptions(
  sessionOptions: MobileNativeChatComposerProps['sessionOptions']
): MobileNativeChatComposerProps['sessionOptions'] {
  return useMemo(() => {
    if (!sessionOptions) {
      return sessionOptions
    }
    const { controller, harnessSwitch } = sessionOptions
    const snapshot = structuredAgentSessionComposerSnapshot(
      controller.snapshot,
      harnessSwitch?.pickedTargetSelection !== undefined
    )
    return snapshot === controller.snapshot
      ? sessionOptions
      : { ...sessionOptions, controller: { ...controller, snapshot } }
  }, [sessionOptions])
}

export function MobileNativeChatDraftComposer({
  hidden,
  draftKey,
  readOnly,
  ...props
}: Omit<MobileNativeChatComposerProps, 'value'> & {
  hidden: boolean
  draftKey: string | null
}): React.JSX.Element {
  const fallback = useRef<TextInputInstance>(null)
  const inputRef = props.inputRef ?? fallback
  useSessionKeyboardFocus(inputRef, hidden || readOnly ? null : props.sendSurfaceId)
  const t = useMobileTranslation()
  const styles = useThemedStyles(stylesSheet)
  const hint = readOnly
    ? t('session.nativeChatView.sendInRoom', 'Send messages in the group chat.')
    : props.placeholder
  const draft = useMobileNativeChatDraft(draftKey)
  const sessionOptions = useMobileNativeChatDraftSessionOptions(props.sessionOptions)
  return (
    <>
      {readOnly && draft ? (
        <View style={styles.inputLockStatusRow}>
          <Text style={styles.inputLockStatus}>{hint}</Text>
        </View>
      ) : null}
      <MobileNativeChatComposer
        {...props}
        inputRef={inputRef}
        sessionOptions={sessionOptions}
        value={draft}
        readOnly={readOnly}
        disabled={readOnly || props.disabled}
        placeholder={hint}
      />
    </>
  )
}
