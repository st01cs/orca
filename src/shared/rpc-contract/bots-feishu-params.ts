import { z } from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'

export const BotFeishuId = lazyZodSchema(() => z.object({ botId: z.string().min(1) }))
export const BotFeishuAuthFlow = lazyZodSchema(() =>
  BotFeishuId.extend({ flowId: z.string().min(1).max(200) })
)
export const BotFeishuSave = lazyZodSchema(() =>
  BotFeishuId.extend({
    appId: z
      .string()
      .trim()
      .regex(/^cli_[0-9a-fA-F]{16}$/),
    appSecret: z.string().min(1).max(1000).optional(),
    allowedSenderIds: z.array(z.string().trim().min(1).max(200)).max(1000)
  })
)
