import {
  BotFeishuAuthFlow,
  BotFeishuId,
  BotFeishuSave
} from '../../../../shared/rpc-contract/bots-feishu-params'
import { defineMethod } from '../core'

export const BOT_FEISHU_METHODS = [
  defineMethod({
    name: 'bots.feishu.userAuth.begin',
    permission: 'accounts-admin',
    share: 'not-shared',
    params: BotFeishuId,
    handler: async ({ botId }, { runtime }) =>
      (await runtime.getFeishuService()).userAuth.begin(botId)
  }),
  defineMethod({
    name: 'bots.feishu.userAuth.wait',
    permission: 'accounts-admin',
    share: 'not-shared',
    params: BotFeishuAuthFlow,
    handler: async ({ botId, flowId }, { runtime }) =>
      (await runtime.getFeishuService()).userAuth.wait(botId, flowId)
  }),
  defineMethod({
    name: 'bots.feishu.userAuth.cancel',
    permission: 'accounts-admin',
    share: 'not-shared',
    params: BotFeishuAuthFlow,
    handler: async ({ botId, flowId }, { runtime }) =>
      (await runtime.getFeishuService()).userAuth.cancel(botId, flowId)
  }),
  defineMethod({
    name: 'bots.feishu.userAuth.remove',
    permission: 'accounts-admin',
    share: 'not-shared',
    params: BotFeishuId,
    handler: async ({ botId }, { runtime }) =>
      (await runtime.getFeishuService()).userAuth.remove(botId)
  }),
  defineMethod({
    name: 'bots.feishu.state',
    permission: 'accounts-admin',
    share: 'not-shared',
    params: BotFeishuId,
    handler: async ({ botId }, { runtime }) => (await runtime.getFeishuService()).status(botId)
  }),
  defineMethod({
    name: 'bots.feishu.save',
    permission: 'accounts-admin',
    share: 'not-shared',
    params: BotFeishuSave,
    handler: async (input, { runtime }) => {
      const service = await runtime.getFeishuService()
      await service.save(input)
      return service.status(input.botId)
    }
  }),
  defineMethod({
    name: 'bots.feishu.remove',
    permission: 'accounts-admin',
    share: 'not-shared',
    params: BotFeishuId,
    handler: async ({ botId }, { runtime }) => (await runtime.getFeishuService()).remove(botId)
  }),
  defineMethod({
    name: 'bots.feishu.retryUncertain',
    permission: 'accounts-admin',
    share: 'not-shared',
    params: BotFeishuId,
    handler: async ({ botId }, { runtime }) =>
      (await runtime.getFeishuService()).retryUncertain(botId)
  })
] as const
