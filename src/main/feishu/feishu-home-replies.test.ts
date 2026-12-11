import { expect, it } from 'vitest'
import { LOCAL_EXECUTION_HOST_ID } from '../../shared/execution-host/execution-host'
import type { ExternalConversationLink } from '../../shared/connectors/external-conversation-link'
import { agentJournalSubmissionKey } from '../../shared/agent-session/journal/agent-session-journal-item-key'
import {
  admit,
  installReplyMatrix,
  openJournal
} from '../external-conversations/connector-reply-matrix.test-fixture'
import { conversationReplyFill } from '../external-conversations/external-conversation-reply-fill'
import { ChatTurns } from '../external-conversations/external-conversation-chat-turns'
import {
  readLinks,
  writeLink,
  type ExternalConversationLinkStore
} from '../external-conversations/external-conversation-links'

installReplyMatrix()

it('keeps each private reply addressed to its original sender after Home is relinked', async () => {
  const workspace = { worktreeId: 'repo::/home', sshHostId: null }
  let record: { externalConversations?: unknown; hostId: typeof LOCAL_EXECUTION_HOST_ID } = {
    hostId: LOCAL_EXECUTION_HOST_ID
  }
  const store: ExternalConversationLinkStore = {
    getWorktreeMeta: () => record,
    setWorktreeMeta: (_id, updates) => {
      record = { ...record, ...updates }
    },
    getRepos: () => [],
    getAllWorktreeMeta: () => ({ [workspace.worktreeId]: record })
  }
  const link = (externalId: string): ExternalConversationLink => ({
    source: 'feishu',
    externalId,
    sessionId: 'chat-1',
    agent: 'claude',
    paneKey: 'native-chat:chat-1',
    bot: { kind: 'bot-chat', botId: 'bot' },
    createdAt: 1
  })
  const { db } = openJournal()
  const first = {
    account: 'account-a',
    conversation: { source: 'feishu' as const, externalId: 'user-a' },
    deliveryId: 'a'
  }
  const second = {
    account: 'account-a',
    conversation: { source: 'feishu' as const, externalId: 'user-b' },
    deliveryId: 'b'
  }
  writeLink(store, workspace, link('user-a'))
  admit(db, 'm1', {
    kind: 'message',
    role: 'user',
    blocks: [{ type: 'text', text: 'A' }],
    connectorDelivery: first
  })
  writeLink(store, workspace, link('user-b'))
  admit(db, 'm2', {
    kind: 'message',
    role: 'user',
    blocks: [{ type: 'text', text: 'B' }],
    connectorDelivery: second
  })
  expect(readLinks(store, workspace).map((row) => row.externalId)).toEqual(['user-b'])
  db.close()
  const { journal } = openJournal()
  const fill = conversationReplyFill(
    () => journal,
    () => {}
  )
  const chats = new ChatTurns({
    setTimer: () => ({ cancel: () => {} }),
    now: () => 10,
    workerActivities: async () => null,
    linkedFor: () => ({ link: readLinks(store, workspace)[0]!, workspace }),
    emit: () => {},
    readHookRow: () => null,
    pendingPrompt: () => null,
    chatTurnOrigin: () => 'local',
    chatTurnDelivered: () => false,
    chatTurnDelivery: () => undefined,
    chatTurnWaiting: () => false,
    runningTurnReported: () => false,
    workLinks: async () => [],
    promptsAudience: () => true,
    turnOpener: () => null,
    keepAdoptedTurn: () => {},
    replyFill: () => fill
  })
  for (const [stamp, message, prose] of [
    [first, 'm1', 'answer A'],
    [second, 'm2', 'answer B']
  ] as const) {
    if (message === 'm2') {
      writeLink(store, workspace, { ...link('slack-thread'), source: 'slack' })
    }
    chats.news({
      kind: 'turn-ended',
      sessionId: 'chat-1',
      outcome: 'success',
      at: 10,
      readTurn: async () => ({
        turnItemId: `turn-${message}`,
        opener: {
          itemId: agentJournalSubmissionKey(message),
          revision: 1,
          sequence: 1,
          observedAt: 1,
          body: { kind: 'message', role: 'user', blocks: [] }
        },
        stamps: [stamp],
        turnProse: prose,
        turnBotProse: prose
      })
    })
    await expect
      .poll(
        async () =>
          (await journal.read('chat-1')).find((row) => row.deliveryId === stamp.deliveryId)?.fill
            ?.prose
      )
      .toBe(prose)
  }
  expect(
    (await journal.read('chat-1')).map((row) => [
      row.conversation.externalId,
      row.deliveryId,
      row.fill?.prose
    ])
  ).toEqual([
    ['user-a', 'a', 'answer A'],
    ['user-b', 'b', 'answer B']
  ])
})
