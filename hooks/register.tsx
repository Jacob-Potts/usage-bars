import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Limit } from '../types'

const limits = atom({ plugin: 'usage-bars', key: 'limits' } as const, [] as Limit[])
const note = atom({ plugin: 'usage-bars', key: 'note' } as const, null as string | null)

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage'
// How often an open chat asks for fresh figures. Every chat on the computer
// shares one reading (kept in the mod's store), so more chats do not mean more
// requests: a chat whose reading is younger than SHARED_FRESH_MS just uses it.
const REFRESH_MS = 5 * 60 * 1000
const SHARED_FRESH_MS = 2 * 60 * 1000

const isFable = (kind: string) => /fable/i.test(kind)

// Order and names of the rows. The Fable row only exists when the account
// reports a Fable window, which only happens on plans that include Fable.
function pick(all: Limit[]): { label: string; limit: Limit }[] {
  const rows: { label: string; limit: Limit }[] = []
  const five = all.find(l => l.kind === 'five_hour')
  const week = all.find(l => l.kind === 'seven_day')
  const fable = all.find(l => isFable(l.kind))
  if (five) rows.push({ label: '5-hour limit', limit: five })
  if (week) rows.push({ label: 'Weekly · all models', limit: week })
  if (fable) rows.push({ label: 'Weekly · Fable', limit: fable })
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

const SAVED_KEY = 'lastReading'
const BACKOFF_KEY = 'backoff'
// A saved reading older than a week has no window still running in it.
const SAVED_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const BACKOFF_FIRST_MS = 2 * 60 * 1000
const BACKOFF_MAX_MS = 30 * 60 * 1000

type Saved = { at: number; limits: Limit[] }
type Backoff = { until: number; waitMs: number }

// The reading every chat shares, without windows that have reset since.
async function getSaved($: EngineInterface, now: number): Promise<Saved | null> {
  try {
    const saved = (await $.store.get(SAVED_KEY)) as Partial<Saved> | undefined
    if (!saved || !Array.isArray(saved.limits) || typeof saved.at !== 'number') return null
    if (now - saved.at > SAVED_MAX_AGE_MS) return null
    const kept = saved.limits.filter(
      l =>
        l &&
        typeof l.kind === 'string' &&
        typeof l.percentUsed === 'number' &&
        !(l.resetsAt && Date.parse(l.resetsAt) <= now),
    )
    return kept.length > 0 ? { at: saved.at, limits: kept } : null
  } catch {
    return null
  }
}

async function getBackoff($: EngineInterface): Promise<Backoff | null> {
  try {
    const b = (await $.store.get(BACKOFF_KEY)) as Partial<Backoff> | undefined
    return b && typeof b.until === 'number' && typeof b.waitMs === 'number'
      ? { until: b.until, waitMs: b.waitMs }
      : null
  } catch {
    return null
  }
}

async function showSaved($: EngineInterface) {
  const saved = await getSaved($, await $.clock.now())
  if (saved) await update($, limits, old => (old.length > 0 ? old : saved.limits))
}

async function apply($: EngineInterface, got: Limit[]) {
  await update($, limits, () => got)
  // a plan without a Fable limit simply gets no Fable row, and no note
  await update($, note, () => null)
}

// When the endpoint can't be asked: the engine's own 5-hour and weekly
// figures, plus the last Fable reading any chat saved.
async function fallback($: EngineInterface, saved: Saved | null, why: string) {
  const engine = (await $.session.usage()).rateLimits.map(l => ({ ...l }))
  const savedFable = saved?.limits.filter(l => isFable(l.kind)) ?? []
  await update($, limits, old => {
    const base = engine.length > 0 ? engine : old.filter(l => !isFable(l.kind))
    const fable = old.filter(l => isFable(l.kind))
    return [...base, ...(fable.length > 0 ? fable : savedFable)]
  })
  // say why only where the Fable row is missing and waiting won't fix it
  const hasFable = (await read($, limits)).some(l => isFable(l.kind))
  await update($, note, () => (hasFable || !why ? null : why))
}

async function refresh($: EngineInterface) {
  const now = await $.clock.now()
  if (now - lastFetch < 30_000) return
  lastFetch = now

  const saved = await getSaved($, now)
  if (saved && now - saved.at < SHARED_FRESH_MS) {
    // another chat (or this one) asked a moment ago
    await apply($, saved.limits)
    return
  }
  const backoff = await getBackoff($)
  if (backoff && backoff.until > now) {
    // the endpoint asked us to slow down; wait it out quietly
    await fallback($, saved, '')
    return
  }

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
        await apply($, got)
        // shared with every chat, and drawn the moment the next one opens
        await $.store.set(SAVED_KEY, { at: now, limits: got }).catch(() => {})
        await $.store.delete(BACKOFF_KEY).catch(() => {})
        return
      }
      if (res.status === 429 || res.status >= 500) {
        // too many requests or a hiccup: wait longer each time, as the
        // endpoint's Retry-After says where it says
        const retryHeader = res.headers['retry-after'] ?? res.headers['Retry-After']
        const retrySec = Number(retryHeader)
        const waitMs = Math.min(
          BACKOFF_MAX_MS,
          Math.max(
            backoff ? backoff.waitMs * 2 : BACKOFF_FIRST_MS,
            Number.isFinite(retrySec) ? retrySec * 1000 : 0,
          ),
        )
        await $.store.set(BACKOFF_KEY, { until: now + waitMs, waitMs }).catch(() => {})
      } else {
        why = res.ok ? 'plan usage had no limits in it' : `plan usage request failed (${res.status})`
      }
    }
  } catch (err) {
    why = `plan usage request failed: ${String(err).slice(0, 120)}`
  }
  await fallback($, saved, why)
}

function resetText(resetsAt: string | undefined, now: number): string {
  if (!resetsAt) return ''
  const ms = Date.parse(resetsAt) - now
  if (!Number.isFinite(ms) || ms <= 0) return 'Resetting'
  const mins = Math.round(ms / 60000)
  const d = Math.floor(mins / 1440)
  const h = Math.floor((mins % 1440) / 60)
  const m = mins % 60
  const left = d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`
  return `Resets in ${left} · ${whenText(resetsAt)}`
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

// Blue like the usage card; amber past 70%, red past 90%.
const fillFor = (pct: number) => (pct >= 90 ? '#d9534f' : pct >= 70 ? '#d9a43b' : '#3b74d9')
const TRACK = '#3a3a3c'

// A thin rounded bar, drawn as a picture on the app surfaces; it scales to
// the band's width, keeping its 1200:10 shape (about 5 px tall at 700 px wide).
function barSvg(pct: number): string {
  const w = 1200
  const h = 10
  const fill = pct <= 0 ? 0 : Math.max(h, (pct / 100) * w)
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">` +
    `<rect width="${w}" height="${h}" rx="${h / 2}" fill="${TRACK}"/>` +
    (fill > 0 ? `<rect width="${fill.toFixed(1)}" height="${h}" rx="${h / 2}" fill="${fillFor(pct)}"/>` : '') +
    `</svg>`
  )
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    lastFetch = 0
    // Draw the last reading right away (a new or reopened chat shows its bars
    // before the first message), then fetch fresh figures without holding up
    // the chat's start.
    await showSaved($)
    void refresh($)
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
    const ui = $.ui.resolve(e)
    const { Box, Text } = ui
    const Svg = 'Svg' in ui ? ui.Svg : undefined

    return (
      <Box flexDirection="column" width="100%" gap={1}>
        {rows.map(({ label, limit }) => {
          const pct = Math.max(0, Math.min(100, limit.percentUsed))
          return (
            <Box key={limit.kind} flexDirection="column" width="100%">
              <Box flexDirection="row" width="100%" justifyContent="space-between">
                <Text>{label}</Text>
                <Box flexDirection="row" gap={1}>
                  <Text dimColor>{resetText(limit.resetsAt, now)}</Text>
                  <Text>{`${Math.round(limit.percentUsed)}%`}</Text>
                </Box>
              </Box>
              {Svg ? (
                <Svg source={barSvg(pct)} alt={`${label}: ${Math.round(pct)}% used`} />
              ) : (
                <Box flexDirection="row" width="100%" height={1} backgroundColor={TRACK}>
                  {pct > 0 ? (
                    <Box width={`${pct}%`} height={1} backgroundColor={fillFor(pct)} />
                  ) : null}
                </Box>
              )}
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
