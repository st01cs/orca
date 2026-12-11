import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import Database from '../sqlite/sync-database'
import { FeishuHomeOutbox } from './feishu-home-outbox'

it('preserves legacy posts and pins new posts to an authorized user across restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-feishu-native-user-'))
  const path = join(dir, 'outbox.sqlite')
  let db = new Database(path)
  try {
    db.exec(`CREATE TABLE feishu_home_outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL, chat_id TEXT NOT NULL,
      message_id TEXT NOT NULL, text TEXT NOT NULL, uuid TEXT NOT NULL,
      state TEXT NOT NULL, UNIQUE (account, message_id))`)
    db.prepare(`INSERT INTO feishu_home_outbox (account, chat_id, message_id, text, uuid, state)
      VALUES (?, ?, ?, ?, ?, ?)`).run('account', 'chat', 'old', 'old text', 'old-uuid', 'pending')
    let outbox = new FeishuHomeOutbox(db)
    const user = { kind: 'user' as const, tenantKey: 'tenant', openId: 'person' }
    const post = {
      account: 'account',
      chatId: 'chat',
      messageId: 'new',
      text: 'new text',
      sender: user
    }
    outbox.enqueue(post)
    expect(() => outbox.enqueue({ ...post, sender: { ...user, openId: 'other' } })).toThrow()
    db.close()
    db = new Database(path)
    outbox = new FeishuHomeOutbox(db)
    const sent: string[] = []
    await expect(
      outbox.drain('account', {
        send: async (_chat, text, uuid) => {
          sent.push(`bot:${text}:${uuid}`)
        },
        prepareUser: async () => {
          throw new Error('authorization required')
        }
      })
    ).rejects.toThrow('authorization required')
    expect(outbox.hasUncertain('account')).toBe(false)
    await outbox.drain('account', {
      send: async (_chat, text) => {
        sent.push(`bot:${text}`)
      },
      prepareUser: async (identity) => {
        expect(identity).toEqual(user)
        return async (_chat, text) => {
          sent.push(`user:${text}`)
          return 'platform-id'
        }
      }
    })
    expect(sent).toEqual(['bot:old text:old-uuid', 'user:new text'])
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('defers inbound messages during a user send and recognizes its receipt after restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-feishu-echo-'))
  const path = join(dir, 'outbox.sqlite')
  let db = new Database(path)
  try {
    let outbox = new FeishuHomeOutbox(db)
    const identity = { kind: 'user' as const, tenantKey: 'tenant', openId: 'person' }
    const incoming = {
      tenantKey: 'tenant',
      chatId: 'chat',
      senderId: 'person',
      messageId: 'platform-id'
    }
    outbox.enqueue({
      account: 'account',
      chatId: 'chat',
      messageId: 'question',
      text: 'question',
      sender: identity
    })
    let done!: (id: string) => void
    let started!: () => void
    const entered = new Promise<void>((resolve) => {
      started = resolve
    })
    const waiting = new Promise<string>((resolve) => {
      done = resolve
    })
    const drain = outbox.drain('account', {
      send: async () => {},
      prepareUser: async () => async () => {
        started()
        return waiting
      }
    })
    await entered
    expect(outbox.classifyInbound('account', incoming)).toBe('wait')
    expect(outbox.classifyInbound('account', { ...incoming, senderId: 'other' })).toBe('pass')
    done('platform-id')
    await drain
    db.close()
    db = new Database(path)
    outbox = new FeishuHomeOutbox(db)
    expect(outbox.classifyInbound('account', incoming)).toBe('echo')
    expect(outbox.classifyInbound('account', { ...incoming, messageId: 'another' })).toBe('pass')
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('keeps an unresolved user send fenced across crash and explicit retry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-feishu-user-crash-'))
  const path = join(dir, 'outbox.sqlite')
  let db = new Database(path)
  try {
    let outbox = new FeishuHomeOutbox(db)
    const identity = { kind: 'user' as const, tenantKey: 'tenant', openId: 'person' }
    const incoming = {
      tenantKey: 'tenant',
      chatId: 'chat',
      senderId: 'person',
      messageId: 'platform-id'
    }
    outbox.enqueue({
      account: 'account',
      chatId: 'chat',
      messageId: 'question',
      text: 'question',
      sender: identity
    })
    await expect(
      outbox.drain('account', {
        send: async () => {},
        prepareUser: async () => async () => {
          throw new Error('network outcome unknown')
        }
      })
    ).rejects.toThrow('network outcome unknown')
    expect(outbox.classifyInbound('account', incoming)).toBe('wait')
    db.close()
    db = new Database(path)
    outbox = new FeishuHomeOutbox(db)
    expect(outbox.classifyInbound('account', incoming)).toBe('wait')
    outbox.retryUncertain('account')
    expect(outbox.classifyInbound('account', incoming)).toBe('wait')
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('preserves old message text and UUID across upgrade and uncertain retry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-feishu-upgrade-'))
  const path = join(dir, 'outbox.sqlite')
  let db = new Database(path)
  try {
    let outbox = new FeishuHomeOutbox(db)
    const old = { account: 'account', chatId: 'chat', messageId: 'old', text: 'Before upgrade' }
    outbox.enqueue(old)
    const sent: { text: string; uuid: string }[] = []
    await expect(
      outbox.drain('account', {
        send: async (_chat, text, uuid) => {
          sent.push({ text, uuid })
          throw new Error('uncertain')
        }
      })
    ).rejects.toThrow('uncertain')
    db.close()
    db = new Database(path)
    outbox = new FeishuHomeOutbox(db)
    outbox.enqueue(old, { human: true })
    outbox.retryUncertain('account')
    outbox.enqueue({ ...old, messageId: 'new', text: 'After upgrade' }, { human: true })
    outbox.enqueue({ ...old, messageId: 'answer', text: 'Bot answer' })
    await outbox.drain('account', {
      send: async (_chat, text, uuid) => {
        sent.push({ text, uuid })
      }
    })
    expect(sent.map((entry) => entry.text)).toEqual([
      'Before upgrade',
      'Before upgrade',
      '【Orca 人工输入 / Human input】\nAfter upgrade',
      'Bot answer'
    ])
    expect(sent[0]?.uuid).toBe(sent[1]?.uuid)
    expect(() => outbox.enqueue({ ...old, text: 'Different' }, { human: true })).toThrow()
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('keeps an uncertain send ahead of its answer across restart and concurrent drains', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-feishu-outbox-'))
  const path = join(dir, 'outbox.sqlite')
  let db = new Database(path)
  try {
    let outbox = new FeishuHomeOutbox(db)
    const question = {
      account: 'account',
      chatId: 'chat-a',
      messageId: 'question',
      text: 'Question'
    }
    outbox.enqueue(question)
    outbox.enqueue(question)
    outbox.enqueue({ ...question, messageId: 'answer', text: 'Answer' })
    outbox.enqueue({ ...question, chatId: 'chat-b', messageId: 'other', text: 'Other' })
    expect(() => outbox.enqueue({ ...question, chatId: 'other-chat' })).toThrow()
    expect(() => outbox.enqueue({ ...question, chatId: ' ' })).toThrow()
    let finish!: () => void
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    const sent: string[] = []
    const first = outbox.drain('account', {
      send: async (_chat, text) => {
        sent.push(text)
        await pending
        throw new Error('unknown')
      }
    })
    await outbox.drain('account', {
      send: async (_chat, text) => {
        sent.push(text)
      }
    })
    expect(sent).toEqual(['Question', 'Other'])
    finish()
    await expect(first).rejects.toThrow('unknown')
    db.close()
    db = new Database(path)
    outbox = new FeishuHomeOutbox(db)
    await outbox.drain('account', {
      send: async (_chat, text) => {
        sent.push(text)
      }
    })
    expect(sent).toEqual(['Question', 'Other'])
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
