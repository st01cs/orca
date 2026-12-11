import type Database from '../sqlite/sync-database'
import { z } from 'zod'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import type { FeishuMessage } from './feishu-message'

const Message = lazyZodSchema(() =>
  z.object({
    tenantKey: z.string().min(1),
    messageId: z.string().min(1),
    chatId: z.string().min(1),
    chatType: z.enum(['p2p', 'group']).optional(),
    senderId: z.string().min(1),
    text: z.string().min(1)
  })
)

export class FeishuInbox {
  constructor(private readonly db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS feishu_inbox (
      bot_id TEXT NOT NULL,
      tenant_key TEXT NOT NULL,
      message_id TEXT NOT NULL,
      message TEXT NOT NULL,
      received_at INTEGER NOT NULL,
      delivered INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (bot_id, tenant_key, message_id)
    )`)
  }

  accept(botId: string, message: FeishuMessage): boolean {
    const result = this.db
      .prepare(`INSERT OR IGNORE INTO feishu_inbox
      (bot_id, tenant_key, message_id, message, received_at) VALUES (?, ?, ?, ?, ?)`)
      .run(botId, message.tenantKey, message.messageId, JSON.stringify(message), Date.now())
    return result.changes === 1
  }

  pending(botId: string): FeishuMessage[] {
    return this.db
      .prepare(
        `SELECT message FROM feishu_inbox WHERE bot_id = ? AND delivered = 0 ORDER BY received_at, rowid`
      )
      .all(botId)
      .map((row) => Message.parse(JSON.parse(String(row.message))))
  }

  delivered(botId: string, message: FeishuMessage): void {
    this.db
      .prepare(
        `UPDATE feishu_inbox SET delivered = 1 WHERE bot_id = ? AND tenant_key = ? AND message_id = ?`
      )
      .run(botId, message.tenantKey, message.messageId)
  }
}
