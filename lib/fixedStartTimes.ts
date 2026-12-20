import { supabaseAdmin } from '@/lib/supabase/server'
import { isActiveBooking } from '@/lib/bookingFilters'
import { BOOKING_BUFFER_MINUTES } from '@/lib/timeSlots'
import { msToTimeString } from '@/lib/controlledScheduling'

/**
 * Fixed online start times per room area, managed in the `booking_start_times`
 * table (Supabase). If an area has no active rows, the public booking flow uses
 * the old flexible 10-minute slots for that area.
 *
 * Fallback: if the table can't be read, treatment rooms use the agreed default
 * times so the booking page never silently reverts to free-form times.
 */
const DEFAULT_FIXED_START_TIMES: Record<string, string[]> = {
  treatment: ['08:30', '10:10', '12:40', '15:00'],
}

/** Services that keep their own scheduling rules (evening slots). */
export const FIXED_TIME_EXEMPT_SLUGS = new Set(['crowned-night-a', 'crowned-night-b'])

export async function getFixedStartTimes(
  roomArea: string,
  supabase: typeof supabaseAdmin = supabaseAdmin
): Promise<string[]> {
  const { data, error } = await supabase
    .from('booking_start_times')
    .select('start_time')
    .eq('room_area', roomArea)
    .eq('active', true)
    .order('start_time', { ascending: true })

  if (error) {
    console.error('[FixedStartTimes] Failed to load start times, using defaults:', error)
    return DEFAULT_FIXED_START_TIMES[roomArea] ?? []
  }

  return (data || []).map((row: { start_time: string }) => String(row.start_time).slice(0, 5))
}

/**
 * Start times a booking may legitimately be created on: the fixed times for the
 * area, plus the follow-on times created by that day's existing bookings (each
 * booking's end + clean-up buffer, rounded up to 5 minutes).
 *
 * Mirrors findFixedTimeSlotsStrictFill() in lib/controlledScheduling.ts. The
 * room-level conflict check is still done by allocateRoom(); this only stops a
 * start time that was never offered from being posted straight to the API.
 *
 * Returns [] when the area has no fixed times (those areas keep flexible slots).
 */
export async function getAllowedStartTimes(
  date: string,
  roomArea: string,
  supabase: typeof supabaseAdmin = supabaseAdmin
): Promise<string[]> {
  const fixed = await getFixedStartTimes(roomArea, supabase)
  if (fixed.length === 0) return []

  const { data, error } = await supabase
    .from('bookings')
    .select('end_time, status, payment_expires_at')
    .gte('start_time', new Date(`${date}T00:00:00+02:00`).toISOString())
    .lte('start_time', new Date(`${date}T23:59:59.999+02:00`).toISOString())

  if (error) {
    console.error('[FixedStartTimes] Could not load bookings for follow-on times:', error)
    return fixed
  }

  const GRID_MS = 5 * 60 * 1000
  const followOn = (data || [])
    .filter((b: { status: string; payment_expires_at?: string | null }) =>
      isActiveBooking(b.status, b.payment_expires_at)
    )
    .map((b: { end_time: string }) => new Date(b.end_time).getTime())
    .filter((ms: number) => Number.isFinite(ms))
    .map((ms: number) => Math.ceil((ms + BOOKING_BUFFER_MINUTES * 60 * 1000) / GRID_MS) * GRID_MS)
    .map((ms: number) => msToTimeString(ms))
    .filter((t: string) => /^\d{2}:\d{2}$/.test(t))

  return Array.from(new Set([...fixed, ...followOn])).sort()
}
