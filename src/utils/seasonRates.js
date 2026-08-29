/* ============================================================
   Season-wise (date-range) rates.

   Every priced master — hotels, activities/sightseeing and transport
   routes — carries a flat "default" price plus an optional list of
   season rows: { label, from, to, …prices }. The row whose window
   contains the travel date wins; when nothing matches (or the trip has
   no date yet) the master's own flat fields are used.

   The same resolver runs on the CRM (wandra-crm/src/utils/rates.js) so
   the builder, the PDF and the server can never disagree on a price.
   ============================================================ */

const ymd = (v) => {
  if (!v) return ''
  if (typeof v === 'string') return v.slice(0, 10)
  const d = new Date(v)
  if (isNaN(d)) return ''
  const p = (x) => String(x).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** Does `date` fall inside a season row? An open end is treated as unbounded. */
export function seasonCovers(row, date) {
  const d = ymd(date)
  if (!d || !row) return false
  const from = ymd(row.from), to = ymd(row.to)
  if (from && d < from) return false
  if (to && d > to) return false
  return !!(from || to)
}

/** The season row that applies on `date` — the narrowest window wins, so a
 *  short festive block always beats a broad season it sits inside. */
export function seasonFor(rates, date) {
  const list = (rates || []).filter((r) => seasonCovers(r, date))
  if (!list.length) return null
  const span = (r) => {
    const from = ymd(r.from), to = ymd(r.to)
    if (!from || !to) return Number.MAX_SAFE_INTEGER
    return (new Date(to) - new Date(from)) || 0
  }
  return list.slice().sort((a, b) => span(a) - span(b))[0]
}

/**
 * Merge a master's flat prices with the season row that applies on `date`.
 * `fields` lists the price keys to resolve; a blank/null season value falls
 * back to the master's own value, so a season can override just one price.
 * Returns the merged prices plus `season` (the row) and `seasonLabel`.
 */
export function resolveRates(master, date, fields) {
  const out = {}
  const row = seasonFor(master?.rates, date)
  for (const f of fields) {
    const sv = row ? row[f] : null
    out[f] = sv === null || sv === undefined || sv === '' ? (master?.[f] ?? 0) : Number(sv) || 0
  }
  out.season = row || null
  out.seasonLabel = row ? (row.label || `${ymd(row.from)} → ${ymd(row.to)}`) : ''
  return out
}

export const HOTEL_RATE_FIELDS = ['buyingPrice', 'extraBedAdult', 'extraBedChild', 'childNoBed', 'infantCharge']
export const ACTIVITY_RATE_FIELDS = ['cost', 'sell', 'costChild', 'sellChild']
export const SERVICE_RATE_FIELDS = ['cost', 'sell']

export const hotelRates = (hotel, date) => resolveRates(hotel, date, HOTEL_RATE_FIELDS)
export const activityRates = (activity, date) => resolveRates(activity, date, ACTIVITY_RATE_FIELDS)
export const serviceRates = (service, date) => resolveRates(service, date, SERVICE_RATE_FIELDS)
