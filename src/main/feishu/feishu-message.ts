import { z } from 'zod'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'

const Event = lazyZodSchema(() =>
  z.object({
    tenant_key: z.string().min(1),
    sender: z.object({
      sender_type: z.literal('user'),
      sender_id: z.object({ open_id: z.string().min(1) })
    }),
    message: z.object({
      message_id: z.string().min(1),
      chat_id: z.string().min(1),
      chat_type: z.enum(['p2p', 'group']),
      message_type: z.literal('text'),
      content: z.string(),
      mentions: z
        .array(z.object({ key: z.string(), id: z.object({ open_id: z.string().optional() }) }))
        .optional()
    })
  })
)

const Text = lazyZodSchema(() => z.object({ text: z.string() }))

export type FeishuMessage = {
  tenantKey: string
  messageId: string
  chatId: string
  chatType?: 'p2p' | 'group'
  senderId: string
  text: string
}

export function parseFeishuMessage(
  raw: unknown,
  allowedSenderIds: ReadonlySet<string>,
  botOpenId: string
): FeishuMessage | null {
  const result = Event.safeParse(raw)
  if (!result.success) {
    return null
  }
  const { tenant_key: tenantKey, sender, message } = result.data
  const senderId = sender.sender_id.open_id
  if (!allowedSenderIds.has(senderId)) {
    return null
  }
  const mention = message.mentions?.find((entry) => entry.id.open_id === botOpenId)
  if (message.chat_type === 'group' && !mention) {
    return null
  }
  let content: unknown
  try {
    content = JSON.parse(message.content)
  } catch {
    return null
  }
  const parsed = Text.safeParse(content)
  if (!parsed.success) {
    return null
  }
  const text = (mention ? parsed.data.text.replaceAll(mention.key, '') : parsed.data.text).trim()
  if (!text) {
    return null
  }
  return {
    tenantKey,
    messageId: message.message_id,
    chatId: message.chat_id,
    chatType: message.chat_type,
    senderId,
    text
  }
}
