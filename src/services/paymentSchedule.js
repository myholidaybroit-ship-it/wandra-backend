/* ============================================================
   Payment schedules for confirmed trips.

   A booking carries a list of instalments (label, %, amount, due date).
   One is generated automatically the moment a package becomes a booking;
   the agent can then re-shape it (add rows, move dates, change the split).

   Payments stay the single source of truth: instalments are settled in
   order against the booking's collected total, so a schedule can never
   claim more paid than the money actually received.
   ============================================================ */

const N = (v) => Number(v) || 0
const ymd = (d) => {
  const p = (x) => String(x).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}
const today = () => ymd(new Date())
const shiftDays = (iso, days) => {
  if (!iso) return ''
  const d = new Date(`${String(iso).slice(0, 10)}T00:00:00`)
  if (isNaN(d)) return ''
  d.setDate(d.getDate() + days)
  return ymd(d)
}
/** Never schedule a due date in the past — an already-late instalment is due now. */
const notBefore = (iso, floor) => (iso && floor && iso < floor ? floor : iso)

/** The default split: an advance to hold the trip, the balance before departure. */
export const DEFAULT_SCHEDULE_TEMPLATE = [
  { label: 'Advance to confirm', percent: 30, offsetDays: 0, from: 'booking' },
  { label: 'Balance before departure', percent: 70, offsetDays: -15, from: 'travel' },
]

/**
 * Build a schedule for a booking value. Percentages drive the amounts, and the
 * last row absorbs any rounding so the instalments always sum to the total.
 */
export function buildSchedule(value, { travelDate, bookingDate, template = DEFAULT_SCHEDULE_TEMPLATE } = {}) {
  const total = Math.max(0, Math.round(N(value)))
  if (!total) return []
  const start = bookingDate || today()
  const rows = template.map((t) => {
    const base = t.from === 'travel' ? travelDate : start
    const due = base ? shiftDays(base, N(t.offsetDays)) : start
    return {
      label: t.label,
      percent: N(t.percent),
      amount: Math.round(total * N(t.percent) / 100),
      dueDate: notBefore(due, start) || start,
      status: 'Due',
    }
  })
  if (!rows.length) return rows
  const diff = total - rows.reduce((s, r) => s + r.amount, 0)
  rows[rows.length - 1].amount += diff
  return rows
}

/**
 * Settle instalments against the money actually collected, oldest row first.
 * Rows the agent marked Paid by hand keep their paidDate; everything else is
 * derived, so the plan and the ledger can never drift apart.
 */
export function allocate(schedule, paid) {
  let left = Math.max(0, N(paid))
  return (schedule || []).map((row) => {
    const r = typeof row.toObject === 'function' ? row.toObject() : { ...row }
    const amt = N(r.amount)
    if (left >= amt && amt > 0) {
      left -= amt
      return { ...r, status: 'Paid', paidDate: r.paidDate || today() }
    }
    left = 0
    return { ...r, status: 'Due', paidDate: '' }
  })
}

/** Re-spread amounts after the booking value changed, keeping each row's share. */
export function resyncAmounts(schedule, value) {
  const rows = (schedule || []).map((r) => (typeof r.toObject === 'function' ? r.toObject() : { ...r }))
  const total = Math.max(0, Math.round(N(value)))
  const pctTotal = rows.reduce((s, r) => s + N(r.percent), 0)
  if (!rows.length || !total || !pctTotal) return rows
  const out = rows.map((r) => ({ ...r, amount: Math.round(total * N(r.percent) / pctTotal) }))
  out[out.length - 1].amount += total - out.reduce((s, r) => s + r.amount, 0)
  return out
}

export const scheduleTotals = (schedule) => {
  const rows = schedule || []
  const total = rows.reduce((s, r) => s + N(r.amount), 0)
  const paid = rows.filter((r) => r.status === 'Paid').reduce((s, r) => s + N(r.amount), 0)
  return { total, paid, due: total - paid, count: rows.length, paidCount: rows.filter((r) => r.status === 'Paid').length }
}

/** The next instalment still owed — what the follow-up engine chases. */
export const nextDue = (schedule) => (schedule || []).filter((r) => r.status !== 'Paid').sort((a, b) => String(a.dueDate).localeCompare(String(b.dueDate)))[0] || null
