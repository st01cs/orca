import type Database from '../sqlite/sync-database'
import type { FeishuMessage } from './feishu-message'

export type FeishuHomeTarget = {
  account: string
  tenantKey: string
  chatId: string
  senderId: string
}

export class FeishuHomeBindingStore {
  constructor(private readonly db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS feishu_home_binding (
      bot_id TEXT PRIMARY KEY,
      account TEXT NOT NULL,
      tenant_key TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      sender_id TEXT NOT NULL
    )`)
  }

  get(botId: string): FeishuHomeTarget | null {
    const row = this.db
      .prepare(
        'SELECT account, tenant_key, chat_id, sender_id FROM feishu_home_binding WHERE bot_id = ?'
      )
      .get(botId)
    return row
      ? {
          account: String(row.account),
          tenantKey: String(row.tenant_key),
          chatId: String(row.chat_id),
          senderId: String(row.sender_id)
        }
      : null
  }

  claim(
    botId: string,
    account: string,
    message: FeishuMessage
  ): 'bound' | 'conflict' | 'ambiguous' {
    if (
      message.chatType !== 'p2p' ||
      !botId ||
      !account ||
      !message.tenantKey ||
      !message.chatId ||
      !message.senderId
    ) {
      throw new Error('Invalid Feishu Home binding')
    }
    const target = {
      account,
      tenantKey: message.tenantKey,
      chatId: message.chatId,
      senderId: message.senderId
    }
    const existing = this.get(botId)
    if (existing) {
      return this.matches(existing, target) ? 'bound' : 'conflict'
    }
    const legacy = this.legacy(botId, target)
    if (legacy === 'ambiguous') {
      return 'ambiguous'
    }
    const initial = legacy ?? target
    this.db
      .prepare(`INSERT OR IGNORE INTO feishu_home_binding
        (bot_id, account, tenant_key, chat_id, sender_id) VALUES (?, ?, ?, ?, ?)`)
      .run(botId, initial.account, initial.tenantKey, initial.chatId, initial.senderId)
    const claimed = this.get(botId)
    return claimed && this.matches(claimed, target) ? 'bound' : 'conflict'
  }

  private matches(a: FeishuHomeTarget, b: FeishuHomeTarget): boolean {
    return (
      a.account === b.account &&
      a.tenantKey === b.tenantKey &&
      a.chatId === b.chatId &&
      a.senderId === b.senderId
    )
  }

  private legacy(botId: string, incoming: FeishuHomeTarget): FeishuHomeTarget | 'ambiguous' | null {
    const rows = this.db
      .prepare('SELECT bot_id, message FROM feishu_inbox WHERE delivered = 1')
      .all()
    let target: FeishuHomeTarget | null = null
    const unknown: FeishuHomeTarget[] = []
    for (const row of rows) {
      const scope = String(row.bot_id)
      let parts: unknown
      try {
        parts = JSON.parse(scope)
      } catch {
        if (scope === botId) {
          return 'ambiguous'
        }
        continue
      }
      if (!Array.isArray(parts) || parts[0] !== botId) {
        continue
      }
      if (parts.length !== 2 || typeof parts[1] !== 'string' || !parts[1]) {
        return 'ambiguous'
      }
      let message: unknown
      try {
        message = JSON.parse(String(row.message))
      } catch {
        return 'ambiguous'
      }
      if (!message || typeof message !== 'object') {
        return 'ambiguous'
      }
      const item: {
        chatType?: unknown
        tenantKey?: unknown
        chatId?: unknown
        senderId?: unknown
      } = message
      if (item.chatType === 'group') {
        continue
      }
      if (
        (item.chatType !== 'p2p' && item.chatType !== undefined) ||
        typeof item.tenantKey !== 'string' ||
        !item.tenantKey ||
        typeof item.chatId !== 'string' ||
        !item.chatId ||
        typeof item.senderId !== 'string' ||
        !item.senderId
      ) {
        return 'ambiguous'
      }
      const candidate = {
        account: `feishu:${scope}`,
        tenantKey: item.tenantKey,
        chatId: item.chatId,
        senderId: item.senderId
      }
      if (item.chatType === undefined) {
        unknown.push(candidate)
        continue
      }
      if (target && !this.matches(target, candidate)) {
        return 'ambiguous'
      }
      target = candidate
    }
    if (unknown.some((candidate) => !this.matches(candidate, target ?? incoming))) {
      return 'ambiguous'
    }
    return target
  }
}
