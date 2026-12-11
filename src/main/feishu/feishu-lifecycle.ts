import { access } from 'node:fs/promises'
import { join } from 'node:path'
import { getProfileUserDataPath } from '../orca-profiles/profile-storage-paths'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import type { FeishuService } from './feishu-service'

export function createFeishuLifecycle(runtime: OrcaRuntimeService) {
  let current: Promise<FeishuService> | null = null
  let instance: FeishuService | null = null
  const get = (): Promise<FeishuService> => {
    if (!current) {
      const creating = import('./feishu-service').then(async ({ FeishuService }) => {
        const service = new FeishuService(runtime)
        instance = service
        await service.restore()
        return service
      })
      current = creating
      void creating.catch(() => {
        if (current === creating) {
          current = null
          instance = null
        }
      })
    }
    return current
  }
  const restore = async (): Promise<void> => {
    try {
      await access(join(getProfileUserDataPath(), 'feishu-bindings.json'))
      await get()
    } catch (error) {
      if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) {
        console.warn('[feishu] Could not restore connections')
      }
    }
  }
  return { get, restore, current: () => instance }
}
