import { expect, it } from 'vitest'
import { agentJournalSubmissionKey } from '../../shared/agent-session/journal/agent-session-journal-item-key'
import type { AdmittedMessage } from '../native-chat/agent-session-wire/host/structured-agent-session-host-types'
import Database from '../sqlite/sync-database'
import { FeishuHomeMirror } from './feishu-home-mirror'
import { FeishuHomeOutbox } from './feishu-home-outbox'

it('keeps a local question and its answer at the admitted destination without echoing connector turns', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-feishu-mirror-'))
  const path = join(dir, 'mirror.sqlite')
  let db = new Database(path)
  try {
    let destination = {
      account: 'account-a',
      chatId: 'chat-a',
      tenantKey: 'tenant',
      senderId: 'user'
    }
    let mirror = new FeishuHomeMirror(
      db,
      () => destination,
      () => {}
    )
    const message: AdmittedMessage = {
      workspaceId: 'workspace',
      sessionId: 'session',
      clientMessageId: 'message',
      joinsRunningTurn: false,
      body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: 'Question' }] }
    }
    mirror.admitted(message)
    mirror.admitted({
      ...message,
      clientMessageId: 'connector',
      body: { ...message.body, origin: 'connector' }
    })
    db.close()
    db = new Database(path)
    destination = { ...destination, chatId: 'chat-b' }
    mirror = new FeishuHomeMirror(
      db,
      () => destination,
      () => {}
    )
    const opener = {
      itemId: agentJournalSubmissionKey('message'),
      revision: 1,
      sequence: 1,
      observedAt: 1,
      body: message.body
    }
    await mirror.news({
      kind: 'turn-ended',
      sessionId: 'session',
      outcome: 'success',
      at: 1,
      readTurn: async () => ({
        opener,
        turnItemId: 'turn',
        turnBotProse: 'Answer',
        stamps: [],
        turnAnsweredOthers: false
      })
    })
    await mirror.news({
      kind: 'turn-ended',
      sessionId: 'session',
      outcome: 'success',
      at: 1,
      readTurn: async () => ({
        opener,
        turnItemId: 'mixed',
        turnBotProse: 'Do not send',
        stamps: [
          {
            account: 'account-a',
            conversation: { source: 'feishu', externalId: 'other' },
            deliveryId: 'incoming'
          }
        ],
        turnAnsweredOthers: true
      })
    })
    const sent: string[] = []
    await new FeishuHomeOutbox(db).drain('account-a', {
      send: async (chat, text) => {
        sent.push(`${chat}: ${text}`)
      },
      prepareUser: async () => async (chat, text) => {
        sent.push(`${chat}: ${text}`)
        return 'feishu-message-id'
      }
    })
    expect(sent).toEqual(['chat-a: Question', 'chat-a: Answer'])
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
