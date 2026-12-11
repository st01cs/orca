import { agentJournalSubmissionKey } from '../../shared/agent-session/journal/agent-session-journal-item-key'
import { connectorReplyWords } from '../../shared/agent-session/journal/journal-connector-reply-turn'
import type { AdmittedMessage } from '../native-chat/agent-session-wire/host/structured-agent-session-host-types'
import type { ChatNews } from '../external-conversations/external-conversation-chat'
import type Database from '../sqlite/sync-database'
import { FeishuHomeOutbox } from './feishu-home-outbox'

export type FeishuHomeTarget = {
  account: string
  chatId: string
  tenantKey: string
  senderId: string
}

export class FeishuHomeMirror {
  private readonly outbox: FeishuHomeOutbox

  constructor(
    private readonly db: Database.Database,
    private readonly target: (message: AdmittedMessage) => FeishuHomeTarget | null,
    private readonly wake: (account: string) => void
  ) {
    this.outbox = new FeishuHomeOutbox(db)
    db.exec(`CREATE TABLE IF NOT EXISTS feishu_home_mirrored_messages (
      session_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      account TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      PRIMARY KEY (session_id, item_id)
    )`)
  }

  admitted(message: AdmittedMessage): void {
    const { body } = message
    if (
      body.role !== 'user' ||
      body.from ||
      body.origin ||
      body.command ||
      body.connectorDelivery ||
      body.connectorConversation ||
      body.connectorClaim?.origin.length ||
      (body.typedBy?.by === 'device' && body.typedBy.own !== true) ||
      (body.typedBy?.by === 'agent' &&
        body.typedBy.deviceId !== undefined &&
        body.typedBy.own !== true)
    ) {
      return
    }
    const destination = this.target(message)
    const text = body.blocks
      .flatMap((block) => (block.type === 'text' ? [block.text] : []))
      .join('\n')
    if (!destination || !text.trim()) {
      return
    }
    const itemId = agentJournalSubmissionKey(message.clientMessageId)
    this.db.exec('SAVEPOINT feishu_home_admission')
    try {
      this.outbox.enqueue({
        account: destination.account,
        chatId: destination.chatId,
        messageId: JSON.stringify(['message', message.sessionId, itemId]),
        text,
        sender: { kind: 'user', tenantKey: destination.tenantKey, openId: destination.senderId }
      })
      this.db
        .prepare(`INSERT OR IGNORE INTO feishu_home_mirrored_messages
        (session_id, item_id, account, chat_id) VALUES (?, ?, ?, ?)`)
        .run(message.sessionId, itemId, destination.account, destination.chatId)
      const row = this.db
        .prepare(`SELECT account, chat_id FROM feishu_home_mirrored_messages
        WHERE session_id = ? AND item_id = ?`)
        .get(message.sessionId, itemId)
      if (row?.account !== destination.account || row.chat_id !== destination.chatId) {
        throw new Error('Feishu Home destination changed for an admitted message')
      }
      this.db.exec('RELEASE feishu_home_admission')
    } catch (error) {
      this.db.exec('ROLLBACK TO feishu_home_admission; RELEASE feishu_home_admission')
      throw error
    }
    this.wake(destination.account)
  }

  async news(news: ChatNews): Promise<void> {
    if (news.kind !== 'turn-ended') {
      return
    }
    const turn = await news.readTurn()
    if (
      news.outcome !== 'success' ||
      !turn.opener ||
      !turn.turnItemId ||
      turn.steered ||
      turn.typedByAnother ||
      turn.turnAnsweredOthers !== false ||
      turn.stamps?.length !== 0
    ) {
      return
    }
    const row = this.db
      .prepare(`SELECT account, chat_id FROM feishu_home_mirrored_messages
      WHERE session_id = ? AND item_id = ?`)
      .get(news.sessionId, turn.opener.itemId)
    const text = connectorReplyWords(turn.turnBotProse ?? '', { bot: true })
    if (!row || !text?.trim()) {
      return
    }
    const account = String(row.account)
    this.outbox.enqueue({
      account,
      chatId: String(row.chat_id),
      messageId: JSON.stringify(['answer', news.sessionId, turn.turnItemId]),
      text
    })
    this.wake(account)
  }
}
