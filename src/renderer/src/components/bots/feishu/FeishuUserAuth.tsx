import React, { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { useTranslate } from '@/i18n/use-translate'
import { botTarget, type BotRef } from '@/lib/bot-hosts'
import { callRuntimeRpc } from '@/runtime/rpc/calls/runtime-rpc-call'

type UserAuth = 'unbound' | 'ready' | 'expired'
type Prompt = {
  flowId: string
  verificationUri: string
  userCode: string
  expiresAt: number
  intervalMs: number
}
type Poll = { state: 'pending' | 'connected' | 'expired' | 'denied' }

function validVerificationUrl(raw: string): boolean {
  try {
    const url = new URL(raw)
    return (
      url.protocol === 'https:' &&
      (url.origin === 'https://accounts.feishu.cn' || url.origin === 'https://open.feishu.cn') &&
      !url.username &&
      !url.password &&
      !url.hash
    )
  } catch {
    return false
  }
}

async function openVerification(raw: string): Promise<void> {
  if (!validVerificationUrl(raw)) {
    throw new Error('invalid_url')
  }
  await window.api.shell.openUrl(new URL(raw).toString())
}

export function FeishuUserAuth({
  bot,
  state,
  available,
  onChanged
}: {
  bot: BotRef
  state?: UserAuth
  available: boolean
  onChanged: () => Promise<void>
}): React.JSX.Element {
  const t = useTranslate()
  const [prompt, setPrompt] = useState<Prompt | null>(null)
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const changed = useRef(onChanged)
  changed.current = onChanged
  const activeFlow = useRef<string | null>(null)
  const mounted = useRef(true)
  const target = botTarget(bot)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      const flowId = activeFlow.current
      activeFlow.current = null
      if (flowId) {
        void callRuntimeRpc(target, 'bots.feishu.userAuth.cancel', { botId: bot.id, flowId }).catch(
          () => {}
        )
      }
    }
  }, [bot.id, target])

  useEffect(() => {
    if (!prompt) {
      setQrDataUrl(null)
      return
    }
    let cancelled = false
    setQrDataUrl(null)
    void (async () => {
      try {
        const { default: QRCode } = await import('qrcode/lib/browser')
        const next = await QRCode.toDataURL(prompt.verificationUri, {
          errorCorrectionLevel: 'M',
          margin: 2,
          width: 232
        })
        if (!cancelled) {
          setQrDataUrl(next)
        }
      } catch {
        if (!cancelled) {
          setQrDataUrl(null)
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [prompt])

  useEffect(() => {
    if (!prompt) {
      return
    }
    let cancelled = false
    let timer: number | undefined
    const flow = prompt
    const poll = async (): Promise<void> => {
      if (cancelled || activeFlow.current !== flow.flowId) {
        return
      }
      if (Date.now() >= flow.expiresAt) {
        activeFlow.current = null
        setPrompt(null)
        setError(t('bots.feishu.userAuth.expired', 'Authorization expired. Sign in again.'))
        return
      }
      try {
        const next = await callRuntimeRpc<Poll>(target, 'bots.feishu.userAuth.wait', {
          botId: bot.id,
          flowId: flow.flowId
        })
        if (cancelled) {
          return
        }
        if (next.state === 'pending') {
          setError('')
          timer = window.setTimeout(() => void poll(), Math.max(1000, flow.intervalMs))
          return
        }
        activeFlow.current = null
        setPrompt(null)
        if (next.state === 'connected') {
          await changed.current()
        } else {
          setError(
            next.state === 'denied'
              ? t('bots.feishu.userAuth.denied', 'Feishu authorization was denied.')
              : t('bots.feishu.userAuth.expired', 'Authorization expired. Sign in again.')
          )
        }
      } catch {
        if (!cancelled) {
          setError(
            t('bots.feishu.userAuth.pollFailed', 'Could not check Feishu authorization status.')
          )
          const remaining = flow.expiresAt - Date.now()
          if (remaining > 0) {
            timer = window.setTimeout(
              () => void poll(),
              Math.min(Math.max(1000, flow.intervalMs), remaining)
            )
          } else {
            activeFlow.current = null
            setPrompt(null)
            setError(t('bots.feishu.userAuth.expired', 'Authorization expired. Sign in again.'))
          }
        }
      }
    }
    timer = window.setTimeout(() => void poll(), Math.max(1000, flow.intervalMs))
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [bot.id, prompt, t, target])

  const cancel = async (): Promise<void> => {
    if (!prompt) {
      return
    }
    const flow = prompt
    activeFlow.current = null
    setBusy(true)
    try {
      await callRuntimeRpc(target, 'bots.feishu.userAuth.cancel', {
        botId: bot.id,
        flowId: flow.flowId
      })
    } catch {
      setError(t('bots.feishu.userAuth.cancelFailed', 'Could not cancel Feishu authorization.'))
    } finally {
      setPrompt(null)
      setBusy(false)
    }
  }

  const begin = async (): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      const next = await callRuntimeRpc<Prompt>(target, 'bots.feishu.userAuth.begin', {
        botId: bot.id
      })
      if (!validVerificationUrl(next.verificationUri)) {
        void callRuntimeRpc(target, 'bots.feishu.userAuth.cancel', {
          botId: bot.id,
          flowId: next.flowId
        }).catch(() => {})
        throw new Error('invalid_url')
      }
      if (!mounted.current) {
        void callRuntimeRpc(target, 'bots.feishu.userAuth.cancel', {
          botId: bot.id,
          flowId: next.flowId
        }).catch(() => {})
        return
      }
      activeFlow.current = next.flowId
      setPrompt(next)
    } catch {
      setError(
        t('bots.feishu.userAuth.startFailed', 'Could not start Feishu device authorization.')
      )
    } finally {
      setBusy(false)
    }
  }

  const remove = async (): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      await callRuntimeRpc(target, 'bots.feishu.userAuth.remove', { botId: bot.id })
      await onChanged()
    } catch {
      setError(
        t('bots.feishu.userAuth.removeFailed', 'Could not remove Feishu user authorization.')
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-2">
      <p className="text-sm font-medium">
        {t('bots.feishu.userAuth.title', 'Send as your Feishu user')}
      </p>
      <p className="text-muted-foreground text-xs">
        {t(
          'bots.feishu.userAuth.description',
          'Authorize the Feishu user bound to this Home so Orca messages appear as that user in Feishu.'
        )}
      </p>
      <p className="text-muted-foreground text-sm">
        {state === 'ready'
          ? t('bots.feishu.userAuth.ready', 'User authorized')
          : state === 'expired'
            ? t('bots.feishu.userAuth.expired', 'Authorization expired. Sign in again.')
            : t('bots.feishu.userAuth.unbound', 'User not authorized')}
      </p>
      {available && state !== 'ready' && !prompt ? (
        <Button variant="outline" disabled={busy} onClick={() => void begin()}>
          {t('bots.feishu.userAuth.authorize', 'Authorize Feishu user')}
        </Button>
      ) : null}
      {prompt ? (
        <div className="space-y-2 rounded-lg border border-border/60 p-3">
          {qrDataUrl ? (
            <img
              src={qrDataUrl}
              alt={t('bots.feishu.userAuth.qrAlt', 'Feishu authorization QR code')}
              className="mx-auto block"
            />
          ) : null}
          <p className="text-muted-foreground text-xs">
            {t(
              'bots.feishu.userAuth.scan',
              'Scan this code in Feishu, or open the authorization link.'
            )}
          </p>
          <Button
            variant="link"
            size="inlineText"
            onClick={() =>
              void openVerification(prompt.verificationUri).catch(() =>
                setError(
                  t('bots.feishu.userAuth.openFailed', 'Could not open the authorization link.')
                )
              )
            }
          >
            {t('bots.feishu.userAuth.openAgain', 'Open authorization link')}
          </Button>
          <p className="text-muted-foreground text-xs">
            {t('bots.feishu.userAuth.code', 'Verification code')}
          </p>
          <p className="font-mono text-sm select-all">{prompt.userCode}</p>
          <Button variant="ghost" disabled={busy} onClick={() => void cancel()}>
            {t('bots.feishu.userAuth.cancel', 'Cancel authorization')}
          </Button>
        </div>
      ) : null}
      {state === 'ready' ? (
        <Button variant="outline" disabled={busy} onClick={() => void remove()}>
          {t('bots.feishu.userAuth.remove', 'Remove user authorization')}
        </Button>
      ) : null}
      {error ? (
        <p role="alert" className="text-destructive text-sm">
          {error}
        </p>
      ) : null}
    </div>
  )
}
