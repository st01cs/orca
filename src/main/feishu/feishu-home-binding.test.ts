import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import Database from '../sqlite/sync-database'
import { FeishuInbox } from './feishu-inbox'
import { FeishuHomeBindingStore } from './feishu-home-binding'

const scope = JSON.stringify(['bot', 'app'])
const account = `feishu:${scope}`
const first = {
  tenantKey: 'tenant',
  messageId: 'm1',
  chatId: 'chat1',
  chatType: 'p2p' as const,
  senderId: 'user1',
  text: 'hello'
}
const other = { ...first, chatId: 'chat2', senderId: 'user2', messageId: 'm2' }

it('keeps one private recipient across restart and refuses another user or account', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-feishu-binding-'))
  const path = join(dir, 'db.sqlite')
  let db = new Database(path)
  try {
    new FeishuInbox(db)
    let bindings = new FeishuHomeBindingStore(db)
    expect(bindings.claim('bot', account, first)).toBe('bound')
    expect(bindings.claim('bot', account, first)).toBe('bound')
    expect(bindings.claim('bot', account, other)).toBe('conflict')
    db.close()
    db = new Database(path)
    bindings = new FeishuHomeBindingStore(db)
    expect(bindings.get('bot')).toEqual({
      account,
      tenantKey: 'tenant',
      chatId: 'chat1',
      senderId: 'user1'
    })
    expect(bindings.claim('bot', 'feishu:["bot","other-app"]', first)).toBe('conflict')
    expect(bindings.claim('bot', account, { ...first, senderId: 'user2' })).toBe('conflict')
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('migrates only unambiguous delivered private histories and never chooses between old users', () => {
  const db = new Database(':memory:')
  try {
    const inbox = new FeishuInbox(db)
    inbox.accept(scope, first)
    inbox.delivered(scope, first)
    let bindings = new FeishuHomeBindingStore(db)
    expect(bindings.claim('bot', account, other)).toBe('conflict')
    expect(bindings.get('bot')?.chatId).toBe('chat1')
    db.exec('DELETE FROM feishu_home_binding')
    inbox.accept(scope, other)
    inbox.delivered(scope, other)
    bindings = new FeishuHomeBindingStore(db)
    expect(bindings.claim('bot', account, first)).toBe('ambiguous')
    expect(bindings.get('bot')).toBeNull()
  } finally {
    db.close()
  }
})

it('corroborates old messages without a chat type before binding a private chat', () => {
  for (const rows of [
    [
      { ...first, chatType: undefined },
      { ...first, messageId: 'm3' }
    ],
    [
      { ...first, messageId: 'm3' },
      { ...first, chatType: undefined }
    ],
    [{ ...first, chatType: undefined }]
  ]) {
    const db = new Database(':memory:')
    try {
      const inbox = new FeishuInbox(db)
      for (const row of rows) {
        inbox.accept(scope, row)
        inbox.delivered(scope, row)
      }
      const bindings = new FeishuHomeBindingStore(db)
      expect(bindings.claim('bot', account, first)).toBe('bound')
      expect(bindings.get('bot')?.chatId).toBe('chat1')
    } finally {
      db.close()
    }
  }

  for (const [oldScope, unknown] of [
    [scope, { ...other, chatType: undefined }],
    [scope, { ...first, senderId: 'other', chatType: undefined }],
    [scope, { ...first, tenantKey: 'other', chatType: undefined }],
    [JSON.stringify(['bot', 'other-app']), { ...first, chatType: undefined }]
  ] as const) {
    const db = new Database(':memory:')
    try {
      const inbox = new FeishuInbox(db)
      inbox.accept(oldScope, unknown)
      inbox.delivered(oldScope, unknown)
      const bindings = new FeishuHomeBindingStore(db)
      expect(bindings.claim('bot', account, first)).toBe('ambiguous')
      expect(bindings.get('bot')).toBeNull()
    } finally {
      db.close()
    }
  }

  const db = new Database(':memory:')
  try {
    const inbox = new FeishuInbox(db)
    inbox.accept(scope, first)
    inbox.delivered(scope, first)
    db.prepare('UPDATE feishu_inbox SET message = ? WHERE bot_id = ?').run('{invalid', scope)
    const bindings = new FeishuHomeBindingStore(db)
    expect(bindings.claim('bot', account, first)).toBe('ambiguous')
    expect(bindings.get('bot')).toBeNull()
  } finally {
    db.close()
  }
})
