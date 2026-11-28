import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Limit } from '../types'

const limits = atom({ plugin: 'usage-bars', key: 'limits' } as const, [] as Limit[])
const note = atom({ plugin: 'usage-bars', key: 'note' } as const, null as string | null)

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage'
const REFRESH_MS = 2 * 60 * 1000

const isFable = (kind: string) => /fable/i.test(kind)

// Order and names of the rows. The Fable row only exists when the account
// reports a Fable window, which only happens on plans that include Fable.
function pick(all: Limit[]): { label: string; limit: Limit }[] {
  const rows: { label: string; limit: Limit }[] = []
  const five = all.find(l => l.kind === 'five_hour')
  const week = all.find(l => l.kind === 'seven_day')
  const fable = all.find(l => isFable(l.kind))
  if (five) rows.push({ label: '5-hour', limit: five })
  if (week) rows.push({ label: 'Weekly', limit: week })
  if (fable) rows.push({ label: 'Fable ', limit: fable })
  return rows
}

// The plan-usage endpoint the app's usage card reads. Its `limits` list is
// what the card draws: `session` (5-hour), `weekly_all` (weekly), and one
// `weekly_scoped` row per model with its own weekly cap, named by
// `scope.model.display_name` (Fable on plans that have it). Older answers
// carry only top-level `five_hour` / `seven_day` windows.
type ApiLimit = {
  kind?: string
  percent?: number
  resets_at?: string
  scope?: { model?: { display_name?: string | null } | null } | null
}

function parseUsage(text: string): Limit[] {
  const body = JSON.parse(text) as Record<string, unknown>
  const out: Limit[] = []
  if (Array.isArray(body.limits)) {
    for (const l of body.limits as ApiLimit[]) {
      if (!l || typeof l.percent !== 'number') continue
      const model = l.scope?.model?.display_name
      const kind =
        l.kind === 'session' ? 'five_hour'
        : l.kind === 'weekly_all' ? 'seven_day'
        : model ? `weekly_${model.toLowerCase()}`
        : l.kind ?? 'other'
      out.push({ kind, percentUsed: l.percent, resetsAt: l.resets_at })
    }
  }
  for (const key of ['five_hour', 'seven_day']) {
    const w = body[key] as { utilization?: unknown; resets_at?: unknown } | null | undefined
    if (out.some(l => l.kind === key) || !w || typeof w.utilization !== 'number') continue
    out.push({
      kind: key,
      percentUsed: Math.round(w.utilization * 10) / 10,
      resetsAt: typeof w.resets_at === 'string' ? w.resets_at : undefined,
    })
  }
  return out
}

let lastFetch = 0

async function refresh($: EngineInterface) {
  const now = await $.clock.now()
  if (now - lastFetch < 30_000) return
  lastFetch = now
  let why = ''
  try {
    const auth = await $.session.authorize()
    if (!auth) {
      why = 'no Anthropic sign-in for this session'
    } else {
      const res = await $.http.fetch(USAGE_URL, {
        auth: auth.handle,
        headers: { 'anthropic-beta': 'oauth-2025-04-20' },
      })
      const got = res.ok ? parseUsage(res.text) : []
      if (got.length > 0) {
        await update($, limits, () => got)
        // a plan without a Fable limit simply gets no Fable row, and no note
        await update($, note, () => null)
        return
      }
      why = res.ok ? 'plan usage had no limits in it' : `plan usage request failed (${res.status})`
    }
  } catch (err) {
    why = `plan usage request failed: ${String(err).slice(0, 120)}`
  }
  await update($, note, () => why)
  const engine = (await $.session.usage()).rateLimits.map(l => ({ ...l }))
  if (engine.length > 0) {
    // keep a Fable reading we already had; the engine's figures never carry one
    await update($, limits, old => [...engine, ...old.filter(l => isFable(l.kind))])
  }
}

function resetText(resetsAt: string | undefined, now: number): string {
  if (!resetsAt) return ''
  const ms = Date.parse(resetsAt) - now
  if (!Number.isFinite(ms) || ms <= 0) return 'resetting'
  const mins = Math.round(ms / 60000)
  const d = Math.floor(mins / 1440)
  const h = Math.floor((mins % 1440) / 60)
  const m = mins % 60
  const left = d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`
  return `resets in ${left} · ${whenText(resetsAt)}`
}

// "Sat, Nov 29, 2:00 AM" in the computer's own time zone.
function whenText(resetsAt: string): string {
  const at = new Date(resetsAt)
  try {
    return at.toLocaleString('en-US', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    })
  } catch {
    return at.toString()
  }
}

const colorFor = (pct: number) => (pct >= 90 ? 'error' : pct >= 70 ? 'warning' : 'success')

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    lastFetch = 0
    await refresh($)
    $.clock.every(REFRESH_MS, () => refresh($))
    return result
  })

  on('session.measure', async ($, e, next) => {
    if (e.changed.includes('rateLimits')) await refresh($)
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const rows = pick(await read($, limits))
    if (rows.length === 0) return next(e)

    const why = await read($, note)
    const now = await $.clock.now()
    const { Box, Text } = $.ui.resolve(e)
    const BAR = 24

    return (
      <Box flexDirection="column">
        {rows.map(({ label, limit }) => {
          const pct = Math.max(0, Math.min(100, limit.percentUsed))
          const filled = Math.round((pct / 100) * BAR)
          return (
            <Box key={limit.kind} flexDirection="row" gap={1} alignItems="center">
              <Text bold>{label}</Text>
              <Box flexDirection="row" width={BAR} height={1} backgroundColor="subtle">
                {filled > 0 ? (
                  <Box width={filled} height={1} backgroundColor={colorFor(pct)} />
                ) : null}
              </Box>
              <Text color={colorFor(pct)}>{`${Math.round(limit.percentUsed)}%`}</Text>
              <Text dimColor>{resetText(limit.resetsAt, now)}</Text>
            </Box>
          )
        })}
        {rows.some(r => isFable(r.limit.kind)) || !why ? null : (
          <Text dimColor>{`Fable: ${why}`}</Text>
        )}
      </Box>
    )
  })
}
