import { createHash } from 'node:crypto'
import type Database from '../sqlite/sync-database'

export type FeishuHomePost = {
  account: string
  chatId: string
  messageId: string
  text: string
  sender?: FeishuHomeUser
}

export type FeishuHomeUser = { kind: 'user'; tenantKey: string; openId: string }
export type FeishuHomeInbound = {
  tenantKey: string
  chatId: string
  senderId: string
  messageId: string
}

type Sender = {
  send(chatId: string, text: string, uuid: string): Promise<void>
  prepareUser?: (
    identity: FeishuHomeUser
  ) => Promise<(chatId: string, text: string, uuid: string) => Promise<string>>
}

function userFrom(value: unknown): FeishuHomeUser | null {
  if (value === null) {
    return null
  }
  if (typeof value !== 'string') {
    throw new Error('Invalid Feishu outbound sender')
  }
  const parsed: unknown = JSON.parse(value)
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    !('kind' in parsed) ||
    parsed.kind !== 'user' ||
    !('tenantKey' in parsed) ||
    typeof parsed.tenantKey !== 'string' ||
    !parsed.tenantKey ||
    !('openId' in parsed) ||
    typeof parsed.openId !== 'string' ||
    !parsed.openId
  ) {
    throw new Error('Invalid Feishu outbound sender')
  }
  return { kind: 'user', tenantKey: parsed.tenantKey, openId: parsed.openId }
}

export class FeishuHomeOutbox {
  private readonly sending = new Set<string>()
  constructor(private readonly db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS feishu_home_outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      text TEXT NOT NULL,
      uuid TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending', 'uncertain', 'sent')),
      UNIQUE (account, message_id)
    )`)
    const columns = new Set(
      db
        .prepare('PRAGMA table_info(feishu_home_outbox)')
        .all()
        .map((row) => row.name)
    )
    if (!columns.has('sender')) {
      db.exec('ALTER TABLE feishu_home_outbox ADD COLUMN sender TEXT')
    }
    if (!columns.has('attempted')) {
      db.exec('ALTER TABLE feishu_home_outbox ADD COLUMN attempted INTEGER NOT NULL DEFAULT 0')
    }
    if (!columns.has('external_message_id')) {
      db.exec('ALTER TABLE feishu_home_outbox ADD COLUMN external_message_id TEXT')
    }
  }

  enqueue(post: FeishuHomePost, options?: { human?: boolean }): void {
    if (!post.account.trim() || !post.chatId.trim() || !post.messageId.trim()) {
      throw new Error('A Feishu outbound post requires an account, chat ID and message ID')
    }
    const uuid = createHash('sha256')
      .update(JSON.stringify([post.account, post.messageId]))
      .digest('hex')
      .slice(0, 32)
    const text =
      options?.human && !post.sender ? `【Orca 人工输入 / Human input】\n${post.text}` : post.text
    const sender = post.sender ? JSON.stringify(userFrom(JSON.stringify(post.sender))) : null
    this.db
      .prepare(`INSERT OR IGNORE INTO feishu_home_outbox
      (account, chat_id, message_id, text, uuid, state, sender) VALUES (?, ?, ?, ?, ?, 'pending', ?)`)
      .run(post.account, post.chatId, post.messageId, text, uuid, sender)
    const saved = this.db
      .prepare(`SELECT chat_id, text, sender FROM feishu_home_outbox
      WHERE account = ? AND message_id = ?`)
      .get(post.account, post.messageId)
    const legacy =
      post.sender &&
      saved?.sender === null &&
      (saved.text === post.text || saved.text === `【Orca 人工输入 / Human input】\n${post.text}`)
    if (
      saved?.chat_id !== post.chatId ||
      (!legacy &&
        (saved.text !== text || saved.sender !== sender) &&
        !(options?.human && !post.sender && saved.sender === null && saved.text === post.text))
    ) {
      throw new Error('A Feishu outbound message ID is already used for another post')
    }
  }

  classifyInbound(account: string, message: FeishuHomeInbound): 'echo' | 'wait' | 'pass' {
    const rows = this.db
      .prepare(`SELECT sender, state, attempted, external_message_id
      FROM feishu_home_outbox WHERE account = ? AND chat_id = ? AND sender IS NOT NULL
      AND (external_message_id = ? OR (attempted = 1 AND state != 'sent'))`)
      .all(account, message.chatId, message.messageId)
    let waiting = false
    for (const row of rows) {
      const user = userFrom(row.sender)
      if (!user || user.tenantKey !== message.tenantKey || user.openId !== message.senderId) {
        continue
      }
      if (row.external_message_id === message.messageId) {
        return 'echo'
      }
      waiting = true
    }
    return waiting ? 'wait' : 'pass'
  }

  hasUncertain(account: string): boolean {
    return Boolean(
      this.db
        .prepare(
          "SELECT 1 FROM feishu_home_outbox WHERE account = ? AND state = 'uncertain' LIMIT 1"
        )
        .get(account)
    )
  }

  retryUncertain(account: string): void {
    if (this.sending.has(account)) {
      throw new Error('A Feishu message is still sending')
    }
    this.db
      .prepare(
        "UPDATE feishu_home_outbox SET state = 'pending' WHERE account = ? AND state = 'uncertain'"
      )
      .run(account)
  }

  async drain(
    account: string,
    sender: Sender,
    isActive: () => boolean = () => true
  ): Promise<void> {
    while (isActive()) {
      const row = this.db
        .prepare(`SELECT next.id, next.chat_id, next.text, next.uuid, next.sender FROM feishu_home_outbox next
          WHERE next.account = ? AND next.state = 'pending'
            AND NOT EXISTS (
              SELECT 1 FROM feishu_home_outbox previous
              WHERE previous.account = next.account AND previous.chat_id = next.chat_id
                AND previous.id < next.id AND previous.state != 'sent'
            )
          ORDER BY next.id LIMIT 1`)
        .get(account)
      if (!row) {
        return
      }
      const user = userFrom(row.sender)
      if (user && !sender.prepareUser) {
        throw new Error('Feishu user authorization is unavailable')
      }
      const sendUser = user ? await sender.prepareUser?.(user) : undefined
      if (user && !sendUser) {
        throw new Error('Feishu user authorization is unavailable')
      }
      if (!isActive()) {
        return
      }
      const claimed = this.db
        .prepare(`UPDATE feishu_home_outbox SET state = 'uncertain', attempted = 1
        WHERE id = ? AND state = 'pending' AND NOT EXISTS (
          SELECT 1 FROM feishu_home_outbox previous
          WHERE previous.account = ? AND previous.chat_id = ? AND previous.id < ? AND previous.state != 'sent'
        )`)
        .run(Number(row.id), account, String(row.chat_id), Number(row.id))
      if (claimed.changes !== 1) {
        continue
      }
      this.sending.add(account)
      let externalMessageId: string | null = null
      try {
        if (sendUser) {
          externalMessageId = await sendUser(
            String(row.chat_id),
            String(row.text),
            String(row.uuid)
          )
          if (!externalMessageId) {
            throw new Error('Feishu user send did not return a message ID')
          }
        } else {
          await sender.send(String(row.chat_id), String(row.text), String(row.uuid))
        }
      } finally {
        this.sending.delete(account)
      }
      this.db
        .prepare(
          "UPDATE feishu_home_outbox SET state = 'sent', external_message_id = ? WHERE id = ? AND state = 'uncertain'"
        )
        .run(externalMessageId, Number(row.id))
    }
  }
}
