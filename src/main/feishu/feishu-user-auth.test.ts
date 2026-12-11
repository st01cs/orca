import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { _resetSecretStoreForTests } from '../../shared/secure-storage/secret-store'
import { FeishuUserAuth } from './feishu-user-auth'

const identity = { botId: 'bot', appId: 'app', tenantKey: 'tenant', openId: 'user' }
const token = (value: string) => ({
  code: 0,
  access_token: `access-${value}`,
  refresh_token: `refresh-${value}`,
  expires_in: 120,
  refresh_token_expires_in: 1000,
  scope: 'auth:user.id:read im:message im:message.send_as_user offline_access'
})
const response = (body: unknown) => new Response(JSON.stringify(body), { status: 200 })
const call =
  (request: (url: string, init?: RequestInit) => Promise<Response>): typeof fetch =>
  async (url, init) =>
    request(String(url), init)

afterEach(() => _resetSecretStoreForTests())

it('never reuses a rotated refresh token after uncertain completion and survives restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-feishu-refresh-'))
  try {
    let now = 1_000
    let refreshes = 0
    const path = join(dir, 'credentials.json')
    const secrets = {
      seal: async (text: string) => Buffer.from(text).toString('base64'),
      unseal: (text: string) => Buffer.from(text, 'base64').toString(),
      write: async (file: string, text: string) => writeFileSync(file, text)
    }
    const request = call(async (url, init) => {
      if (url.includes('device_authorization')) {
        return response({
          device_code: 'device-secret',
          user_code: 'display',
          verification_uri: 'https://accounts.feishu.cn/verify',
          expires_in: 240,
          interval: 5
        })
      }
      if (url.includes('user_info')) {
        return response({ code: 0, data: { open_id: 'user', tenant_key: 'tenant' } })
      }
      if (String(init?.body).includes('refresh_token')) {
        refreshes += 1
        throw new Error('connection lost')
      }
      return response(token('one'))
    })
    let auth = new FeishuUserAuth(path, { request, now: () => now, secrets })
    const prompt = await auth.beginDevice({ ...identity, appSecret: 'secret' })
    now += 5_000
    expect(await auth.pollDevice({ ...identity, appSecret: 'secret', flowId: prompt.flowId })).toBe(
      'connected'
    )
    now += 70_000
    expect(
      await Promise.all([
        auth.accessToken({ ...identity, appSecret: 'secret' }),
        auth.accessToken({ ...identity, appSecret: 'secret' })
      ])
    ).toEqual(['access-one', 'access-one'])
    expect(refreshes).toBe(1)
    auth = new FeishuUserAuth(path, { request, now: () => now, secrets })
    now += 60_000
    expect(await auth.accessToken({ ...identity, appSecret: 'secret' })).toBeNull()
    expect(refreshes).toBe(1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('refuses a cancelled authorization and binds a matching short-lived user grant', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-feishu-device-'))
  try {
    let now = 1000
    let user = 'intruder'
    let releaseInfo: (() => void) | undefined
    let blockInfo = false
    const gate = new Promise<void>((resolve) => {
      releaseInfo = resolve
    })
    const path = join(dir, 'credentials.json')
    const secrets = {
      seal: async (text: string) => Buffer.from(text).toString('base64'),
      unseal: (text: string) => Buffer.from(text, 'base64').toString(),
      write: async (file: string, text: string) => writeFileSync(file, text)
    }
    const request = call(async (url) => {
      if (url.includes('device_authorization')) {
        return response({
          device_code: 'device-secret',
          user_code: 'display',
          verification_uri: 'https://accounts.feishu.cn/verify',
          expires_in: 240,
          interval: 5
        })
      }
      if (url.includes('user_info')) {
        if (blockInfo) {
          await gate
        }
        return response({ code: 0, data: { open_id: user, tenant_key: 'tenant' } })
      }
      return response({
        access_token: 'access-one',
        expires_in: 120,
        scope: 'auth:user.id:read im:message im:message.send_as_user'
      })
    })
    const auth = new FeishuUserAuth(path, { request, now: () => now, secrets })
    let prompt = await auth.beginDevice({ ...identity, appSecret: 'secret' })
    expect(JSON.stringify(prompt)).not.toContain('device-secret')
    now += 5000
    await expect(
      auth.pollDevice({ ...identity, appSecret: 'secret', flowId: prompt.flowId })
    ).rejects.toThrow('bound to this Home')
    expect(await auth.status(identity)).toBe('disconnected')
    user = 'user'
    blockInfo = true
    prompt = await auth.beginDevice({ ...identity, appSecret: 'secret' })
    now += 5000
    const polling = auth.pollDevice({ ...identity, appSecret: 'secret', flowId: prompt.flowId })
    await new Promise((resolve) => setTimeout(resolve, 0))
    auth.cancelDevice(identity.botId, prompt.flowId)
    releaseInfo?.()
    expect(await polling).toBe('expired')
    expect(await auth.status(identity)).toBe('disconnected')
    blockInfo = false
    prompt = await auth.beginDevice({ ...identity, appSecret: 'secret' })
    now += 5000
    expect(await auth.pollDevice({ ...identity, appSecret: 'secret', flowId: prompt.flowId })).toBe(
      'connected'
    )
    expect(await auth.accessToken({ ...identity, appSecret: 'secret' })).toBe('access-one')
    now += 121000
    expect(await auth.status(identity)).toBe('disconnected')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
