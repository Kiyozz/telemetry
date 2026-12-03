import { createHmac } from 'node:crypto'

import { Prisma } from '@/generated/prisma/client'
import { prisma } from '@/lib/db'
import { databaseUrl } from '@/lib/database-url'

/**
 * Fixed-window limits per client address. A Papyrus Compiler App session sends a handful of events,
 * so these only stop a script that floods the database with the app key read from the binary.
 */
export const EVENT_LIMITS = [
  { name: 'minute', windowMs: 60_000, max: 30 },
  { name: 'hour', windowMs: 3_600_000, max: 300 },
] as const

export type RateLimitResult = { limited: false } | { limited: true; retryAfter: number }

/** On Vercel, `x-real-ip` is the client address; `x-forwarded-for` covers other proxies. */
export function clientAddress(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
  return request.headers.get('x-real-ip')?.trim() || forwarded || 'unknown'
}

/**
 * The address is never stored: the key is an HMAC of it and of the window, so a key can't be
 * linked to the same address in another window, and rows are deleted as soon as their window ends.
 */
function counterKey(address: string, limit: (typeof EVENT_LIMITS)[number], windowStart: number): string {
  const secret = process.env.RATE_LIMIT_SECRET || databaseUrl()
  const hash = createHmac('sha256', secret).update(`${limit.name}:${windowStart}:${address}`).digest('base64url')
  return `${limit.name}:${hash}`
}

export async function limitEvents(request: Request, now = Date.now()): Promise<RateLimitResult> {
  const address = clientAddress(request)
  const counters = EVENT_LIMITS.map(limit => {
    const windowStart = Math.floor(now / limit.windowMs) * limit.windowMs
    return { limit, key: counterKey(address, limit, windowStart), expiresAt: new Date(windowStart + limit.windowMs) }
  })

  try {
    // One round trip: drop ended windows, then count this request in every window. The margin keeps the
    // purge away from the rows this statement increments, even when the clocks drift apart a little.
    const values = counters.map(({ key, expiresAt }) => Prisma.sql`(${key}, 1, ${expiresAt})`)
    const rows = await prisma.$queryRaw<{ key: string; count: number }[]>`
      WITH purge AS (DELETE FROM rate_limits WHERE expires_at < now() - interval '1 minute')
      INSERT INTO rate_limits (key, count, expires_at)
      VALUES ${Prisma.join(values)}
      ON CONFLICT (key) DO UPDATE SET count = rate_limits.count + 1
      RETURNING key, count
    `
    const counts = new Map(rows.map(row => [row.key, row.count]))
    const exceeded = counters.filter(({ limit, key }) => (counts.get(key) ?? 0) > limit.max)

    if (exceeded.length === 0) {
      return { limited: false }
    }

    const resetAt = Math.max(...exceeded.map(({ expiresAt }) => expiresAt.getTime()))
    return { limited: true, retryAfter: Math.max(1, Math.ceil((resetAt - now) / 1000)) }
  } catch (error) {
    // Losing the limit for a moment is better than losing events, e.g. before the migration is applied.
    console.error('rate limit unavailable', error)
    return { limited: false }
  }
}
