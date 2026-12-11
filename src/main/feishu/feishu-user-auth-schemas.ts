import { z } from 'zod'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
export const Token = lazyZodSchema(() =>
  z.object({
    code: z.literal(0).optional(),
    access_token: z.string().min(1),
    refresh_token: z.string().min(1).optional(),
    expires_in: z.number().positive(),
    refresh_token_expires_in: z.number().positive().optional(),
    scope: z.string().optional(),
    token_type: z.string().optional()
  })
)
export const User = lazyZodSchema(() =>
  z.object({
    code: z.literal(0),
    data: z.object({ open_id: z.string().min(1), tenant_key: z.string().min(1) })
  })
)

export async function parseFeishuDevice(response: Response) {
  const parsed = z
    .object({
      device_code: z.string().min(1),
      user_code: z.string().min(1),
      verification_uri: z.string().url(),
      verification_uri_complete: z.string().url().optional(),
      expires_in: z.number().positive(),
      interval: z.number().positive().optional()
    })
    .safeParse(await response.json().catch(() => null))
  if (!response.ok || !parsed.success) {
    throw new Error('Feishu device authorization failed')
  }
  const uri = new URL(parsed.data.verification_uri_complete ?? parsed.data.verification_uri)
  if (
    uri.protocol !== 'https:' ||
    !['accounts.feishu.cn', 'open.feishu.cn'].includes(uri.hostname) ||
    uri.username ||
    uri.password ||
    uri.port ||
    uri.hash
  ) {
    throw new Error('Invalid Feishu device authorization URL')
  }
  return { data: parsed.data, uri }
}
