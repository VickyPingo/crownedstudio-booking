/**
 * Per-room people splits, shared by the admin room calendar and the booking
 * detail drawer so both read and edit a multi-room booking the same way.
 *
 * Client-safe: no Supabase imports. The server-side counterpart is
 * splitPeopleAcrossRooms() in lib/roomAllocation.ts.
 */

export interface RoomShare {
  roomId: string
  people: number
}

export interface RoomCapacity {
  id: string
  capacity: number
}

/**
 * Splits a party as evenly as the rooms allow: every room gets one person
 * before any room gets a second, then the remainder goes to whichever room has
 * the most headroom left.
 *
 * Used when rooms are added to or removed from a booking. Manual per-room
 * edits are left alone — only a change to *which* rooms are in play rebalances.
 */
export function balanceAcrossRooms(rooms: RoomCapacity[], peopleCount: number): RoomShare[] {
  const counts = new Map<string, number>(rooms.map((r) => [r.id, 0]))
  let remaining = peopleCount

  // One each first, so no selected room is left empty while another doubles up.
  for (const room of rooms) {
    if (remaining <= 0) break
    if (room.capacity < 1) continue
    counts.set(room.id, 1)
    remaining -= 1
  }

  // Remainder to the room with the most space left.
  let guard = 0
  while (remaining > 0 && guard++ < 10_000) {
    const target = rooms
      .filter((r) => counts.get(r.id)! < r.capacity)
      .sort((a, b) => b.capacity - counts.get(b.id)! - (a.capacity - counts.get(a.id)!))[0]
    if (!target) break
    counts.set(target.id, counts.get(target.id)! + 1)
    remaining -= 1
  }

  return rooms.map((r) => ({ roomId: r.id, people: counts.get(r.id)! }))
}

/**
 * The per-room split actually stored for a booking.
 *
 * booking_rooms.capacity_used defaults to 1, and bookings created before that
 * was populated properly carry 1-per-room regardless of party size. So the
 * stored values are trusted only when they add up to people_count; otherwise
 * fall back to an even split, which is what the room calendar has always
 * displayed.
 */
export function resolveRoomShares(
  rows: Array<{ room_id: string; capacity_used?: number | null }>,
  peopleCount: number
): RoomShare[] {
  if (rows.length === 0) return []

  const stored = rows.map((r) => ({ roomId: r.room_id, people: r.capacity_used ?? 0 }))
  const total = stored.reduce((sum, s) => sum + s.people, 0)

  if (total === peopleCount && stored.every((s) => s.people > 0)) {
    return stored
  }

  // Even split, remainder to the earliest rooms — matches the long-standing
  // fallback in the room calendar.
  const roomCount = rows.length
  const base = Math.floor(peopleCount / roomCount)
  const remainder = peopleCount % roomCount

  return rows.map((r, index) => ({
    roomId: r.room_id,
    people: index < remainder ? base + 1 : base,
  }))
}

export interface SplitValidation {
  valid: boolean
  assigned: number
  /** Human-readable reason the split cannot be saved yet, or null when valid. */
  message: string | null
}

/** Shared validity rules for a proposed split. Mirrors the server checks in
 *  /api/admin/bookings/reassign-room so the UI never offers an invalid save. */
export function validateSplit(
  shares: RoomShare[],
  rooms: Array<{ id: string; capacity: number; roomName: string }>,
  peopleCount: number
): SplitValidation {
  const assigned = shares.reduce((sum, s) => sum + s.people, 0)

  if (shares.length === 0) {
    return { valid: false, assigned, message: 'Pick at least one room.' }
  }

  const empty = shares.filter((s) => s.people < 1)
  if (empty.length > 0) {
    const names = empty
      .map((s) => rooms.find((r) => r.id === s.roomId)?.roomName ?? 'Room')
      .join(', ')
    return { valid: false, assigned, message: `${names}: nobody assigned. Remove the room or move someone into it.` }
  }

  const over = shares
    .map((s) => ({ share: s, room: rooms.find((r) => r.id === s.roomId) }))
    .filter((x) => x.room && x.share.people > x.room.capacity)

  if (over.length > 0) {
    const detail = over
      .map((x) => `${x.room!.roomName} holds ${x.room!.capacity}, ${x.share.people} assigned`)
      .join('; ')
    return { valid: false, assigned, message: `Over capacity — ${detail}.` }
  }

  if (assigned !== peopleCount) {
    const diff = peopleCount - assigned
    return {
      valid: false,
      assigned,
      message:
        diff > 0
          ? `${diff} of ${peopleCount} still to place.`
          : `${Math.abs(diff)} too many — this booking is for ${peopleCount}.`,
    }
  }

  return { valid: true, assigned, message: null }
}
