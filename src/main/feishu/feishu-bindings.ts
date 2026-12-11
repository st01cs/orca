import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import {
  sealProjectSecretString,
  unsealProjectSecretString,
  writePrivateSecretStoreFile
} from '../credentials/project-secrets/project-secret-sealing'

const Binding = lazyZodSchema(() =>
  z.object({
    botId: z.string().min(1),
    appId: z.string().min(1),
    botOpenId: z.string().min(1),
    allowedSenderIds: z.array(z.string().min(1)),
    sealedSecret: z.string().min(1)
  })
)
const Bindings = lazyZodSchema(() =>
  z.object({ version: z.literal(1), bindings: z.array(Binding) })
)
export type FeishuBinding = z.infer<typeof Binding>

export class FeishuBindings {
  private writes: Promise<void> = Promise.resolve()
  constructor(private readonly path: string) {}

  async list(): Promise<FeishuBinding[]> {
    try {
      return Bindings.parse(JSON.parse(await readFile(this.path, 'utf8'))).bindings
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        return []
      }
      throw error
    }
  }

  secret(binding: FeishuBinding): string {
    return unsealProjectSecretString(binding.sealedSecret)
  }

  save(input: Omit<FeishuBinding, 'sealedSecret'> & { appSecret: string }): Promise<void> {
    return this.write(async () => {
      const bindings = await this.list()
      if (bindings.some((entry) => entry.appId === input.appId && entry.botId !== input.botId)) {
        throw new Error('This Feishu application is already connected to another bot on this host')
      }
      const { appSecret, ...fields } = input
      const sealedSecret = await sealProjectSecretString(appSecret)
      const next = bindings.filter((entry) => entry.botId !== input.botId)
      next.push({ ...fields, sealedSecret })
      await writePrivateSecretStoreFile(this.path, JSON.stringify({ version: 1, bindings: next }))
    })
  }

  remove(botId: string): Promise<void> {
    return this.write(async () => {
      const bindings = (await this.list()).filter((entry) => entry.botId !== botId)
      await writePrivateSecretStoreFile(this.path, JSON.stringify({ version: 1, bindings }))
    })
  }

  private write(task: () => Promise<void>): Promise<void> {
    const run = this.writes.then(task, task)
    this.writes = run.catch(() => {})
    return run
  }
}
