import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase/server'
import { getRoomUnavailabilityMap, CLEANUP_BUFFER_MINUTES } from '@/lib/roomAllocation'

/**
 * Every active room, with whether it is free for this booking's time window
 * and why not when it isn't.
 *
 * The admin room picker calls this once when it opens so it can give live
 * feedback without a round trip per click. It deliberately reuses
 * getRoomUnavailabilityMap() — the same function the allocator and the
 * reassign route use — so the picker can never offer a room the save then
 * rejects.
 */
export async function GET(request: NextRequest) {
  try {
    const supabase = supabaseAdmin
    const bookingId = request.nextUrl.searchParams.get('bookingId')

    if (!bookingId) {
      return NextResponse.json({ error: 'Missing bookingId' }, { status: 400 })
    }

    const { data: booking, error: bookingError } = await supabase
      .from('bookings')
      .select('id, start_time, end_time, people_count, status, service_slug, is_custom_booking')
      .eq('id', bookingId)
      .maybeSingle()

    if (bookingError || !booking) {
      return NextResponse.json({ error: 'Booking not found' }, { status: 404 })
    }

    let serviceArea: string | null = null
    if (!booking.is_custom_booking && booking.service_slug) {
      const { data: service } = await supabase
        .from('services')
        .select('service_area')
        .eq('slug', booking.service_slug)
        .maybeSingle()
      serviceArea = service?.service_area ?? null
    }

    const [{ data: rooms }, { data: currentRows }] = await Promise.all([
      supabase
        .from('rooms')
        .select('id, room_name, room_area, capacity, priority')
        .eq('active', true)
        .order('priority', { ascending: true }),
      supabase.from('booking_rooms').select('room_id, capacity_used').eq('booking_id', bookingId),
    ])

    const startTime = new Date(booking.start_time)
    const occupancyEnd = new Date(new Date(booking.end_time).getTime() + CLEANUP_BUFFER_MINUTES * 60000)

    const unavailable = await getRoomUnavailabilityMap(startTime, occupancyEnd, bookingId)
    const currentByRoom = new Map((currentRows || []).map((r) => [r.room_id, r.capacity_used]))

    return NextResponse.json({
      booking: {
        id: booking.id,
        peopleCount: booking.people_count,
        startTime: booking.start_time,
        endTime: booking.end_time,
        serviceArea,
        isCustomBooking: booking.is_custom_booking,
      },
      rooms: (rooms || []).map((room) => {
        const reason = unavailable.get(room.id)
        return {
          id: room.id,
          roomName: room.room_name,
          roomArea: room.room_area,
          capacity: room.capacity,
          priority: room.priority,
          available: !reason,
          conflict: reason
            ? {
                kind: reason.kind,
                label: reason.label,
                ...(reason.kind === 'booking'
                  ? { startTime: reason.startTime, endTime: reason.endTime }
                  : {}),
              }
            : null,
          // Rooms this booking already occupies, so the picker can seed itself.
          currentlyAssigned: currentByRoom.has(room.id),
          currentPeople: currentByRoom.get(room.id) ?? 0,
          matchesServiceArea:
            booking.is_custom_booking || !serviceArea || room.room_area === serviceArea,
        }
      }),
    })
  } catch (error) {
    console.error('[RoomOptions] error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
