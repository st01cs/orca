import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import {
  sealProjectSecretString,
  unsealProjectSecretString,
  writePrivateSecretStoreFile
} from '../credentials/project-secrets/project-secret-sealing'

export const FeishuUserIdentitySchema = lazyZodSchema(() =>
  z.object({
    botId: z.string().min(1),
    appId: z.string().min(1),
    tenantKey: z.string().min(1),
    openId: z.string().min(1)
  })
)
export type FeishuUserIdentity = z.infer<typeof FeishuUserIdentitySchema>
const Grant = lazyZodSchema(() =>
  FeishuUserIdentitySchema.extend({
    accessToken: z.string().min(1),
    refreshToken: z.string().min(1).optional(),
    expiresAt: z.number().finite(),
    refreshExpiresAt: z.number().finite().optional(),
    refreshState: z.enum(['ready', 'uncertain'])
  })
)
export type FeishuUserGrant = z.infer<typeof Grant>
const Entries = lazyZodSchema(() =>
  z.object({
    version: z.literal(1),
    entries: z.array(z.object({ botId: z.string().min(1), sealed: z.string().min(1) }))
  })
)
export type FeishuUserSecrets = {
  seal(text: string): Promise<string>
  unseal(text: string): string
  write(path: string, text: string): Promise<void>
}
export const defaultFeishuUserSecrets: FeishuUserSecrets = {
  seal: sealProjectSecretString,
  unseal: unsealProjectSecretString,
  write: writePrivateSecretStoreFile
}
export class FeishuUserStore {
  private writes: Promise<void> = Promise.resolve()
  constructor(
    private readonly path: string,
    private readonly secrets: FeishuUserSecrets
  ) {}
  private async entries(): Promise<z.infer<typeof Entries>['entries']> {
    try {
      return Entries.parse(JSON.parse(await readFile(this.path, 'utf8'))).entries
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        return []
      }
      throw error
    }
  }
  async read(botId: string): Promise<FeishuUserGrant | null> {
    const entry = (await this.entries()).find((item) => item.botId === botId)
    return entry ? Grant.parse(JSON.parse(this.secrets.unseal(entry.sealed))) : null
  }
  async save(botId: string, grant: FeishuUserGrant | null): Promise<void> {
    const write = async (): Promise<void> => {
      const entries = (await this.entries()).filter((entry) => entry.botId !== botId)
      if (grant) {
        entries.push({ botId, sealed: await this.secrets.seal(JSON.stringify(grant)) })
      }
      await this.secrets.write(this.path, JSON.stringify({ version: 1, entries }))
    }
    const run = this.writes.then(write, write)
    this.writes = run.catch(() => {})
    await run
  }
}
