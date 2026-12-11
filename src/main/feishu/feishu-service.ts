import { join } from 'node:path'
import { getProfileUserDataPath } from '../orca-profiles/profile-storage-paths'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { runtimeConversationHost } from '../external-conversations/external-conversation-runtime-host'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { FeishuBindings, type FeishuBinding } from './feishu-bindings'
import { FeishuInbox } from './feishu-inbox'
import { FeishuReplies } from './feishu-replies'
import { FeishuHomeBindingStore } from './feishu-home-binding'
import type { FeishuHomeMirror } from './feishu-home-mirror'
import { createFeishuHomeMirror, drainFeishuHome } from './feishu-home-service'
import { FeishuHomeOutbox } from './feishu-home-outbox'
import type { AdmittedMessage } from '../native-chat/agent-session-wire/host/structured-agent-session-host-types'
import { FEISHU_APP_ID, FeishuTransport, resolveFeishuBotOpenId } from './feishu-transport'
import { drainFeishuInbox } from './feishu-deliver'
import { FeishuAuthController } from './feishu-auth-controller'

type BindingInput = { botId: string; appId: string; appSecret?: string; allowedSenderIds: string[] }

type Connection = {
  transport: FeishuTransport
  busy: Promise<void>
  scope: string
  allowed: ReadonlySet<string>
  error?: string
  homeConflict?: boolean
}

export class FeishuService {
  private readonly bindings = new FeishuBindings(
    join(getProfileUserDataPath(), 'feishu-bindings.json')
  )
  private readonly connections = new Map<string, Connection>()
  private readonly changes = new Map<string, Promise<void>>()
  private readonly db: ReturnType<OrcaRuntimeService['getOrchestrationDb']>
  private readonly inbox: FeishuInbox
  private readonly replies: FeishuReplies
  private readonly homes: FeishuHomeBindingStore
  readonly userAuth: FeishuAuthController
  private readonly homeOutbox: FeishuHomeOutbox
  private readonly mirror: FeishuHomeMirror
  private readonly host: ReturnType<typeof runtimeConversationHost>
  private readonly releaseWatch: () => void
  private readonly releaseHomeWatch: () => void
  private readonly timer: ReturnType<typeof setInterval>

  constructor(private readonly runtime: OrcaRuntimeService) {
    this.db = runtime.getOrchestrationDb()
    this.inbox = new FeishuInbox(this.db.db)
    this.replies = new FeishuReplies(this.db.db)
    this.homes = new FeishuHomeBindingStore(this.db.db)
    this.userAuth = new FeishuAuthController(this.bindings, this.homes, (botId) => this.wake(botId))
    this.homeOutbox = new FeishuHomeOutbox(this.db.db)
    this.host = runtimeConversationHost(runtime)
    const home = createFeishuHomeMirror(
      this.db.db,
      this.host,
      { runtime, homes: this.homes, connections: this.connections },
      (botId) => this.wake(botId)
    )
    this.mirror = home.mirror
    this.releaseHomeWatch = home.release
    const seam = runtime.getExternalConversationSeam()
    if (!seam) {
      throw new Error('External conversations are unavailable')
    }
    this.releaseWatch = seam.watch(this.host, (event) => {
      if (event.kind !== 'snapshot' && event.conversation.source === 'feishu') {
        this.wakeAll()
      }
    })
    this.timer = setInterval(() => this.wakeAll(), 5000)
    this.timer.unref()
    this.db.onClose(() => this.stop())
  }

  async restore(): Promise<void> {
    for (const binding of await this.bindings.list()) {
      try {
        await this.connect(binding)
      } catch {
        const connection = this.connections.get(binding.botId)
        if (connection) {
          connection.error = 'Could not connect to Feishu.'
        }
      }
    }
  }

  async status(botId: string) {
    const binding = (await this.bindings.list()).find((entry) => entry.botId === botId)
    if (!binding) {
      return { state: 'stopped' as const }
    }
    const connection = this.connections.get(botId)
    const account = `feishu:${JSON.stringify([botId, binding.appId])}`
    const uncertain = this.replies.hasUncertain(account) || this.homeOutbox.hasUncertain(account)
    const state = connection?.transport.status() ?? 'stopped'
    return {
      state,
      appId: binding.appId,
      botOpenId: binding.botOpenId,
      allowedSenderIds: binding.allowedSenderIds,
      userAuth: await this.userAuth.status(botId),
      uncertain,
      ...(connection?.homeConflict
        ? {
            error:
              'This Home is already bound to another Feishu private chat, or its previous binding is ambiguous.'
          }
        : connection?.error
          ? { error: connection.error }
          : state === 'failed'
            ? { error: 'Could not connect to Feishu. Check the app credentials and configuration.' }
            : uncertain
              ? { error: 'A reply may not have been delivered and requires review.' }
              : {})
    }
  }

  save(input: BindingInput): Promise<void> {
    return this.change(input.botId, () => this.saveBinding(input))
  }

  private async saveBinding(input: BindingInput): Promise<void> {
    if (
      !this.runtime.bots.enabled() ||
      !this.runtime.bots.list().some((bot) => bot.id === input.botId)
    ) {
      throw new Error('Bot not found')
    }
    if (!FEISHU_APP_ID.test(input.appId)) {
      throw new Error('Invalid Feishu app ID')
    }
    const prior = (await this.bindings.list()).find((entry) => entry.botId === input.botId)
    const appSecret =
      input.appSecret ?? (prior?.appId === input.appId ? this.bindings.secret(prior) : null)
    if (!appSecret) {
      throw new Error('App secret is required')
    }
    const botOpenId =
      input.appSecret || !prior
        ? await resolveFeishuBotOpenId(input.appId, appSecret)
        : prior.botOpenId
    await this.disconnect(input.botId)
    try {
      await this.bindings.save({ ...input, appSecret, botOpenId })
    } catch (error) {
      const saved = (await this.bindings.list()).find((entry) => entry.botId === input.botId)
      if (saved) {
        await this.connect(saved).catch(() => {})
      }
      throw error
    }
    const binding = (await this.bindings.list()).find((entry) => entry.botId === input.botId)
    if (!binding) {
      throw new Error('Feishu binding was not saved')
    }
    await this.connect(binding)
  }

  remove(botId: string): Promise<void> {
    return this.change(botId, async () => {
      await this.disconnect(botId)
      try {
        await this.bindings.remove(botId)
      } catch (error) {
        const saved = (await this.bindings.list()).find((entry) => entry.botId === botId)
        if (saved) {
          await this.connect(saved).catch(() => {})
        }
        throw error
      }
    })
  }

  retryUncertain(botId: string): Promise<void> {
    return this.change(botId, async () => {
      const binding = (await this.bindings.list()).find((entry) => entry.botId === botId)
      if (!binding) {
        throw new Error('Feishu connection not found')
      }
      this.replies.retryUncertain(`feishu:${JSON.stringify([botId, binding.appId])}`)
      this.homeOutbox.retryUncertain(`feishu:${JSON.stringify([botId, binding.appId])}`)
      this.wake(botId)
    })
  }

  private async connect(binding: FeishuBinding): Promise<void> {
    await this.disconnect(binding.botId)
    const scope = JSON.stringify([binding.botId, binding.appId])
    const allowed = new Set(binding.allowedSenderIds)
    const transport = new FeishuTransport(
      {
        appId: binding.appId,
        appSecret: this.bindings.secret(binding),
        botOpenId: binding.botOpenId
      },
      allowed,
      async (message) => {
        if (this.connections.get(binding.botId)?.transport !== transport) {
          throw new Error('Feishu connection is no longer active')
        }
        this.inbox.accept(scope, message)
        this.wake(binding.botId)
      }
    )
    this.connections.set(binding.botId, { transport, busy: Promise.resolve(), scope, allowed })
    await transport.start()
    this.wake(binding.botId)
  }

  private wakeAll(): void {
    for (const botId of this.connections.keys()) {
      this.wake(botId)
    }
  }

  private wake(botId: string): void {
    const connection = this.connections.get(botId)
    if (!connection) {
      return
    }
    connection.busy = connection.busy
      .then(async () => {
        if (this.connections.get(botId) !== connection) {
          return
        }
        const waitingForEcho = await drainFeishuInbox(
          {
            runtime: this.runtime,
            host: this.host,
            homes: this.homes,
            inbox: this.inbox,
            outbox: this.homeOutbox,
            allowed: connection.allowed,
            active: () => this.connections.get(botId) === connection,
            conflict: (id) => {
              const current = this.connections.get(id)
              if (current) {
                current.homeConflict = true
              }
            }
          },
          botId,
          connection.scope
        )
        const journal = getStructuredAgentSessionHost()?.deps.store.connectorReplies()
        if (journal && this.connections.get(botId) === connection) {
          await this.replies.drain(
            `feishu:${connection.scope}`,
            journal,
            connection.transport,
            () => this.connections.get(botId) === connection
          )
        }
        await drainFeishuHome(
          { homes: this.homes, connections: this.connections },
          this.homeOutbox,
          this.userAuth,
          botId,
          connection
        )
        if (waitingForEcho && !this.homeOutbox.hasUncertain(`feishu:${connection.scope}`)) {
          this.wake(botId)
        }
        connection.error = undefined
      })
      .catch(() => {
        connection.error = 'Feishu delivery failed. Check the bot and connection.'
      })
  }

  private change(botId: string, task: () => Promise<void>): Promise<void> {
    const previous = this.changes.get(botId) ?? Promise.resolve()
    const run = previous.catch(() => {}).then(task)
    this.changes.set(botId, run)
    void run
      .finally(() => {
        if (this.changes.get(botId) === run) {
          this.changes.delete(botId)
        }
      })
      .catch(() => {})
    return run
  }

  private async disconnect(botId: string): Promise<void> {
    const connection = this.connections.get(botId)
    if (!connection) {
      return
    }
    this.connections.delete(botId)
    connection.transport.stop()
    await connection.busy
  }

  stop(): void {
    clearInterval(this.timer)
    this.releaseWatch()
    this.releaseHomeWatch()
    for (const connection of this.connections.values()) {
      connection.transport.stop()
    }
    this.connections.clear()
  }

  admitted(message: AdmittedMessage): void {
    this.mirror.admitted(message)
  }
}
