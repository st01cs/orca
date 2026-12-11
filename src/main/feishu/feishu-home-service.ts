import { botHome } from '../../shared/bots/bot-home-of'
import { watchChatNews } from '../external-conversations/external-conversation-chat'
import type { runtimeConversationHost } from '../external-conversations/external-conversation-runtime-host'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import type Database from '../sqlite/sync-database'
import type { FeishuHomeBindingStore } from './feishu-home-binding'
import { FeishuHomeMirror } from './feishu-home-mirror'
import type { FeishuHomeOutbox } from './feishu-home-outbox'
import type { FeishuTransport } from './feishu-transport'
import type { FeishuAuthController } from './feishu-auth-controller'
import type { FeishuMessage } from './feishu-message'
import type { FeishuInbox } from './feishu-inbox'

type Connection = {
  scope: string
  allowed: ReadonlySet<string>
  transport: FeishuTransport
}

type HomeDeps = {
  runtime: OrcaRuntimeService
  homes: FeishuHomeBindingStore
  connections: ReadonlyMap<string, Connection>
}

export function classifyFeishuHomeInbox(
  outbox: FeishuHomeOutbox,
  inbox: FeishuInbox,
  scope: string,
  message: FeishuMessage
): 'handled' | 'wait' | 'pass' {
  const result = outbox.classifyInbound(`feishu:${scope}`, message)
  if (result === 'echo') {
    inbox.delivered(scope, message)
    return 'handled'
  }
  return result
}

export function createFeishuHomeMirror(
  db: Database.Database,
  host: ReturnType<typeof runtimeConversationHost>,
  deps: HomeDeps,
  wake: (botId: string) => void
): { mirror: FeishuHomeMirror; release: () => void } {
  const mirror = new FeishuHomeMirror(
    db,
    (message) => {
      const bot = deps.runtime.bots
        .list()
        .find((entry) => botHome(entry, 'owner') === message.sessionId)
      if (!bot || !deps.runtime.bots.enabled()) {
        return null
      }
      const connection = deps.connections.get(bot.id)
      const target = deps.homes.get(bot.id)
      return connection &&
        target &&
        target.account === `feishu:${connection.scope}` &&
        connection.allowed.has(target.senderId)
        ? {
            account: target.account,
            chatId: target.chatId,
            tenantKey: target.tenantKey,
            senderId: target.senderId
          }
        : null
    },
    (account) => {
      for (const [botId, connection] of deps.connections) {
        if (`feishu:${connection.scope}` === account) {
          wake(botId)
        }
      }
    }
  )
  const release = host.chat
    ? watchChatNews(
        host.chat,
        (news) => {
          void mirror.news(news).catch(() => {})
        },
        'feishu-home-mirror'
      )
    : () => {}
  return { mirror, release }
}

export async function drainFeishuHome(
  deps: Pick<HomeDeps, 'homes' | 'connections'>,
  outbox: FeishuHomeOutbox,
  auth: FeishuAuthController,
  botId: string,
  connection: Connection
): Promise<void> {
  const target = deps.homes.get(botId)
  if (
    target &&
    target.account === `feishu:${connection.scope}` &&
    connection.allowed.has(target.senderId)
  ) {
    await outbox.drain(
      target.account,
      {
        send: async (chatId, text, uuid) => {
          const current = deps.homes.get(botId)
          if (
            !current ||
            current.account !== target.account ||
            current.chatId !== chatId ||
            !connection.allowed.has(current.senderId) ||
            deps.connections.get(botId) !== connection
          ) {
            throw new Error('Feishu Home destination is no longer authorized')
          }
          await connection.transport.send(chatId, text, uuid)
        },
        prepareUser: async (identity) => {
          const token = await auth.accessToken(botId, identity.tenantKey, identity.openId)
          return async (chatId, text, uuid) => {
            const current = deps.homes.get(botId)
            if (
              !current ||
              current.account !== target.account ||
              current.chatId !== chatId ||
              current.tenantKey !== identity.tenantKey ||
              current.senderId !== identity.openId ||
              !connection.allowed.has(current.senderId) ||
              deps.connections.get(botId) !== connection
            ) {
              throw new Error('Feishu Home destination is no longer authorized')
            }
            return connection.transport.sendAsUser(chatId, text, uuid, token)
          }
        }
      },
      () => deps.connections.get(botId) === connection
    )
  }
}
