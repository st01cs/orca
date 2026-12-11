import { join } from 'node:path'
import { getProfileUserDataPath } from '../orca-profiles/profile-storage-paths'
import type { FeishuBindings } from './feishu-bindings'
import type { FeishuHomeBindingStore } from './feishu-home-binding'
import { FeishuUserAuth } from './feishu-user-auth'

export class FeishuAuthController {
  private readonly auth = new FeishuUserAuth(
    join(getProfileUserDataPath(), 'feishu-user-auth.json')
  )

  constructor(
    private readonly bindings: FeishuBindings,
    private readonly homes: FeishuHomeBindingStore,
    private readonly wake: (botId: string) => void
  ) {}

  private async context(botId: string) {
    const binding = (await this.bindings.list()).find((item) => item.botId === botId)
    const home = this.homes.get(botId)
    if (
      !binding ||
      !home ||
      home.account !== `feishu:${JSON.stringify([botId, binding.appId])}` ||
      !binding.allowedSenderIds.includes(home.senderId)
    ) {
      throw new Error('A permitted Feishu private chat must be bound first')
    }
    return {
      botId,
      appId: binding.appId,
      tenantKey: home.tenantKey,
      openId: home.senderId,
      binding
    }
  }

  async status(botId: string): Promise<'ready' | 'unbound'> {
    try {
      const { binding: _binding, ...identity } = await this.context(botId)
      return (await this.auth.status(identity)) === 'connected' ? 'ready' : 'unbound'
    } catch {
      return 'unbound'
    }
  }

  async begin(botId: string) {
    const { binding, ...identity } = await this.context(botId)
    return this.auth.beginDevice({ ...identity, appSecret: this.bindings.secret(binding) })
  }

  async wait(botId: string, flowId: string) {
    const { binding, ...identity } = await this.context(botId)
    const state = await this.auth.pollDevice({
      ...identity,
      appSecret: this.bindings.secret(binding),
      flowId
    })
    if (state === 'connected') {
      this.wake(botId)
    }
    return { state }
  }

  cancel(botId: string, flowId: string): void {
    this.auth.cancelDevice(botId, flowId)
  }

  async remove(botId: string): Promise<void> {
    await this.auth.remove(botId)
  }

  async accessToken(botId: string, tenantKey: string, openId: string): Promise<string> {
    const { binding, ...identity } = await this.context(botId)
    if (identity.tenantKey !== tenantKey || identity.openId !== openId) {
      throw new Error('Feishu user authorization no longer matches the bound chat')
    }
    const token = await this.auth.accessToken({
      ...identity,
      appSecret: this.bindings.secret(binding)
    })
    if (!token) {
      throw new Error('Feishu user authorization is required')
    }
    return token
  }
}
