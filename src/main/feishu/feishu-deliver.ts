import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { runtimeConversationHost } from '../external-conversations/external-conversation-runtime-host'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import type { FeishuHomeBindingStore } from './feishu-home-binding'
import type { FeishuInbox } from './feishu-inbox'
import type { FeishuMessage } from './feishu-message'
import type { FeishuHomeOutbox } from './feishu-home-outbox'
import { classifyFeishuHomeInbox } from './feishu-home-service'

type FeishuDeliveryDeps = {
  runtime: OrcaRuntimeService
  host: ReturnType<typeof runtimeConversationHost>
  homes: FeishuHomeBindingStore
  inbox: FeishuInbox
  conflict: (botId: string) => void
}

export async function drainFeishuInbox(
  deps: FeishuDeliveryDeps & {
    outbox: FeishuHomeOutbox
    allowed: ReadonlySet<string>
    active: () => boolean
  },
  botId: string,
  scope: string
): Promise<boolean> {
  let waiting = false
  for (const message of deps.inbox.pending(scope)) {
    if (!deps.active()) {
      return waiting
    }
    if (!deps.allowed.has(message.senderId)) {
      deps.inbox.delivered(scope, message)
      continue
    }
    const classification = classifyFeishuHomeInbox(deps.outbox, deps.inbox, scope, message)
    if (classification === 'handled') {
      continue
    }
    if (classification === 'wait') {
      waiting = true
      continue
    }
    await deliverFeishuMessage(deps, botId, scope, message)
  }
  return waiting
}

export async function deliverFeishuMessage(
  { runtime, host, homes, inbox, conflict }: FeishuDeliveryDeps,
  botId: string,
  scope: string,
  message: FeishuMessage
): Promise<void> {
  const seam = runtime.getExternalConversationSeam()
  const bot = runtime.bots.list().find((entry) => entry.id === botId)
  if (!seam || !bot || !runtime.bots.enabled()) {
    throw new Error('Bot is unavailable')
  }
  if (message.chatType === 'p2p' && homes.claim(botId, `feishu:${scope}`, message) !== 'bound') {
    inbox.delivered(scope, message)
    conflict(botId)
    return
  }
  const key = {
    source: 'feishu' as const,
    externalId: JSON.stringify([scope, message.tenantKey, message.chatId])
  }
  const deliveryId = JSON.stringify([message.tenantKey, message.messageId])
  const recorded = await seam.receipts.recorded(key, deliveryId)
  if (recorded) {
    if (recorded.outcome !== 'accepted') {
      throw new Error(`Feishu message delivery is uncertain: ${recorded.reason}`)
    }
    inbox.delivered(scope, message)
    return
  }
  const reply = { account: `feishu:${scope}` }
  const linked = seam.linkedChat(key, botId)
  const journal = getStructuredAgentSessionHost()?.deps.store.connectorReplies()
  const pending =
    linked && message.chatType === 'p2p'
      ? !journal ||
        (await journal.read(linked.sessionId, { unfilledOnly: true })).some(
          (row) =>
            row.conversation.source === key.source && row.conversation.externalId === key.externalId
        )
      : false
  const result =
    linked && (message.chatType !== 'p2p' || pending)
      ? await seam.send(host, key, deliveryId, { text: message.text, reply })
      : (
          await seam.start(host, key, deliveryId, {
            agent: bot.agent,
            target: { kind: message.chatType === 'p2p' ? 'bot-chat' : 'bot', botId },
            prompt: message.text,
            reply
          })
        ).initial
  if (result.outcome !== 'accepted') {
    throw new Error(`Feishu message was not admitted: ${result.outcome}`)
  }
  inbox.delivered(scope, message)
}
