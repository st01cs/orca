import { describe, expect, it, vi } from 'vitest'
import Database from '../sqlite/sync-database'
import { FeishuInbox } from './feishu-inbox'
import { parseFeishuMessage } from './feishu-message'
import { FeishuTransport } from './feishu-transport'
import { FeishuReplies } from './feishu-replies'
import type { ConnectorReplyJournal } from '../connector-cloud/connector-reply-outbox'
import type { JournalConnectorReplyRow } from '../../shared/agent-session/journal/journal-connector-reply'

const event = {
  tenant_key: 'tenant',
  sender: { sender_type: 'user', sender_id: { open_id: 'allowed' } },
  message: {
    message_id: 'message',
    chat_id: 'chat',
    chat_type: 'group',
    message_type: 'text',
    content: JSON.stringify({ text: '@_user_1 hello' }),
    mentions: [{ key: '@_user_1', id: { open_id: 'bot' } }]
  }
}

describe('Feishu message admission', () => {
  it('reports invalid app IDs as a failed connection', async () => {
    const transport = new FeishuTransport(
      { appId: 'invalid', appSecret: 'test', botOpenId: 'bot' },
      new Set(),
      async () => {}
    )
    await expect(transport.start()).rejects.toThrow('Invalid Feishu app ID')
    expect(transport.status()).toBe('failed')
    transport.stop()
  })

  it('requires an authorized user and a mention of this bot in a group', () => {
    expect(parseFeishuMessage(event, new Set(['allowed']), 'bot')).toEqual({
      tenantKey: 'tenant',
      messageId: 'message',
      chatId: 'chat',
      chatType: 'group',
      senderId: 'allowed',
      text: 'hello'
    })
    expect(parseFeishuMessage(event, new Set(), 'bot')).toBeNull()
    expect(parseFeishuMessage(event, new Set(['allowed']), 'other-bot')).toBeNull()
  })

  it('keeps admitted messages across inbox instances and suppresses duplicates', () => {
    const db = new Database(':memory:')
    const message = parseFeishuMessage(event, new Set(['allowed']), 'bot')!
    const inbox = new FeishuInbox(db)
    expect(inbox.accept('bot', message)).toBe(true)
    expect(new FeishuInbox(db).accept('bot', message)).toBe(false)
    expect(new FeishuInbox(db).pending('bot')).toEqual([message])
    inbox.delivered('bot', message)
    expect(new FeishuInbox(db).pending('bot')).toEqual([])
    db.close()
  })

  it('keeps private chat type across restart and still reads older inbox rows', () => {
    const db = new Database(':memory:')
    const inbox = new FeishuInbox(db)
    const message = parseFeishuMessage(
      { ...event, message: { ...event.message, chat_type: 'p2p', mentions: [] } },
      new Set(['allowed']),
      'bot'
    )!
    expect(message.chatType).toBe('p2p')
    inbox.accept('bot', message)
    db.prepare(
      'INSERT INTO feishu_inbox (bot_id, tenant_key, message_id, message, received_at) VALUES (?, ?, ?, ?, ?)'
    ).run(
      'bot',
      'tenant',
      'legacy',
      JSON.stringify({
        tenantKey: 'tenant',
        messageId: 'legacy',
        chatId: 'legacy-chat',
        senderId: 'allowed',
        text: 'old message'
      }),
      0
    )
    expect(new FeishuInbox(db).pending('bot')).toEqual([
      {
        tenantKey: 'tenant',
        messageId: 'legacy',
        chatId: 'legacy-chat',
        senderId: 'allowed',
        text: 'old message'
      },
      message
    ])
    db.close()
  })

  it('does not begin a reply after the connection is stopped during a journal read', async () => {
    const db = new Database(':memory:')
    const replies = new FeishuReplies(db)
    const transport = new FeishuTransport(
      { appId: 'cli_0123456789abcdef', appSecret: 'test', botOpenId: 'bot' },
      new Set(),
      async () => {}
    )
    vi.spyOn(transport, 'reply').mockRejectedValue(new Error('unexpected send'))
    let finishRead: (rows: JournalConnectorReplyRow[]) => void = () => {}
    const pending = new Promise<JournalConnectorReplyRow[]>((resolve) => {
      finishRead = resolve
    })
    const journal: ConnectorReplyJournal = {
      read: async () => [],
      readOwed: async () => pending,
      fillOutcomes: async () => true,
      sent: async () => {}
    }
    const deliveryId = JSON.stringify(['tenant', 'message'])
    let active = true
    const drain = replies.drain('account', journal, transport, () => active)
    active = false
    finishRead([
      {
        account: 'account',
        deliveryId,
        conversation: { source: 'feishu', externalId: 'chat' },
        sessionId: 'session',
        epoch: 'epoch',
        messageId: 'message',
        queued: false,
        fill: { outcome: 'answered', answerDeliveryId: deliveryId, prose: 'answer', filledAt: 1 }
      }
    ])
    await expect(drain).resolves.toBeUndefined()
    expect(replies.hasUncertain('account')).toBe(false)
    transport.stop()
    db.close()
  })
})
