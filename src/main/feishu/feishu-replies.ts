import { createHash } from 'node:crypto'
import { z } from 'zod'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import type Database from '../sqlite/sync-database'
import type { ConnectorReplyJournal } from '../connector-cloud/connector-reply-outbox'
import { outcomeSentence } from '../connector-cloud/connector-reply-outcome-sentence'
import type { FeishuTransport } from './feishu-transport'

const DeliveryId = lazyZodSchema(() => z.tuple([z.string().min(1), z.string().min(1)]))

export class FeishuReplies {
  private readonly sending = new Set<string>()
  constructor(private readonly db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS feishu_reply_attempts (
      account TEXT NOT NULL,
      delivery_id TEXT NOT NULL,
      state TEXT NOT NULL,
      PRIMARY KEY (account, delivery_id)
    )`)
  }

  hasUncertain(account: string): boolean {
    return Boolean(
      this.db
        .prepare(
          "SELECT 1 FROM feishu_reply_attempts WHERE account = ? AND state = 'uncertain' LIMIT 1"
        )
        .get(account)
    )
  }

  retryUncertain(account: string): void {
    if (this.sending.has(account)) {
      throw new Error('A Feishu reply is still sending')
    }
    this.db
      .prepare("DELETE FROM feishu_reply_attempts WHERE account = ? AND state = 'uncertain'")
      .run(account)
  }

  async drain(
    account: string,
    journal: ConnectorReplyJournal,
    transport: FeishuTransport,
    isActive: () => boolean = () => true
  ): Promise<void> {
    let after: string | null = null
    for (;;) {
      const rows = await journal.readOwed(account, after, 200)
      if (!isActive()) {
        return
      }
      if (!rows.length) {
        return
      }
      for (const row of rows) {
        if (!isActive()) {
          return
        }
        if (row.conversation.source !== 'feishu' || !row.fill) {
          continue
        }
        const answerId = row.fill.answerDeliveryId
        const state = this.db
          .prepare('SELECT state FROM feishu_reply_attempts WHERE account = ? AND delivery_id = ?')
          .get(account, answerId)?.state
        if (state === 'sent') {
          await journal.sent([{ account, deliveryId: row.deliveryId }])
          continue
        }
        if (state) {
          continue
        }
        if (row.fill.outcome === 'quiet' || row.fill.outcome === 'unattributed') {
          this.confirm(account, answerId)
          await journal.sent([{ account, deliveryId: row.deliveryId }])
          continue
        }
        const parsed = DeliveryId.safeParse(JSON.parse(answerId))
        if (!parsed.success) {
          throw new Error('Invalid Feishu delivery ID')
        }
        const messageId = parsed.data[1]
        const text = row.fill.prose || outcomeSentence(row.fill.outcome, 'Orca', row.fill.toolsRan)
        const uuid = createHash('sha256')
          .update(JSON.stringify([account, answerId]))
          .digest('hex')
          .slice(0, 32)
        this.db
          .prepare(
            "INSERT INTO feishu_reply_attempts (account, delivery_id, state) VALUES (?, ?, 'uncertain')"
          )
          .run(account, answerId)
        this.sending.add(account)
        try {
          await transport.reply(messageId, text, uuid)
        } finally {
          this.sending.delete(account)
        }
        this.confirm(account, answerId)
        await journal.sent([{ account, deliveryId: row.deliveryId }])
      }
      if (rows.length < 200) {
        return
      }
      after = rows.at(-1)?.deliveryId ?? null
      if (after === null) {
        return
      }
    }
  }

  private confirm(account: string, deliveryId: string): void {
    this.db
      .prepare(
        "INSERT INTO feishu_reply_attempts (account, delivery_id, state) VALUES (?, ?, 'sent') ON CONFLICT(account, delivery_id) DO UPDATE SET state = 'sent'"
      )
      .run(account, deliveryId)
  }
}
