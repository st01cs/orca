import {
  Client,
  Domain,
  EventDispatcher,
  LoggerLevel,
  WSClient,
  withUserAccessToken
} from '@larksuiteoapi/node-sdk'
import { parseFeishuMessage, type FeishuMessage } from './feishu-message'
import { z } from 'zod'

export const FEISHU_APP_ID = /^cli_[0-9a-fA-F]{16}$/

export async function resolveFeishuBotOpenId(appId: string, appSecret: string): Promise<string> {
  const client = new Client({ appId, appSecret, domain: Domain.Feishu })
  const result: unknown = await client.request({ url: '/open-apis/bot/v3/info', method: 'GET' })
  return z
    .object({ code: z.literal(0), bot: z.object({ open_id: z.string().min(1) }) })
    .parse(result).bot.open_id
}

export type FeishuConnectionState =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'failed'
  | 'stopped'

export class FeishuTransport {
  private readonly appId: string
  private readonly client: Client
  private readonly socket: WSClient
  private state: FeishuConnectionState = 'stopped'

  constructor(
    credentials: { appId: string; appSecret: string; botOpenId: string },
    allowedSenderIds: ReadonlySet<string>,
    accept: (message: FeishuMessage) => Promise<void>
  ) {
    this.appId = credentials.appId
    const options = {
      appId: credentials.appId,
      appSecret: credentials.appSecret,
      domain: Domain.Feishu
    }
    this.client = new Client(options)
    this.socket = new WSClient({
      ...options,
      loggerLevel: LoggerLevel.error,
      onReady: () => {
        this.state = 'connected'
      },
      onReconnected: () => {
        this.state = 'connected'
      },
      onReconnecting: () => {
        this.state = 'reconnecting'
      },
      onError: () => {
        this.state = 'failed'
      }
    })
    this.dispatcher = new EventDispatcher({}).register({
      'im.message.receive_v1': async (event) => {
        const message = parseFeishuMessage(event, allowedSenderIds, credentials.botOpenId)
        if (message) {
          await accept(message)
        }
      }
    })
  }

  private readonly dispatcher: EventDispatcher

  status(): FeishuConnectionState {
    return this.state
  }

  async start(): Promise<void> {
    if (!FEISHU_APP_ID.test(this.appId)) {
      this.state = 'failed'
      throw new Error('Invalid Feishu app ID')
    }
    this.state = 'connecting'
    try {
      await this.socket.start({ eventDispatcher: this.dispatcher })
    } catch (error) {
      this.state = 'failed'
      throw error
    }
  }

  stop(): void {
    this.socket.close({ force: true })
    this.state = 'stopped'
  }

  async reply(messageId: string, text: string, uuid: string): Promise<void> {
    const result = await this.client.im.v1.message.reply({
      path: { message_id: messageId },
      data: { msg_type: 'text', content: JSON.stringify({ text }), uuid }
    })
    if (result.code !== 0) {
      throw new Error(`Feishu reply failed (${result.code})`)
    }
  }

  async send(chatId: string, text: string, uuid: string): Promise<void> {
    const result = await this.client.im.v1.message.create({
      params: { receive_id_type: 'chat_id' },
      data: { receive_id: chatId, msg_type: 'text', content: JSON.stringify({ text }), uuid }
    })
    if (result.code !== 0) {
      throw new Error(`Feishu send failed (${result.code})`)
    }
  }

  async sendAsUser(chatId: string, text: string, uuid: string, token: string): Promise<string> {
    const result = await this.client.im.v1.message.create(
      {
        params: { receive_id_type: 'chat_id' },
        data: { receive_id: chatId, msg_type: 'text', content: JSON.stringify({ text }), uuid }
      },
      withUserAccessToken(token)
    )
    if (result.code !== 0 || !result.data?.message_id) {
      throw new Error(`Feishu user send failed (${result.code})`)
    }
    return result.data.message_id
  }
}
