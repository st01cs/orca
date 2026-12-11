import type { z } from 'zod'
import { Token } from './feishu-user-auth-schemas'
import type { FeishuUserIdentity, FeishuUserGrant } from './feishu-user-store'
const TOKEN_URL = 'https://accounts.feishu.cn/oauth/v3/token'
export class FeishuUserToken {
  constructor(
    private readonly request: typeof fetch,
    private readonly now: () => number
  ) {}
  async token(body: Record<string, string>): Promise<z.infer<typeof Token>> {
    const response = await this.request(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(body).toString(),
      signal: AbortSignal.timeout(15_000)
    })
    const parsed = Token.safeParse(await response.json().catch(() => null))
    if (!response.ok || !parsed.success) {
      throw new Error('Feishu authorization failed; check the application and permissions')
    }
    return parsed.data
  }

  toGrant(identity: FeishuUserIdentity, token: z.infer<typeof Token>): FeishuUserGrant {
    const now = this.now()
    return {
      ...identity,
      accessToken: token.access_token,
      ...(token.refresh_token ? { refreshToken: token.refresh_token } : {}),
      expiresAt: now + token.expires_in * 1000,
      ...(token.refresh_token && token.refresh_token_expires_in
        ? { refreshExpiresAt: now + token.refresh_token_expires_in * 1000 }
        : {}),
      refreshState: 'ready'
    }
  }
}
