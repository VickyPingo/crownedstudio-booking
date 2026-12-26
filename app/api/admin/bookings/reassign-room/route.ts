import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase/server'
import {
  assignRoomsToBooking,
  getRoomUnavailabilityMap,
  splitPeopleAcrossRooms,
  CLEANUP_BUFFER_MINUTES,
  type RoomAssignmentInput,
} from '@/lib/roomAllocation'

interface RequestedAssignment {
  roomId: string
  /** Optional. When omitted on any entry, the whole party is re-split across
   *  the requested rooms by capacity. */
  people?: number
}

interface ReassignRoomRequest {
  bookingId: string
  /** Legacy single-room shape. Still honoured so older callers keep working. */
  newRoomId?: string
  /** Multi-room shape — one entry per room the booking should occupy. */
  assignments?: RequestedAssignment[]
  /** Run every check and report the outcome without writing anything. */
  validateOnly?: boolean
  /** Clear every room from this booking. */
  unassign?: boolean
}

function formatTime(iso: string): string {
  return new Date(iso).toLocaleTimeString('en-ZA', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Africa/Johannesburg',
  })
}

export async function POST(request: NextRequest) {
  try {
    const supabase = supabaseAdmin
    const body = (await request.json()) as ReassignRoomRequest
    const { bookingId, newRoomId, assignments: requestedAssignments, validateOnly, unassign } = body

    if (!bookingId) {
      return NextResponse.json({ error: 'Missing bookingId' }, { status: 400 })
    }

    // ── Unassign: clear booking_rooms as well as bookings.room_id ────────────
    // Nulling room_id alone leaves the booking_rooms rows in place, and those
    // are what getRoomUnavailabilityMap() reads — so the room would stay
    // blocked by a booking that is no longer in it.
    if (unassign) {
      const cleared = await assignRoomsToBooking(bookingId, [])
      if (!cleared.success) {
        return NextResponse.json(
          { error: cleared.error || 'Failed to unassign rooms' },
          { status: 500 }
        )
      }
      return NextResponse.json({ success: true, roomName: null, roomNames: [], assignments: [] })
    }

    // ── Normalise the two accepted shapes into one list ──────────────────────
    const requested: RequestedAssignment[] =
      requestedAssignments && requestedAssignments.length > 0
        ? requestedAssignments
        : newRoomId
          ? [{ roomId: newRoomId }]
          : []

    if (requested.length === 0) {
      return NextResponse.json(
        { error: 'Provide either newRoomId or a non-empty assignments array' },
        { status: 400 }
      )
    }

    const roomIds = requested.map((a) => a.roomId)
    if (new Set(roomIds).size !== roomIds.length) {
      return NextResponse.json(
        { error: 'The same room was listed more than once' },
        { status: 400 }
      )
    }

    // ── Load the booking ─────────────────────────────────────────────────────
    const { data: booking, error: bookingError } = await supabase
      .from('bookings')
      .select('id, start_time, end_time, people_count, status')
      .eq('id', bookingId)
      .maybeSingle()

    if (bookingError || !booking) {
      return NextResponse.json({ error: 'Booking not found' }, { status: 404 })
    }

    if (!['confirmed', 'completed'].includes(booking.status)) {
      return NextResponse.json(
        { error: 'Only confirmed or completed bookings can be reassigned' },
        { status: 400 }
      )
    }

    // ── Load and check the target rooms ──────────────────────────────────────
    const { data: rooms, error: roomsError } = await supabase
      .from('rooms')
      .select('id, room_name, capacity, room_area, active, priority')
      .in('id', roomIds)

    if (roomsError || !rooms) {
      return NextResponse.json({ error: 'Failed to load target rooms' }, { status: 500 })
    }

    const missing = roomIds.filter((id) => !rooms.some((r) => r.id === id))
    if (missing.length > 0) {
      return NextResponse.json({ error: 'One or more target rooms were not found' }, { status: 404 })
    }

    const inactive = rooms.filter((r) => !r.active)
    if (inactive.length > 0) {
      return NextResponse.json(
        { error: `Not active: ${inactive.map((r) => r.room_name).join(', ')}` },
        { status: 400 }
      )
    }

    // Preserve the caller's ordering — it decides which room is primary.
    const orderedRooms = roomIds.map((id) => rooms.find((r) => r.id === id)!)

    // ── Work out the people split ────────────────────────────────────────────
    const everyEntryHasPeople = requested.every(
      (a) => typeof a.people === 'number' && Number.isFinite(a.people)
    )

    let finalAssignments: RoomAssignmentInput[]

    if (everyEntryHasPeople) {
      finalAssignments = requested.map((a) => ({ roomId: a.roomId, people: Math.trunc(a.people!) }))

      const invalid = finalAssignments.filter((a) => a.people < 1)
      if (invalid.length > 0) {
        return NextResponse.json(
          { error: 'Every assigned room must hold at least one person. Remove the room instead.' },
          { status: 400 }
        )
      }

      const total = finalAssignments.reduce((sum, a) => sum + a.people, 0)
      if (total !== booking.people_count) {
        return NextResponse.json(
          {
            error: `The split adds up to ${total} ${total === 1 ? 'person' : 'people'}, but this booking is for ${booking.people_count}.`,
          },
          { status: 400 }
        )
      }
    } else {
      // Caller gave rooms but no split — fill them by capacity, in order.
      finalAssignments = splitPeopleAcrossRooms(orderedRooms, booking.people_count)
    }

    // ── Capacity checks ──────────────────────────────────────────────────────
    const combinedCapacity = orderedRooms.reduce((sum, r) => sum + r.capacity, 0)
    if (combinedCapacity < booking.people_count) {
      return NextResponse.json(
        {
          error:
            `${orderedRooms.map((r) => r.room_name).join(' + ')} holds ${combinedCapacity} ` +
            `${combinedCapacity === 1 ? 'person' : 'people'} in total, but this booking is for ${booking.people_count}. ` +
            `Add another room.`,
        },
        { status: 409 }
      )
    }

    const overCapacity = finalAssignments
      .map((a) => ({ assignment: a, room: orderedRooms.find((r) => r.id === a.roomId)! }))
      .filter(({ assignment, room }) => assignment.people > room.capacity)

    if (overCapacity.length > 0) {
      return NextResponse.json(
        {
          error: overCapacity
            .map(
              ({ assignment, room }) =>
                `${room.room_name} holds ${room.capacity} but ${assignment.people} were assigned to it`
            )
            .join('; '),
        },
        { status: 409 }
      )
    }

    // ── Availability, checked across every requested room at once ────────────
    // The clean-up buffer is applied to this booking's end too, matching
    // allocateRoom(), so a room is not treated as free when the next booking
    // there starts immediately afterwards.
    const startTime = new Date(booking.start_time)
    const endTime = new Date(booking.end_time)
    const occupancyEnd = new Date(endTime.getTime() + CLEANUP_BUFFER_MINUTES * 60000)

    const unavailable = await getRoomUnavailabilityMap(startTime, occupancyEnd, bookingId)

    const clashes = orderedRooms
      .map((room) => ({ room, reason: unavailable.get(room.id) }))
      .filter((c) => c.reason)

    if (clashes.length > 0) {
      return NextResponse.json(
        {
          error: clashes
            .map(({ room, reason }) =>
              reason!.kind === 'booking'
                ? `${room.room_name} is taken by ${reason!.label} (${formatTime(reason!.startTime)}–${formatTime(reason!.endTime)})`
                : `${room.room_name} is blocked (${reason!.label})`
            )
            .join('; '),
          clashes: clashes.map(({ room, reason }) => ({
            roomId: room.id,
            roomName: room.room_name,
            reason: reason!.label,
          })),
        },
        { status: 409 }
      )
    }

    const roomNames = orderedRooms.map((r) => r.room_name)

    if (validateOnly) {
      return NextResponse.json({
        success: true,
        valid: true,
        roomName: roomNames[0],
        roomNames,
        assignments: finalAssignments,
      })
    }

    // ── Persist ──────────────────────────────────────────────────────────────
    const result = await assignRoomsToBooking(
      bookingId,
      finalAssignments.map((a) => a.roomId),
      finalAssignments
    )

    if (!result.success) {
      return NextResponse.json(
        { error: result.error || 'Failed to reassign room' },
        { status: 500 }
      )
    }

    return NextResponse.json({
      success: true,
      // Kept singular for older callers that read data.roomName.
      roomName: roomNames.join(' + '),
      roomNames,
      assignments: finalAssignments,
    })
  } catch (error) {
    console.error('[ReassignRoom] error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
