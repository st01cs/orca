import { randomBytes } from 'node:crypto'
import type { z } from 'zod'
import { Token, User, parseFeishuDevice } from './feishu-user-auth-schemas'
import { FeishuUserToken } from './feishu-user-token'
import {
  FeishuUserIdentitySchema as Identity,
  FeishuUserStore,
  defaultFeishuUserSecrets,
  type FeishuUserIdentity,
  type FeishuUserSecrets
} from './feishu-user-store'
export type { FeishuUserIdentity } from './feishu-user-store'

const TOKEN_URL = 'https://accounts.feishu.cn/oauth/v3/token'
const DEVICE_URL = 'https://accounts.feishu.cn/oauth/v1/device_authorization'
const USER_INFO_URL = 'https://open.feishu.cn/open-apis/authen/v1/user_info'
const REFRESH_AHEAD_MS = 60_000
const REQUIRED_SCOPES = [
  'auth:user.id:read',
  'im:message',
  'im:message.send_as_user',
  'offline_access'
]

type DevicePending = {
  identity: FeishuUserIdentity
  expiresAt: number
  flowId: string
  deviceCode: string
  intervalMs: number
  lastPollAt: number
  polling: boolean
}
type Deps = {
  request: typeof fetch
  now: () => number
  secrets: FeishuUserSecrets
}
const defaultDeps: Deps = {
  request: fetch,
  now: Date.now,
  secrets: defaultFeishuUserSecrets
}

function sameIdentity(a: FeishuUserIdentity, b: FeishuUserIdentity): boolean {
  return (
    a.botId === b.botId &&
    a.appId === b.appId &&
    a.tenantKey === b.tenantKey &&
    a.openId === b.openId
  )
}

/** User grants are encrypted on the execution host and bound to one verified Feishu identity. */
export class FeishuUserAuth {
  private readonly device = new Map<string, DevicePending>()
  private readonly deviceStarts = new Map<string, string>()
  private readonly operations = new Map<string, Promise<unknown>>()
  private readonly deps: Deps
  private readonly store: FeishuUserStore
  private readonly tokens: FeishuUserToken

  constructor(path: string, deps: Partial<Deps> = {}) {
    this.deps = { ...defaultDeps, ...deps }
    this.store = new FeishuUserStore(path, this.deps.secrets)
    this.tokens = new FeishuUserToken(this.deps.request, this.deps.now)
  }

  async beginDevice(input: FeishuUserIdentity & { appSecret: string }): Promise<{
    flowId: string
    verificationUri: string
    userCode: string
    expiresAt: number
    intervalMs: number
  }> {
    const identity = Identity.parse(input)
    const flowId = randomBytes(24).toString('base64url')
    this.deviceStarts.set(identity.botId, flowId)
    this.device.delete(identity.botId)
    await this.serial(identity.botId, async () => {})
    const response = await this.deps.request(DEVICE_URL, {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from(`${identity.appId}:${input.appSecret}`).toString('base64')}`,
        'content-type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams({
        client_id: identity.appId,
        scope: REQUIRED_SCOPES.join(' ')
      }).toString(),
      signal: AbortSignal.timeout(15_000)
    })
    const { data, uri } = await parseFeishuDevice(response)
    if (this.deviceStarts.get(identity.botId) !== flowId) {
      throw new Error('Feishu device authorization was cancelled')
    }
    const intervalMs = Math.max(1, data.interval ?? 5) * 1000
    const expiresAt = this.deps.now() + data.expires_in * 1000
    this.device.set(identity.botId, {
      identity,
      expiresAt,
      flowId,
      deviceCode: data.device_code,
      intervalMs,
      lastPollAt: this.deps.now(),
      polling: false
    })
    return {
      flowId,
      verificationUri: uri.toString(),
      userCode: data.user_code,
      expiresAt,
      intervalMs
    }
  }

  async pollDevice(
    input: FeishuUserIdentity & { appSecret: string; flowId: string }
  ): Promise<'pending' | 'connected' | 'expired' | 'denied'> {
    const identity = Identity.parse(input)
    const flow = this.device.get(identity.botId)
    if (!flow || flow.flowId !== input.flowId || !sameIdentity(flow.identity, identity)) {
      return 'expired'
    }
    if (this.deps.now() >= flow.expiresAt) {
      this.device.delete(identity.botId)
      return 'expired'
    }
    if (flow.polling || this.deps.now() - flow.lastPollAt < flow.intervalMs) {
      return 'pending'
    }
    flow.lastPollAt = this.deps.now()
    flow.polling = true
    try {
      const response = await this.deps.request(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: flow.deviceCode,
          client_id: identity.appId,
          client_secret: input.appSecret
        }).toString(),
        signal: AbortSignal.timeout(15_000)
      })
      const body: unknown = await response.json().catch(() => null)
      if (this.device.get(identity.botId) !== flow || this.deps.now() >= flow.expiresAt) {
        return 'expired'
      }
      if (response.status === 400 && body && typeof body === 'object' && 'error' in body) {
        const error = String(body.error)
        if (error === 'authorization_pending') {
          return 'pending'
        }
        if (error === 'slow_down') {
          flow.intervalMs += 5000
          return 'pending'
        }
        if (error === 'access_denied') {
          this.device.delete(identity.botId)
          return 'denied'
        }
        if (error === 'expired_token' || error === 'invalid_grant') {
          this.device.delete(identity.botId)
          return 'expired'
        }
      }
      const token = Token.safeParse(body)
      if (!response.ok || !token.success) {
        throw new Error('Feishu device token request failed')
      }
      if (
        (token.data.token_type && token.data.token_type.toLowerCase() !== 'bearer') ||
        (token.data.scope &&
          REQUIRED_SCOPES.filter((scope) => scope !== 'offline_access').some(
            (scope) => !token.data.scope?.split(' ').includes(scope)
          ))
      ) {
        throw new Error('Feishu authorization does not include required permissions')
      }
      const info = await this.deps.request(USER_INFO_URL, {
        headers: { Authorization: `Bearer ${token.data.access_token}` },
        signal: AbortSignal.timeout(15_000)
      })
      const user = User.safeParse(await info.json().catch(() => null))
      if (
        !info.ok ||
        !user.success ||
        user.data.data.open_id !== identity.openId ||
        user.data.data.tenant_key !== identity.tenantKey
      ) {
        throw new Error('Feishu authorization must use the user bound to this Home')
      }
      if (this.device.get(identity.botId) !== flow || this.deps.now() >= flow.expiresAt) {
        return 'expired'
      }
      if (this.device.get(identity.botId) !== flow) {
        return 'expired'
      }
      const saved = await this.serial(identity.botId, async () => {
        if (this.device.get(identity.botId) === flow) {
          const previous = await this.store.read(identity.botId)
          if (this.device.get(identity.botId) !== flow) {
            return false
          }
          await this.store.save(identity.botId, this.tokens.toGrant(identity, token.data))
          if (this.device.get(identity.botId) !== flow) {
            await this.store.save(identity.botId, previous)
            return false
          }
          return true
        }
        return false
      })
      if (!saved || this.device.get(identity.botId) !== flow) {
        return 'expired'
      }
      this.device.delete(identity.botId)
      return 'connected'
    } finally {
      flow.polling = false
    }
  }

  cancelDevice(botId: string, flowId: string): void {
    if (this.deviceStarts.get(botId) === flowId) {
      this.deviceStarts.delete(botId)
    }
    const current = this.device.get(botId)
    if (current?.flowId === flowId) {
      this.device.delete(botId)
    }
  }

  async status(identity: FeishuUserIdentity): Promise<'connected' | 'disconnected'> {
    const grant = await this.store.read(identity.botId)
    return grant &&
      sameIdentity(grant, identity) &&
      ((grant.refreshToken &&
        grant.refreshState === 'ready' &&
        (grant.refreshExpiresAt ?? 0) > this.deps.now()) ||
        grant.expiresAt > this.deps.now())
      ? 'connected'
      : 'disconnected'
  }

  async accessToken(input: FeishuUserIdentity & { appSecret: string }): Promise<string | null> {
    const identity = Identity.parse(input)
    return this.serial(identity.botId, async () => {
      const grant = await this.store.read(identity.botId)
      if (!grant || !sameIdentity(grant, identity)) {
        return null
      }
      const now = this.deps.now()
      if (grant.expiresAt - now > REFRESH_AHEAD_MS) {
        return grant.accessToken
      }
      if (
        !grant.refreshToken ||
        grant.refreshState !== 'ready' ||
        (grant.refreshExpiresAt ?? 0) <= now
      ) {
        return grant.expiresAt > now ? grant.accessToken : null
      }
      await this.store.save(identity.botId, { ...grant, refreshState: 'uncertain' })
      let token: z.infer<typeof Token>
      try {
        token = await this.tokens.token({
          grant_type: 'refresh_token',
          client_id: identity.appId,
          client_secret: input.appSecret,
          refresh_token: grant.refreshToken
        })
      } catch {
        return grant.expiresAt > this.deps.now() ? grant.accessToken : null
      }
      const next = this.tokens.toGrant(identity, token)
      await this.store.save(identity.botId, next)
      return next.accessToken
    })
  }

  async remove(botId: string): Promise<void> {
    this.device.delete(botId)
    this.deviceStarts.delete(botId)
    await this.serial(botId, async () => this.store.save(botId, null))
  }

  private async serial<T>(botId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.operations.get(botId) ?? Promise.resolve()
    const run = previous.catch(() => {}).then(task)
    this.operations.set(botId, run)
    try {
      return await run
    } finally {
      if (this.operations.get(botId) === run) {
        this.operations.delete(botId)
      }
    }
  }
}
