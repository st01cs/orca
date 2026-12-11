import React, { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { useTranslate, type Translate } from '@/i18n/use-translate'
import { botHostTarget, botTarget } from '@/lib/bot-hosts'
import { callRuntimeRpc } from '@/runtime/rpc/calls/runtime-rpc-call'
import type { Bot } from '../../../../../shared/bot-types'
import { FeishuUserAuth } from './FeishuUserAuth'

type State = {
  state: string
  appId?: string
  allowedSenderIds?: string[]
  error?: string
  uncertain?: boolean
  userAuth?: 'unbound' | 'ready' | 'expired'
}

function connectionState(t: Translate, state: string): string {
  switch (state) {
    case 'connecting':
      return t('bots.feishu.state.connecting', 'Connecting')
    case 'connected':
      return t('bots.feishu.state.connected', 'Connected')
    case 'reconnecting':
      return t('bots.feishu.state.reconnecting', 'Reconnecting')
    case 'failed':
      return t('bots.feishu.state.failed', 'Failed')
    default:
      return t('bots.feishu.state.stopped', 'Stopped')
  }
}

function connectionError(t: Translate, error: string): string {
  switch (error) {
    case 'This Home is already bound to another Feishu private chat, or its previous binding is ambiguous.':
      return t(
        'bots.feishu.homeConflict',
        'This Home is already bound to another Feishu private chat, or its previous binding is ambiguous.'
      )
    case 'A reply may not have been delivered and requires review.':
      return t(
        'bots.feishu.uncertainError',
        'A reply may not have been delivered and requires review.'
      )
    case 'Feishu delivery failed. Check the bot and connection.':
      return t(
        'bots.feishu.deliveryFailed',
        'Feishu delivery failed. Check the bot and connection.'
      )
    case 'Could not connect to Feishu. Check the app credentials and configuration.':
      return t(
        'bots.feishu.connectionFailed',
        'Could not connect to Feishu. Check the app credentials and configuration.'
      )
    default:
      return t('bots.feishu.connectionError', 'Could not connect to Feishu.')
  }
}

export function BotFeishuSetupDialog({
  bot,
  onOpenChange
}: {
  bot: Bot
  onOpenChange: (open: boolean) => void
}): React.JSX.Element {
  const t = useTranslate()
  const [status, setStatus] = useState<State | null>(null)
  const [appId, setAppId] = useState('')
  const [appSecret, setAppSecret] = useState('')
  const [people, setPeople] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const target = botTarget(bot)
  useEffect(() => {
    let live = true
    let initial = true
    const refresh = async () => {
      try {
        const next = await callRuntimeRpc<State>(botHostTarget(bot.hostId), 'bots.feishu.state', {
          botId: bot.id
        })
        if (!live) {
          return
        }
        setStatus(next)
        if (initial) {
          initial = false
          setAppId(next.appId ?? '')
          setPeople((next.allowedSenderIds ?? []).join('\n'))
        }
      } catch {
        if (live) {
          setError(t('bots.feishu.hostUnreachable', 'Could not reach the bot host.'))
        }
      }
    }
    void refresh()
    const timer = setInterval(() => void refresh(), 5000)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [bot.id, bot.hostId, t])
  const save = async () => {
    setBusy(true)
    setError('')
    try {
      const next = await callRuntimeRpc<State>(target, 'bots.feishu.save', {
        botId: bot.id,
        appId,
        ...(appSecret ? { appSecret } : {}),
        allowedSenderIds: people
          .split(/[\n,]+/)
          .map((id) => id.trim())
          .filter(Boolean)
      })
      setStatus(next)
      setAppSecret('')
      window.dispatchEvent(new Event('feishu-connection-changed'))
    } catch {
      setError(
        t(
          'bots.feishu.saveFailed',
          'Could not connect. Check the app credentials, bot capability, and host connection.'
        )
      )
    } finally {
      setBusy(false)
    }
  }
  const remove = async () => {
    setBusy(true)
    try {
      await callRuntimeRpc(target, 'bots.feishu.remove', { botId: bot.id })
      setAppId('')
      setAppSecret('')
      setPeople('')
      setStatus({ state: 'stopped' })
      window.dispatchEvent(new Event('feishu-connection-changed'))
    } catch {
      setError(t('bots.feishu.removeFailed', 'Could not remove the connection.'))
    } finally {
      setBusy(false)
    }
  }
  const retry = async () => {
    setBusy(true)
    try {
      await callRuntimeRpc(target, 'bots.feishu.retryUncertain', { botId: bot.id })
      setError('')
    } catch {
      setError(t('bots.feishu.retryFailed', 'Could not retry the replies.'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent scrollable>
        <DialogHeader>
          <DialogTitle>{t('bots.feishu.title', 'Connect Feishu')}</DialogTitle>
          <DialogDescription>
            {t(
              'bots.feishu.instructions',
              'Create a Feishu enterprise app, enable its bot and grant message permissions. After connecting, select long connection in the Feishu console, subscribe to im.message.receive_v1, and publish the app.'
            )}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <label className="block space-y-1 text-sm">
            {t('bots.feishu.appId', 'App ID')}
            <Input value={appId} onChange={(event) => setAppId(event.target.value)} />
          </label>
          <label className="block space-y-1 text-sm">
            {t('bots.feishu.appSecret', 'App secret')}
            <Input
              type="password"
              value={appSecret}
              onChange={(event) => setAppSecret(event.target.value)}
              autoComplete="off"
            />
          </label>
          <label className="block space-y-1 text-sm">
            {t('bots.feishu.allowedUsers', 'Allowed user open IDs')}
            <textarea
              className="border-input bg-background w-full rounded-md border p-2 text-sm"
              rows={3}
              value={people}
              onChange={(event) => setPeople(event.target.value)}
            />
          </label>
          <p className="text-muted-foreground text-xs">
            {t(
              'bots.feishu.allowedUsersHelp',
              "Enter one open ID per line. A Feishu administrator can obtain each user's open ID for this app using the contact API. Only these users can start the bot. In groups, they must mention it."
            )}
          </p>
          {status ? (
            <p className="text-muted-foreground text-sm">
              {t('bots.feishu.connection', 'Connection: {{state}}', {
                state: connectionState(t, status.state)
              })}
            </p>
          ) : null}
          {status?.error || error ? (
            <p role="alert" className="text-destructive text-sm">
              {error || (status?.error && connectionError(t, status.error))}
            </p>
          ) : null}
          {status?.uncertain ? (
            <div className="space-y-2">
              <p className="text-muted-foreground text-sm">
                {t(
                  'bots.feishu.uncertainWarning',
                  'Retrying uncertain replies can send duplicates. Check Feishu first.'
                )}
              </p>
              <Button variant="outline" disabled={busy} onClick={() => void retry()}>
                {t('bots.feishu.retryUncertain', 'Retry uncertain replies')}
              </Button>
            </div>
          ) : null}
          <FeishuUserAuth
            bot={bot}
            state={status?.userAuth}
            available={Boolean(status?.appId)}
            onChanged={async () => {
              const next = await callRuntimeRpc<State>(target, 'bots.feishu.state', {
                botId: bot.id
              })
              setStatus(next)
            }}
          />
        </div>
        <DialogFooter>
          {status?.appId ? (
            <Button variant="outline" disabled={busy} onClick={() => void remove()}>
              {t('bots.feishu.disconnect', 'Disconnect')}
            </Button>
          ) : null}
          <Button
            disabled={busy || !appId || (!appSecret && appId !== status?.appId)}
            onClick={() => void save()}
          >
            {busy
              ? t('bots.feishu.saving', 'Saving…')
              : status?.appId
                ? t('bots.feishu.save', 'Save')
                : t('bots.feishu.connect', 'Connect')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
