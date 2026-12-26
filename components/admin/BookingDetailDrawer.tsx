'use client'

import { useState, useEffect } from 'react'
import { supabase } from '@/lib/supabase/client'
import type { BookingStatus } from '@/types/admin'
import { getTodayDate } from '@/lib/timeSlots'
import { balanceAcrossRooms, resolveRoomShares, validateSplit, type RoomShare } from '@/lib/roomSplit'
import { getPaymentState, PAYMENT_STATE_LABELS, PAYMENT_STATE_STYLES } from '@/lib/paymentState'
import { writeAuditLog } from '@/lib/auditLog'

interface BookingDetailDrawerProps {
  bookingId: string | null
  onClose: () => void
  onUpdate: () => void
}

interface BookingData {
  id: string
  customer_id: string | null
  service_slug: string | null
  is_custom_booking: boolean
  is_manual_booking: boolean
  custom_booking_name: string | null
  custom_duration_minutes: number | null
  custom_price: number | null
  voucher_id: string | null
  room_id: string | null
  people_count: number
  status: string
  start_time: string
  end_time: string
  total_price: number
  deposit_due: number
  balance_paid: number
  no_payment_required: boolean
  voucher_code: string | null
  voucher_discount: number
  allergies: string | null
  massage_pressure: string | null
  medical_history: string | null
  customer_date_of_birth: string | null
  pressure_preferences: Record<string, string> | null
  is_pregnant: boolean
  pricing_option_name: string | null
  terms_accepted: boolean | null
  terms_accepted_at: string | null
  customer?: {
    id: string
    full_name: string
    email: string | null
    phone: string | null
    date_of_birth: string | null
  } | null
  service?: {
    name: string
    category: string | null
    duration_minutes: number
    service_area: string | null
  } | null
  voucher?: {
    code: string
    discount_type: string
    discount_value: number
  } | null
  room?: {
    id: string
    room_name: string
    room_area: string
    capacity: number
  } | null
  assigned_rooms?: Array<{
    id: string
    room_name: string
    room_area: string
    capacity: number
    priority: number
    people: number
  }>
  booking_upsells: Array<{
    upsell_id: string
    quantity: number
    price_total: number
    person_number: number | null
    duration_added_minutes: number
    upsell_name?: string
    upsell_slug?: string
  }>
  booking_notes: Array<{
    id: string
    note: string
    created_at: string
    created_by: string | null
    note_type?: string
    metadata?: {
      old_start_time?: string
      old_end_time?: string
      new_start_time?: string
      new_end_time?: string
    }
  }>
  payment_transactions: Array<{
    id: string
    status: string
    amount: number
    created_at: string
  }>
}

interface AuditLogEntry {
  id: string
  booking_id: string
  action_type: string
  changed_by_admin_id: string | null
  changed_by_name: string | null
  details_json: Record<string, unknown> | null
  created_at: string
}

const STATUS_OPTIONS: { value: BookingStatus; label: string; color: string }[] = [
  { value: 'pending_payment', label: 'Pending Payment', color: 'bg-amber-100 text-amber-800' },
  { value: 'confirmed', label: 'Confirmed', color: 'bg-blue-100 text-blue-800' },
  { value: 'completed', label: 'Completed', color: 'bg-green-100 text-green-800' },
  { value: 'cancelled', label: 'Cancelled', color: 'bg-red-100 text-red-800' },
  { value: 'no_show', label: 'No-show', color: 'bg-gray-100 text-gray-800' },
]

/** A room as returned by /api/admin/bookings/room-options — the room plus
 *  whether it is free for this booking's time window. */
interface RoomOption {
  id: string
  roomName: string
  roomArea: string
  capacity: number
  priority: number
  available: boolean
  conflict: {
    kind: 'booking' | 'time_block'
    label: string
    startTime?: string
    endTime?: string
  } | null
  currentlyAssigned: boolean
  currentPeople: number
  matchesServiceArea: boolean
}

const NON_EDITABLE_STATUSES: BookingStatus[] = ['expired', 'cancelled_expired']

export function BookingDetailDrawer({ bookingId, onClose, onUpdate }: BookingDetailDrawerProps) {
  const [booking, setBooking] = useState<BookingData | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [newNote, setNewNote] = useState('')
  const [addingNote, setAddingNote] = useState(false)
  const [updatingStatus, setUpdatingStatus] = useState(false)
  const [showReschedule, setShowReschedule] = useState(false)
  const [rescheduleDate, setRescheduleDate] = useState('')
  const [rescheduleTime, setRescheduleTime] = useState('')
  const [markingBalancePaid, setMarkingBalancePaid] = useState(false)
const [manualAmount, setManualAmount] = useState('')
const [addingPayment, setAddingPayment] = useState(false)
  const [showRoomSelect, setShowRoomSelect] = useState(false)
  const [updatingRoom, setUpdatingRoom] = useState(false)
  const [roomOptions, setRoomOptions] = useState<RoomOption[]>([])
  const [loadingRoomOptions, setLoadingRoomOptions] = useState(false)
  const [roomSelection, setRoomSelection] = useState<RoomShare[]>([])
  const [roomError, setRoomError] = useState<string | null>(null)
  const [auditLog, setAuditLog] = useState<AuditLogEntry[]>([])
  const [loadingAudit, setLoadingAudit] = useState(false)

  useEffect(() => {
    if (bookingId) {
      // Reset the room picker so a previously opened booking's rooms and
      // availability can never carry over into this one.
      setShowRoomSelect(false)
      setRoomSelection([])
      setRoomOptions([])
      setRoomError(null)

      void fetchBooking()
      void fetchAuditLog()
    }
  }, [bookingId])

  const fetchBooking = async () => {
    if (!bookingId) return

    setLoading(true)
    setError(null)

    try {
      const { data: bookingData, error: bookingError } = await supabase
        .from('bookings')
        .select('*')
        .eq('id', bookingId)
        .maybeSingle()

      if (bookingError) {
        console.error('Booking query failed:', bookingError)
        setError(`Failed to load booking: ${bookingError.message}`)
        setLoading(false)
        return
      }

      if (!bookingData) {
        setError('Booking not found')
        setLoading(false)
        return
      }

      const [customerRes, serviceRes, voucherRes, roomRes, bookingRoomsRes, upsellsRes, notesRes, paymentsRes] =
        await Promise.all([
          bookingData.customer_id
            ? supabase
                .from('customers')
                .select('id, full_name, email, phone, date_of_birth')
                .eq('id', bookingData.customer_id)
                .maybeSingle()
            : { data: null, error: null },
          bookingData.service_slug
            ? supabase
                .from('services')
                .select('name, category, duration_minutes, service_area')
                .eq('slug', bookingData.service_slug)
                .maybeSingle()
            : { data: null, error: null },
          bookingData.voucher_id
            ? supabase
                .from('vouchers')
                .select('code, discount_type, discount_value')
                .eq('id', bookingData.voucher_id)
                .maybeSingle()
            : { data: null, error: null },
          bookingData.room_id
            ? supabase
                .from('rooms')
                .select('id, room_name, room_area, capacity')
                .eq('id', bookingData.room_id)
                .maybeSingle()
            : { data: null, error: null },
          supabase.from('booking_rooms').select('room_id, capacity_used').eq('booking_id', bookingId),
          supabase
            .from('booking_upsells')
            .select('upsell_id, quantity, price_total, person_number, duration_added_minutes')
            .eq('booking_id', bookingId),
          supabase
            .from('booking_notes')
            .select('id, note, created_at, created_by, note_type, metadata')
            .eq('booking_id', bookingId)
            .order('created_at', { ascending: false }),
          supabase
            .from('payment_transactions')
            .select('id, status, amount, created_at')
            .eq('booking_id', bookingId)
            .order('created_at', { ascending: false }),
        ])

      let upsellsWithNames = upsellsRes.data || []
      if (upsellsRes.data && upsellsRes.data.length > 0) {
        const upsellIds = [...new Set(upsellsRes.data.map((u) => u.upsell_id))]
        const { data: upsellData } = await supabase.from('upsells').select('id, name, slug').in('id', upsellIds)
        const upsellMap = new Map((upsellData || []).map((u) => [u.id, u]))
        upsellsWithNames = upsellsRes.data.map((u) => ({
          ...u,
          upsell_name: upsellMap.get(u.upsell_id)?.name,
          upsell_slug: upsellMap.get(u.upsell_id)?.slug,
        }))
      }

      let assignedRooms: Array<{
        id: string
        room_name: string
        room_area: string
        capacity: number
        priority: number
        people: number
      }> = []

      if (bookingRoomsRes.data && bookingRoomsRes.data.length > 0) {
        const roomIds = bookingRoomsRes.data.map((br) => br.room_id)
        const { data: roomsData } = await supabase
          .from('rooms')
          .select('id, room_name, room_area, capacity, priority')
          .in('id', roomIds)
          .order('priority', { ascending: true })

        const shares = resolveRoomShares(bookingRoomsRes.data, bookingData.people_count)
        const peopleByRoom = new Map(shares.map((sh) => [sh.roomId, sh.people]))

        assignedRooms = (
          (roomsData as Array<{
            id: string
            room_name: string
            room_area: string
            capacity: number
            priority: number
          }>) || []
        ).map((room) => ({ ...room, people: peopleByRoom.get(room.id) ?? 0 }))
      } else if (bookingData.room_id && roomRes.data) {
        assignedRooms = [{ ...roomRes.data, priority: 0, people: bookingData.people_count }]
      }
if (paymentsRes.error) {
  console.error('Payments fetch failed:', paymentsRes.error)
}
      const enrichedBooking: BookingData = {
        ...bookingData,
        customer: customerRes.data || undefined,
        service: serviceRes.data || undefined,
        voucher: voucherRes.data || undefined,
        room: roomRes.data || undefined,
        assigned_rooms: assignedRooms,
        booking_upsells: upsellsWithNames,
        booking_notes: notesRes.data || [],
        payment_transactions: paymentsRes.data || [],
      }

      setBooking(enrichedBooking)
    } catch (err) {
      console.error('Unexpected error fetching booking:', err)
      setError('An unexpected error occurred')
    } finally {
      setLoading(false)
    }
  }

  /** Loads every active room together with whether it is free for this
   *  booking's window. Called when the picker opens, and again after a save,
   *  so the availability shown is never stale. */
  const fetchRoomOptions = async (): Promise<RoomOption[]> => {
    if (!bookingId) return []

    setLoadingRoomOptions(true)
    try {
      const res = await fetch(`/api/admin/bookings/room-options?bookingId=${bookingId}`)
      const data = await res.json()

      if (!res.ok) {
        setRoomError(data.error || 'Could not load room availability')
        return []
      }

      setRoomOptions(data.rooms as RoomOption[])
      return data.rooms as RoomOption[]
    } catch {
      setRoomError('Network error — could not load room availability')
      return []
    } finally {
      setLoadingRoomOptions(false)
    }
  }

 const fetchAuditLog = async () => {
  if (!bookingId) return

  setLoadingAudit(true)
  const { data } = await supabase
    .from('booking_audit_log')
    .select('*')
    .eq('booking_id', bookingId)
    .order('created_at', { ascending: true })

  setAuditLog((data as AuditLogEntry[]) || [])
  setLoadingAudit(false)
}

const roomsById = new Map(roomOptions.map((r) => [r.id, r]))

  const selectionRooms = roomSelection
    .map((share) => roomsById.get(share.roomId))
    .filter((r): r is RoomOption => Boolean(r))

  const splitState = validateSplit(
    roomSelection,
    selectionRooms.map((r) => ({ id: r.id, capacity: r.capacity, roomName: r.roomName })),
    booking?.people_count ?? 0
  )

  const openRoomPicker = async () => {
    setRoomError(null)
    setShowRoomSelect(true)

    const options = await fetchRoomOptions()

    // Seed from what the booking already occupies so "Change" starts from the
    // current state rather than a blank slate.
    const current = options
      .filter((r) => r.currentlyAssigned)
      .map((r) => ({ roomId: r.id, people: r.currentPeople }))

    if (current.length > 0 && booking) {
      const total = current.reduce((sum, c) => sum + c.people, 0)
      // Capacities must come from the freshly fetched `options`, not from the
      // roomsById map — that is derived from state which has not re-rendered yet
      // at this point, so it would still be empty on the first open.
      const capacityOf = (roomId: string) => options.find((o) => o.id === roomId)?.capacity ?? 1

      // Stored capacity_used is unreliable on older bookings — rebalance when
      // it doesn't add up rather than opening on an invalid split.
      setRoomSelection(
        total === booking.people_count && current.every((c) => c.people > 0)
          ? current
          : balanceAcrossRooms(
              current.map((c) => ({ id: c.roomId, capacity: capacityOf(c.roomId) })),
              booking.people_count
            ).filter((sh) => sh.people > 0)
      )
    } else {
      setRoomSelection([])
    }
  }

  const closeRoomPicker = () => {
    setShowRoomSelect(false)
    setRoomSelection([])
    setRoomError(null)
  }

  /** Adding or removing a room rebalances the party across whatever is now
   *  selected. Per-room tweaks are made with the steppers and are left alone. */
  const toggleRoom = (roomId: string) => {
    if (!booking) return
    setRoomError(null)

    const isSelected = roomSelection.some((s) => s.roomId === roomId)
    const nextIds = isSelected
      ? roomSelection.filter((s) => s.roomId !== roomId).map((s) => s.roomId)
      : [...roomSelection.map((s) => s.roomId), roomId]

    const nextRooms = nextIds
      .map((id) => roomsById.get(id))
      .filter((r): r is RoomOption => Boolean(r))
      .map((r) => ({ id: r.id, capacity: r.capacity }))

    setRoomSelection(balanceAcrossRooms(nextRooms, booking.people_count))
  }

  const setRoomPeople = (roomId: string, people: number) => {
    const room = roomsById.get(roomId)
    if (!room) return
    const clamped = Math.max(0, Math.min(people, room.capacity))
    setRoomError(null)
    setRoomSelection((prev) =>
      clamped === 0
        ? prev.filter((s) => s.roomId !== roomId)
        : prev.map((s) => (s.roomId === roomId ? { ...s, people: clamped } : s))
    )
  }

  const handleSaveRooms = async () => {
    if (!booking || !splitState.valid) return

    setUpdatingRoom(true)
    setRoomError(null)

    const previousRoomNames = (booking.assigned_rooms || []).map((r) => r.room_name)

    try {
      const res = await fetch('/api/admin/bookings/reassign-room', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bookingId: booking.id, assignments: roomSelection }),
      })

      const data = await res.json()

      if (!res.ok || !data.success) {
        setRoomError(data.error || 'Failed to update rooms')
        // Availability may have moved under us — refresh so the picker shows why.
        await fetchRoomOptions()
        return
      }

      await writeAuditLog(booking.id, 'room_changed', {
        from: previousRoomNames.join(', ') || 'unassigned',
        to: (data.roomNames as string[]).join(', '),
        split: roomSelection
          .map((s) => `${roomsById.get(s.roomId)?.roomName ?? 'Room'}: ${s.people}`)
          .join(', '),
      })

      await fetchBooking()
      await fetchAuditLog()
      onUpdate()
      closeRoomPicker()
    } catch {
      setRoomError('Network error — room update failed')
    } finally {
      setUpdatingRoom(false)
    }
  }

  const handleUnassignRooms = async () => {
    if (!booking) return

    setUpdatingRoom(true)
    setRoomError(null)

    const previousRoomNames = (booking.assigned_rooms || []).map((r) => r.room_name)

    try {
      const res = await fetch('/api/admin/bookings/reassign-room', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bookingId: booking.id, unassign: true }),
      })

      const data = await res.json()

      if (!res.ok || !data.success) {
        setRoomError(data.error || 'Failed to unassign rooms')
        return
      }

      await writeAuditLog(booking.id, 'room_changed', {
        from: previousRoomNames.join(', ') || 'unknown',
        to: 'unassigned',
      })

      await fetchBooking()
      await fetchAuditLog()
      onUpdate()
      closeRoomPicker()
    } catch {
      setRoomError('Network error — room update failed')
    } finally {
      setUpdatingRoom(false)
    }
  }
const handleStatusChange = async (newStatus: BookingStatus) => {
  if (!booking) return

  setUpdatingStatus(true)
  const previousStatus = booking.status

  try {
    const { data, error } = await supabase
  .from('bookings')
  .update({ status: newStatus })
  .eq('id', booking.id)
  .select('id, status')
  .single()

if (error) {
  console.error('Failed to update booking status:', error)
  alert(`Failed to update booking status: ${error.message}`)
  return
}

if (!data || data.status !== newStatus) {
  console.error('Booking status did not actually change:', data)
  alert('Status update did not apply to the booking record.')
  return
}

    setBooking(prev => prev ? { ...prev, status: newStatus } : prev)
    
    const actionTypeMap: Partial<Record<BookingStatus, import('@/lib/auditLog').AuditActionType>> = {
      cancelled: 'cancelled',
      completed: 'completed',
      no_show: 'no_show',
    }

    const actionType = actionTypeMap[newStatus] || 'status_changed'

    await writeAuditLog(booking.id, actionType, {
      from: previousStatus,
      to: newStatus,
    })

    await fetchBooking()
await fetchAuditLog()
onUpdate?.()
  } catch (err) {
    console.error('Unexpected error updating booking status:', err)
    alert('An unexpected error occurred while updating the booking status')
  } finally {
    setUpdatingStatus(false)
  }
}

  const handleAddNote = async () => {
    if (!booking || !newNote.trim()) return

    setAddingNote(true)
    const {
      data: { user },
    } = await supabase.auth.getUser()

    const { error } = await supabase.from('booking_notes').insert({
      booking_id: booking.id,
      note: newNote.trim(),
      created_by: user?.id || null,
    })

    if (!error) {
      await writeAuditLog(booking.id, 'note_added', {
        note_preview: newNote.trim().slice(0, 100),
      })

      setNewNote('')
      await fetchBooking()
      await fetchAuditLog()
    }

    setAddingNote(false)
  }

  const handleReschedule = async () => {
    if (!booking || !rescheduleDate || !rescheduleTime) return

    const timeInMinutes = parseInt(rescheduleTime.split(':')[0]) * 60 + parseInt(rescheduleTime.split(':')[1])
    const latestStartMinutes = 17 * 60 + 30

    if (timeInMinutes > latestStartMinutes) {
      alert('Booking start time cannot be later than 17:30')
      return
    }

    const oldStartTime = booking.start_time
    const oldEndTime = booking.end_time

    const newStartTime = `${rescheduleDate}T${rescheduleTime}:00+02:00`
    const startDate = new Date(newStartTime)

    const baseDuration = booking.is_custom_booking
      ? (booking.custom_duration_minutes || 60)
      : (booking.service?.duration_minutes || 60)

    const upsellDuration = booking.booking_upsells.reduce((total, bu) => total + (bu.duration_added_minutes || 0), 0)
    const totalDuration = baseDuration + upsellDuration
    const endDate = new Date(startDate.getTime() + totalDuration * 60000)

    const { error } = await supabase
      .from('bookings')
      .update({
        start_time: startDate.toISOString(),
        end_time: endDate.toISOString(),
      })
      .eq('id', booking.id)

    if (!error) {
      const {
        data: { user },
      } = await supabase.auth.getUser()

      const oldDate = new Date(oldStartTime)
      const newDate = new Date(startDate)

      const rescheduleNote = `Booking rescheduled on ${new Date().toLocaleString('en-ZA', {
        year: 'numeric',
        month: 'long',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        timeZone: 'Africa/Johannesburg',
      })}. Previous: ${oldDate.toLocaleDateString('en-ZA', {
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric',
        timeZone: 'Africa/Johannesburg',
      })} at ${oldDate.toLocaleTimeString('en-ZA', {
        hour: '2-digit',
        minute: '2-digit',
        timeZone: 'Africa/Johannesburg',
      })}. New: ${newDate.toLocaleDateString('en-ZA', {
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric',
        timeZone: 'Africa/Johannesburg',
      })} at ${newDate.toLocaleTimeString('en-ZA', {
        hour: '2-digit',
        minute: '2-digit',
        timeZone: 'Africa/Johannesburg',
      })}.`

      await supabase.from('booking_notes').insert({
        booking_id: booking.id,
        note: rescheduleNote,
        note_type: 'reschedule',
        metadata: {
          old_start_time: oldStartTime,
          old_end_time: oldEndTime,
          new_start_time: startDate.toISOString(),
          new_end_time: endDate.toISOString(),
        },
        created_by: user?.id || null,
      })

      await writeAuditLog(booking.id, 'rescheduled', {
        from: oldStartTime,
        to: startDate.toISOString(),
      })

      if (booking.customer?.email) {
        try {
          await fetch('/api/bookings/send-reschedule-email', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              bookingId: booking.id,
              oldStartTime,
              newStartTime: startDate.toISOString(),
            }),
          })
        } catch (emailError) {
          console.error('Failed to send reschedule email:', emailError)
        }
      }

      setShowReschedule(false)
      setRescheduleDate('')
      setRescheduleTime('')
      await fetchBooking()
      await fetchAuditLog()
      onUpdate()
    }
  }

  const handleMarkBalancePaid = async () => {
    if (!booking) return

    const payment = getPaymentState(booking)
    if (payment.balanceDue <= 0) return

    setMarkingBalancePaid(true)
    const {
      data: { user },
    } = await supabase.auth.getUser()

    const newBalancePaid = (booking.balance_paid || 0) + payment.balanceDue
    const updates: Record<string, unknown> = {
      balance_paid: newBalancePaid,
      balance_paid_at: new Date().toISOString(),
      balance_paid_by: user?.id || null,
    }

    if (booking.status === 'pending_payment') {
      updates.status = 'confirmed'
    }

    const { error } = await supabase.from('bookings').update(updates).eq('id', booking.id)

    if (!error) {
      await writeAuditLog(booking.id, 'payment_updated', {
        action: 'balance_paid',
        amount: payment.balanceDue,
        new_balance_paid: (booking.balance_paid || 0) + payment.balanceDue,
        total_price: booking.total_price,
      })

      await fetchBooking()
      await fetchAuditLog()
      onUpdate()
    }

    setMarkingBalancePaid(false)
  }
const handleAddManualPayment = async () => {
  if (!booking || !manualAmount) return

  const amount = Number(manualAmount)

  if (!Number.isFinite(amount) || amount <= 0) {
    alert('Please enter a valid payment amount')
    return
  }

  setAddingPayment(true)

  try {
    const res = await fetch('/api/admin/bookings/add-payment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        bookingId: booking.id,
        amount,
        paymentMethod: 'manual',
      }),
    })

    const data = await res.json()

    if (!res.ok || !data.success) {
      alert(data.error || 'Failed to add payment')
    } else {
      setManualAmount('')
      await fetchBooking()
      await fetchAuditLog()
      onUpdate()
    }
  } catch (err) {
    console.error('Failed to add manual payment:', err)
    alert('Network error — failed to add payment')
  } finally {
    setAddingPayment(false)
  }
}
  if (!bookingId) return null

  const payment = booking
    ? getPaymentState(booking)
    : {
        state: 'pending' as const,
        totalPaid: 0,
        depositPaid: 0,
        balancePaid: 0,
        balanceDue: 0,
        rawDepositPaid: 0,
        rawBalancePaid: 0,
      }

  return (
    <div className="fixed inset-0 z-50 overflow-hidden">
      <div className="absolute inset-0 bg-black/30" onClick={onClose} />
      <div className="absolute right-0 top-0 bottom-0 w-full max-w-xl bg-white shadow-xl overflow-y-auto">
        <div className="sticky top-0 bg-white border-b px-6 py-4 flex items-center justify-between z-10">
          <h2 className="text-lg font-semibold text-gray-900">Booking Details</h2>
          <button onClick={onClose} className="p-2 hover:bg-gray-100 rounded-lg transition-colors">
            <svg className="w-5 h-5 text-gray-600" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        {loading ? (
          <div className="p-6 text-center text-gray-600">Loading...</div>
        ) : error ? (
          <div className="p-6 text-center">
            <p className="text-red-600 font-medium">{error}</p>
            <button
              onClick={fetchBooking}
              className="mt-4 px-4 py-2 bg-gray-900 text-white rounded-lg hover:bg-gray-800"
            >
              Retry
            </button>
          </div>
        ) : !booking ? (
          <div className="p-6 text-center text-gray-600">Booking not found</div>
        ) : (
          <div className="p-6 space-y-6">
            <section>
              <h3 className="text-sm font-semibold text-gray-700 uppercase tracking-wider mb-3">Client</h3>
              <div className="bg-gray-50 rounded-lg p-4 space-y-2">
                <p className="font-medium text-gray-900">{booking.customer?.full_name}</p>
                <p className="text-sm text-gray-600">{booking.customer?.email}</p>
                <p className="text-sm text-gray-600">{booking.customer?.phone}</p>
              </div>
            </section>

            <section>
              <h3 className="text-sm font-semibold text-gray-700 uppercase tracking-wider mb-3">Service</h3>
              <div className="bg-gray-50 rounded-lg p-4 space-y-2">
                {(booking.is_manual_booking || booking.is_custom_booking) && (
                  <div className="flex items-center gap-2 mb-1">
                    <span className="inline-flex items-center px-2.5 py-1 rounded-full text-xs font-semibold bg-gray-800 text-white">
                      Manual Booking
                    </span>
                    {booking.is_custom_booking && (
                      <span className="inline-flex items-center px-2.5 py-1 rounded-full text-xs font-semibold bg-amber-100 text-amber-800">
                        Custom
                      </span>
                    )}
                  </div>
                )}
                <p className="font-medium text-gray-900">
                  {booking.is_custom_booking ? booking.custom_booking_name || 'Custom Booking' : booking.service?.name}
                </p>
                {!booking.is_custom_booking && booking.pricing_option_name && (
                  <p className="text-sm text-blue-700 font-medium">{booking.pricing_option_name}</p>
                )}
                {!booking.is_custom_booking && <p className="text-sm text-gray-600">{booking.service?.category}</p>}
                {booking.is_custom_booking && booking.custom_price != null && (
                  <p className="text-sm text-gray-600">Base price: R{booking.custom_price.toLocaleString()}</p>
                )}
                <p className="text-sm text-gray-600">
                  {booking.people_count} person(s) -{' '}
                  {booking.is_custom_booking
                    ? booking.custom_duration_minutes ||
                      Math.round((new Date(booking.end_time).getTime() - new Date(booking.start_time).getTime()) / 60000)
                    : Math.round((new Date(booking.end_time).getTime() - new Date(booking.start_time).getTime()) / 60000)}{' '}
                  min
                  {!booking.is_custom_booking &&
                    Math.round((new Date(booking.end_time).getTime() - new Date(booking.start_time).getTime()) / 60000) >
                      (booking.service?.duration_minutes || 0) && (
                      <span className="text-gray-500"> (includes add-ons)</span>
                    )}
                  {booking.is_custom_booking && booking.booking_upsells.length > 0 && (
                    <span className="text-gray-500"> (includes add-ons)</span>
                  )}
                </p>
              </div>
            </section>

            <section>
              <h3 className="text-sm font-semibold text-gray-700 uppercase tracking-wider mb-3">Date & Time</h3>
              <div className="bg-gray-50 rounded-lg p-4 space-y-2">
                <p className="font-medium text-gray-900">
                  {new Date(booking.start_time).toLocaleDateString('en-ZA', {
                    weekday: 'long',
                    year: 'numeric',
                    month: 'long',
                    day: 'numeric',
                  })}
                </p>
                <p className="text-sm text-gray-600">
                  {new Date(booking.start_time).toLocaleTimeString('en-ZA', {
                    hour: '2-digit',
                    minute: '2-digit',
                  })}{' '}
                  -{' '}
                  {new Date(booking.end_time).toLocaleTimeString('en-ZA', {
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                </p>
              </div>
            </section>

            <section>
              <h3 className="text-sm font-semibold text-gray-700 uppercase tracking-wider mb-3">Room Assignment</h3>
              <div className="bg-gray-50 rounded-lg p-4">
                {!booking.is_custom_booking && (
                  <div className="mb-3 flex items-center gap-2">
                    <span className="text-xs text-gray-500">Required area:</span>
                    <span
                      className={`text-xs px-2 py-0.5 rounded-full font-medium ${
                        booking.service?.service_area === 'public'
                          ? 'bg-teal-100 text-teal-800'
                          : 'bg-blue-100 text-blue-800'
                      }`}
                    >
                      {booking.service?.service_area || 'treatment'}
                    </span>
                  </div>
                )}
                {!showRoomSelect ? (
                  <div className="flex items-center justify-between">
                    <div className="flex-1">
                      {booking.assigned_rooms && booking.assigned_rooms.length > 0 ? (
                        <div className="space-y-2">
                          {booking.assigned_rooms.length > 1 && (
                            <p className="text-xs text-blue-600 font-medium mb-2">
                              Multi-room booking ({booking.assigned_rooms.length} rooms)
                            </p>
                          )}
                          {booking.assigned_rooms.map((room, index) => (
                            <div key={room.id} className={index > 0 ? 'pt-2 border-t border-gray-200' : ''}>
                              <div className="flex items-center gap-2">
                                <p className="font-medium text-gray-900">{room.room_name}</p>
                                <span
                                  className={`text-xs px-2 py-0.5 rounded-full ${
                                    room.room_area === 'public'
                                      ? 'bg-teal-100 text-teal-800'
                                      : 'bg-blue-100 text-blue-800'
                                  }`}
                                >
                                  {room.room_area}
                                </span>
                                {booking.assigned_rooms && booking.assigned_rooms.length > 1 && (
                                  <span className="text-xs font-medium text-gray-700">
                                    {room.people} {room.people === 1 ? 'person' : 'people'}
                                  </span>
                                )}
                              </div>
                              <p className="text-sm text-gray-600">Capacity: {room.capacity}</p>
                            </div>
                          ))}
                          <div className="pt-2 border-t border-gray-200">
                            <p className="text-xs text-gray-600">
                              Total capacity: {booking.assigned_rooms.reduce((sum, r) => sum + r.capacity, 0)} people
                            </p>
                          </div>
                        </div>
                      ) : (
                        <p className="text-sm text-gray-500">No room assigned</p>
                      )}
                    </div>
                    <button
                      onClick={openRoomPicker}
                      className="px-3 py-1.5 text-sm font-medium text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50"
                    >
                      Change
                    </button>
                  </div>
                ) : (
                  <div className="space-y-3">
                    <div className="flex items-center justify-between">
                      <p className="text-sm font-medium text-gray-900">
                        {booking.people_count} {booking.people_count === 1 ? 'person' : 'people'} to place
                      </p>
                      <span
                        className={`text-xs px-2 py-0.5 rounded-full font-medium ${
                          splitState.valid
                            ? 'bg-green-100 text-green-800'
                            : 'bg-amber-100 text-amber-800'
                        }`}
                      >
                        {splitState.assigned} of {booking.people_count} placed
                      </span>
                    </div>

                    <p className="text-xs text-gray-500">
                      Pick one room, or several to split the group. Adding or removing a room
                      spreads everyone out again — use the +/- to fine-tune.
                    </p>

                    {loadingRoomOptions ? (
                      <p className="text-sm text-gray-500 py-4 text-center">Checking room availability…</p>
                    ) : (
                      <div className="space-y-2">
                        {roomOptions.map((room) => {
                          const share = roomSelection.find((sel) => sel.roomId === room.id)
                          const isSelected = Boolean(share)
                          const isBlocked = !room.available && !isSelected

                          return (
                            <div
                              key={room.id}
                              className={`rounded-lg border transition-colors ${
                                isSelected
                                  ? 'border-gray-900 bg-gray-900 text-white'
                                  : isBlocked
                                    ? 'border-gray-200 bg-gray-50'
                                    : room.matchesServiceArea
                                      ? 'border-gray-200 bg-white hover:border-gray-400'
                                      : 'border-gray-200 bg-gray-100'
                              }`}
                            >
                              <button
                                onClick={() => toggleRoom(room.id)}
                                disabled={updatingRoom || isBlocked}
                                className="w-full text-left px-3 py-2 disabled:cursor-not-allowed"
                              >
                                <div className="flex justify-between items-center gap-2">
                                  <div className="flex items-center gap-2 min-w-0">
                                    <span
                                      className={`w-4 h-4 shrink-0 rounded border flex items-center justify-center ${
                                        isSelected ? 'bg-white border-white' : 'border-gray-400'
                                      }`}
                                    >
                                      {isSelected && (
                                        <svg className="w-3 h-3 text-gray-900" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M5 13l4 4L19 7" />
                                        </svg>
                                      )}
                                    </span>
                                    <span className={`font-medium truncate ${isBlocked ? 'text-gray-400' : isSelected ? 'text-white' : 'text-gray-900'}`}>
                                      {room.roomName}
                                    </span>
                                    <span
                                      className={`text-xs px-1.5 py-0.5 rounded shrink-0 ${
                                        isSelected
                                          ? 'bg-gray-700 text-gray-300'
                                          : room.roomArea === 'public'
                                            ? 'bg-teal-100 text-teal-800'
                                            : 'bg-blue-100 text-blue-800'
                                      }`}
                                    >
                                      {room.roomArea}
                                    </span>
                                  </div>
                                  <span className={`text-sm shrink-0 ${isSelected ? 'text-gray-300' : 'text-gray-500'}`}>
                                    Cap: {room.capacity}
                                  </span>
                                </div>

                                {isBlocked && room.conflict && (
                                  <p className="text-xs text-red-600 mt-1 ml-6">
                                    {room.conflict.kind === 'booking'
                                      ? `Taken by ${room.conflict.label}`
                                      : `Blocked — ${room.conflict.label}`}
                                  </p>
                                )}

                                {!isBlocked && !room.matchesServiceArea && !isSelected && (
                                  <p className="text-xs text-amber-600 mt-1 ml-6">
                                    Different area to this service
                                  </p>
                                )}
                              </button>

                              {isSelected && share && (
                                <div className="flex items-center justify-between px-3 pb-2 ml-6">
                                  <span className="text-xs text-gray-300">People in this room</span>
                                  <div className="flex items-center gap-2">
                                    <button
                                      onClick={() => setRoomPeople(room.id, share.people - 1)}
                                      disabled={updatingRoom}
                                      aria-label={`One fewer person in ${room.roomName}`}
                                      className="w-6 h-6 rounded bg-gray-700 text-white hover:bg-gray-600 disabled:opacity-50 leading-none"
                                    >
                                      –
                                    </button>
                                    <span className="text-sm font-medium w-5 text-center">{share.people}</span>
                                    <button
                                      onClick={() => setRoomPeople(room.id, share.people + 1)}
                                      disabled={updatingRoom || share.people >= room.capacity}
                                      aria-label={`One more person in ${room.roomName}`}
                                      className="w-6 h-6 rounded bg-gray-700 text-white hover:bg-gray-600 disabled:opacity-30 leading-none"
                                    >
                                      +
                                    </button>
                                  </div>
                                </div>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    )}

                    {splitState.message && !loadingRoomOptions && (
                      <p className="text-sm text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                        {splitState.message}
                      </p>
                    )}

                    {roomError && (
                      <p className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
                        {roomError}
                      </p>
                    )}

                    <div className="flex items-center gap-2">
                      <button
                        onClick={handleSaveRooms}
                        disabled={updatingRoom || loadingRoomOptions || !splitState.valid}
                        className="flex-1 px-3 py-2 text-sm font-medium text-white bg-gray-900 rounded-lg hover:bg-gray-800 disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        {updatingRoom ? 'Saving…' : 'Save rooms'}
                      </button>
                      <button
                        onClick={closeRoomPicker}
                        disabled={updatingRoom}
                        className="px-3 py-2 text-sm text-gray-600 hover:text-gray-900 disabled:opacity-50"
                      >
                        Cancel
                      </button>
                    </div>

                    <button
                      onClick={handleUnassignRooms}
                      disabled={updatingRoom}
                      className="w-full px-3 py-2 text-sm text-gray-500 hover:text-red-600 disabled:opacity-50"
                    >
                      Unassign all rooms
                    </button>
                  </div>
                )}
              </div>
            </section>

            <section>
              <h3 className="text-sm font-semibold text-gray-700 uppercase tracking-wider mb-3">Add-ons</h3>
              {booking.booking_upsells && booking.booking_upsells.length > 0 ? (
                <div className="bg-gray-50 rounded-lg p-4 space-y-4">
                  {(() => {
                    const grouped = booking.booking_upsells.reduce(
                      (acc, upsell) => {
                        const person = upsell.person_number || 1
                        if (!acc[person]) acc[person] = []
                        acc[person].push(upsell)
                        return acc
                      },
                      {} as Record<number, typeof booking.booking_upsells>
                    )

                    const sortedPersons = Object.keys(grouped)
                      .map(Number)
                      .sort((a, b) => a - b)
                    const upsellsTotal = booking.booking_upsells.reduce((sum, u) => sum + (u.price_total || 0), 0)

                    return (
                      <>
                        {sortedPersons.map((personNum) => (
                          <div key={personNum}>
                            <p className="text-xs font-semibold text-gray-500 uppercase mb-2">Person {personNum}</p>
                            <div className="space-y-1.5">
                              {grouped[personNum].map((upsell, idx) => (
                                <div key={idx} className="flex justify-between text-sm">
                                  <span className="text-gray-700">{upsell.upsell_name || 'Unknown add-on'}</span>
                                  <span className="text-gray-900 font-medium">R{upsell.price_total}</span>
                                </div>
                              ))}
                            </div>
                          </div>
                        ))}
                        <div className="border-t pt-3 flex justify-between">
                          <span className="text-sm font-medium text-gray-700">Add-ons Total</span>
                          <span className="font-semibold text-gray-900">R{upsellsTotal.toLocaleString()}</span>
                        </div>
                      </>
                    )
                  })()}
                </div>
              ) : (
                <div className="bg-gray-50 rounded-lg p-4">
                  <p className="text-sm text-gray-500">No add-ons selected</p>
                </div>
              )}
            </section>

            {(booking.voucher_code || booking.voucher_discount > 0) && (
              <section>
                <h3 className="text-sm font-semibold text-gray-700 uppercase tracking-wider mb-3">Voucher</h3>
                <div className="bg-gray-50 rounded-lg p-4 space-y-2">
                  <div className="flex justify-between text-sm">
                    <span className="text-gray-700">Code</span>
                    <span className="text-gray-900 font-medium font-mono">{booking.voucher_code || '-'}</span>
                  </div>
                  <div className="flex justify-between text-sm">
                    <span className="text-gray-700">Discount Applied</span>
                    <span className="text-green-700 font-medium">
                      -R{(booking.voucher_discount || 0).toLocaleString()}
                    </span>
                  </div>
                </div>
              </section>
            )}

            <section>
              <h3 className="text-sm font-semibold text-gray-700 uppercase tracking-wider mb-3">Client Information</h3>
              <div className="bg-gray-50 rounded-lg p-4 space-y-3">
                {(booking.customer_date_of_birth || booking.customer?.date_of_birth) && (
                  <div>
                    <p className="text-xs text-gray-500 uppercase">Date of Birth</p>
                    <p className="text-sm text-gray-900">
                      {new Date(booking.customer_date_of_birth || booking.customer?.date_of_birth || '').toLocaleDateString(
                        'en-ZA',
                        {
                          year: 'numeric',
                          month: 'long',
                          day: 'numeric',
                        }
                      )}
                    </p>
                  </div>
                )}
                <div>
                  <p className="text-xs text-gray-500 uppercase">Allergies</p>
                  <p className="text-sm text-gray-900">{booking.allergies || 'None specified'}</p>
                </div>
                <div>
                  <p className="text-xs text-gray-500 uppercase">Medical History</p>
                  <p className="text-sm text-gray-900">{booking.medical_history || 'None specified'}</p>
                </div>
                <div>
                  <p className="text-xs text-gray-500 uppercase">Pregnancy Status</p>
                  <div className="flex items-center gap-2">
                    {booking.is_pregnant ? (
                      <>
                        <span className="inline-flex items-center px-2.5 py-1 rounded-full text-xs font-medium bg-pink-100 text-pink-800">
                          Pregnant
                        </span>
                        <span className="text-xs text-gray-600 italic">Pregnancy-safe massage required</span>
                      </>
                    ) : (
                      <span className="text-sm text-gray-900">Not pregnant</span>
                    )}
                  </div>
                </div>
              </div>
            </section>

            <section>
              <h3 className="text-sm font-semibold text-gray-700 uppercase tracking-wider mb-3">Massage Preferences</h3>
              <div className="bg-gray-50 rounded-lg p-4 space-y-2">
                {booking.pressure_preferences && Object.keys(booking.pressure_preferences).length > 0 ? (
                  Object.entries(booking.pressure_preferences).map(([person, pressure]) => (
                    <div key={person} className="flex justify-between items-center">
                      <span className="text-sm text-gray-600">Person {person}:</span>
                      <span className="text-sm font-medium text-gray-900 capitalize">{pressure}</span>
                    </div>
                  ))
                ) : booking.massage_pressure ? (
                  <div className="flex justify-between items-center">
                    <span className="text-sm text-gray-600">Pressure:</span>
                    <span className="text-sm font-medium text-gray-900 capitalize">{booking.massage_pressure}</span>
                  </div>
                ) : (
                  <p className="text-sm text-gray-500 italic">No pressure preferences specified</p>
                )}
              </div>
            </section>

            <section>
              <h3 className="text-sm font-semibold text-gray-700 uppercase tracking-wider mb-3">Terms & Conditions</h3>
              <div className="bg-gray-50 rounded-lg p-4 space-y-2">
                <div>
                  <p className="text-xs text-gray-500 uppercase">Terms Accepted</p>
                  <div className="flex items-center gap-2 mt-1">
                    {booking.terms_accepted ? (
                      <>
                        <svg className="w-5 h-5 text-green-600" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            strokeWidth={2}
                            d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"
                          />
                        </svg>
                        <span className="text-sm font-medium text-green-700">Yes</span>
                      </>
                    ) : (
                      <>
                        <svg className="w-5 h-5 text-gray-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            strokeWidth={2}
                            d="M10 14l2-2m0 0l2-2m-2 2l-2-2m2 2l2 2m7-2a9 9 0 11-18 0 9 9 0 0118 0z"
                          />
                        </svg>
                        <span className="text-sm text-gray-500">No</span>
                      </>
                    )}
                  </div>
                </div>
                {booking.terms_accepted_at && (
                  <div>
                    <p className="text-xs text-gray-500 uppercase">Accepted At</p>
                    <p className="text-sm text-gray-900">
                      {new Date(booking.terms_accepted_at).toLocaleString('en-ZA', {
                        year: 'numeric',
                        month: 'long',
                        day: 'numeric',
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </p>
                  </div>
                )}
              </div>
            </section>

            <section>
              <h3 className="text-sm font-semibold text-gray-700 uppercase tracking-wider mb-3">Payment</h3>
              <div className="bg-gray-50 rounded-lg p-4 space-y-3">
                {payment.state === 'not_required' ? (
                  <div className="flex items-center gap-2">
                    <span
                      className={`inline-block px-3 py-1 rounded-full text-xs font-medium ${PAYMENT_STATE_STYLES.not_required}`}
                    >
                      {PAYMENT_STATE_LABELS.not_required}
                    </span>
                    <span className="text-sm text-gray-500">No payment was required for this booking.</span>
                  </div>
                ) : (
                  <>
                    <div className="flex justify-between">
                      <span className="text-sm text-gray-600">Total Amount</span>
                      <span className="font-medium text-gray-900">R{booking.total_price?.toLocaleString()}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-sm text-gray-600">Deposit Paid</span>
                      <span className="font-medium text-green-700">R{payment.depositPaid?.toLocaleString()}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-sm text-gray-600">Balance Paid</span>
                      <span className="font-medium text-green-700">R{payment.balancePaid.toLocaleString()}</span>
                    </div>
                    <div className="border-t pt-2 flex justify-between">
                      <span className="text-sm font-medium text-gray-700">Balance Due</span>
                      <span className={`font-semibold ${payment.balanceDue > 0 ? 'text-amber-700' : 'text-green-700'}`}>
                        R{payment.balanceDue?.toLocaleString()}
                      </span>
                    </div>
                    <div className="pt-2">
                      <span
                        className={`inline-block px-3 py-1 rounded-full text-xs font-medium ${PAYMENT_STATE_STYLES[payment.state]}`}
                      >
                        {PAYMENT_STATE_LABELS[payment.state]}
                      </span>
                    </div>
                  </>
                )}
              </div>
            </section>

            <section>
              <h3 className="text-sm font-semibold text-gray-700 uppercase tracking-wider mb-3">Status</h3>
              {NON_EDITABLE_STATUSES.includes(booking.status as BookingStatus) ? (
                <div className="bg-gray-50 rounded-lg p-4">
                  <span
                    className={`inline-flex items-center px-3 py-1.5 rounded-lg text-sm font-medium ${
                      booking.status === 'expired' || booking.status === 'cancelled_expired'
                        ? 'bg-orange-100 text-orange-800'
                        : 'bg-gray-100 text-gray-800'
                    }`}
                  >
                    {booking.status === 'expired' ? 'Expired' : 'Expired (Legacy)'}
                  </span>
                  <p className="text-xs text-gray-500 mt-2">
                    Payment window lapsed. This booking is kept for audit purposes and does not block any rooms.
                  </p>
                </div>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {STATUS_OPTIONS.map((opt) => (
                    <button
                      key={opt.value}
                      onClick={() => void handleStatusChange(opt.value)}
                      disabled={updatingStatus || booking.status === opt.value}
                      className={`px-3 py-1.5 rounded-lg text-sm font-medium transition-all ${
                        booking.status === opt.value
                          ? `${opt.color} ring-2 ring-offset-1 ring-gray-400`
                          : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                      } disabled:opacity-50`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              )}
            </section>

            <section>
              <h3 className="text-sm font-semibold text-gray-700 uppercase tracking-wider mb-3">Internal Notes</h3>
              <div className="space-y-3">
                {booking.booking_notes && booking.booking_notes.length > 0 ? (
                  <div className="space-y-2 max-h-40 overflow-y-auto">
                    {booking.booking_notes.map((note) => (
                      <div
                        key={note.id}
                        className={`rounded-lg p-3 ${
                          note.note_type === 'reschedule' ? 'bg-amber-50 border border-amber-200' : 'bg-gray-50'
                        }`}
                      >
                        {note.note_type === 'reschedule' && (
                          <div className="flex items-center gap-1.5 mb-1.5">
                            <svg className="w-4 h-4 text-amber-600" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                              <path
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                strokeWidth={2}
                                d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z"
                              />
                            </svg>
                            <span className="text-xs font-semibold text-amber-800 uppercase">Rescheduled</span>
                          </div>
                        )}
                        <p className={`text-sm ${note.note_type === 'reschedule' ? 'text-amber-900' : 'text-gray-900'}`}>
                          {note.note}
                        </p>
                        <p className="text-xs text-gray-500 mt-1">
                          {new Date(note.created_at).toLocaleString('en-ZA', {
                            year: 'numeric',
                            month: 'short',
                            day: 'numeric',
                            hour: '2-digit',
                            minute: '2-digit',
                            timeZone: 'Africa/Johannesburg',
                          })}
                        </p>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-sm text-gray-500">No notes yet</p>
                )}
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={newNote}
                    onChange={(e) => setNewNote(e.target.value)}
                    placeholder="Add a note..."
                    className="flex-1 px-3 py-2 border border-gray-300 rounded-lg text-sm text-gray-900 placeholder-gray-500"
                  />
                  <button
                    onClick={() => void handleAddNote()}
                    disabled={addingNote || !newNote.trim()}
                    className="px-4 py-2 bg-gray-900 text-white rounded-lg text-sm font-medium hover:bg-gray-800 disabled:opacity-50"
                  >
                    Add
                  </button>
                </div>
              </div>
            </section>

            <section className="border-t pt-6">
              <h3 className="text-sm font-semibold text-gray-700 uppercase tracking-wider mb-3">Actions</h3>
              <div className="space-y-3">
                {!showReschedule ? (
                  <button
                    onClick={() => setShowReschedule(true)}
                    className="w-full px-4 py-2.5 bg-white border border-gray-300 text-gray-700 rounded-lg text-sm font-medium hover:bg-gray-50 transition-colors"
                  >
                    Reschedule Booking
                  </button>
                ) : (
                  <div className="bg-gray-50 rounded-lg p-4 space-y-3">
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="block text-xs text-gray-600 mb-1">New Date</label>
                        <input
                          type="date"
                          value={rescheduleDate}
                          onChange={(e) => setRescheduleDate(e.target.value)}
                          min={getTodayDate()}
                          className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm text-gray-900"
                        />
                      </div>
                      <div>
                        <label className="block text-xs text-gray-600 mb-1">New Time (max 17:30)</label>
                        <input
                          type="time"
                          value={rescheduleTime}
                          onChange={(e) => setRescheduleTime(e.target.value)}
                          max="17:30"
                          className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm text-gray-900"
                        />
                      </div>
                    </div>
                    <div className="flex gap-2">
                      <button
                        onClick={() => setShowReschedule(false)}
                        className="flex-1 px-3 py-2 bg-gray-200 text-gray-700 rounded-lg text-sm font-medium"
                      >
                        Cancel
                      </button>
                      <button
                        onClick={() => void handleReschedule()}
                        disabled={!rescheduleDate || !rescheduleTime}
                        className="flex-1 px-3 py-2 bg-gray-900 text-white rounded-lg text-sm font-medium disabled:opacity-50"
                      >
                        Confirm
                      </button>
                    </div>
                  </div>
                )}

                {!booking.no_payment_required && payment.balanceDue > 0 && (
                  <button
                    onClick={() => void handleMarkBalancePaid()}
                    disabled={markingBalancePaid}
                    className="w-full px-4 py-2.5 bg-white border border-green-300 text-green-700 rounded-lg text-sm font-medium hover:bg-green-50 transition-colors disabled:opacity-50"
                  >
                    {markingBalancePaid ? 'Processing...' : `Mark Balance Paid (R${payment.balanceDue.toLocaleString()})`}
                  </button>
                )}
{(booking.is_manual_booking || booking.is_custom_booking) && !booking.no_payment_required && (
  <div className="w-full border border-gray-200 rounded-lg p-3 bg-gray-50">
    <p className="text-sm font-medium text-gray-900 mb-2">Add Manual Payment</p>

    <div className="flex gap-2">
      <input
        type="number"
        min="0"
        step="0.01"
        value={manualAmount}
        onChange={(e) => setManualAmount(e.target.value)}
        placeholder="Amount"
        className="flex-1 px-3 py-2 border border-gray-300 rounded-lg text-sm text-gray-900"
      />

      <button
        onClick={() => void handleAddManualPayment()}
        disabled={addingPayment || !manualAmount}
        className="px-4 py-2 bg-gray-900 text-white rounded-lg text-sm font-medium hover:bg-gray-800 disabled:opacity-50"
      >
        {addingPayment ? 'Adding...' : 'Add Payment'}
      </button>
    </div>
  </div>
)}
                <button
                  onClick={() => void handleStatusChange('no_show')}
                  disabled={booking.status === 'no_show'}
                  className="w-full px-4 py-2.5 bg-white border border-gray-300 text-gray-700 rounded-lg text-sm font-medium hover:bg-gray-50 transition-colors disabled:opacity-50"
                >
                  Mark as No-show
                </button>

                <button
                  onClick={() => void handleStatusChange('cancelled')}
                  disabled={booking.status === 'cancelled'}
                  className="w-full px-4 py-2.5 bg-white border border-red-300 text-red-700 rounded-lg text-sm font-medium hover:bg-red-50 transition-colors disabled:opacity-50"
                >
                  Cancel Booking
                </button>

                <button
                  onClick={() => void handleStatusChange('completed')}
                  disabled={booking.status === 'completed'}
                  className="w-full px-4 py-2.5 bg-green-600 text-white rounded-lg text-sm font-medium hover:bg-green-700 transition-colors disabled:opacity-50"
                >
                  Mark as Completed
                </button>
              </div>
            </section>

            <section className="border-t pt-6">
              <h3 className="text-sm font-semibold text-gray-700 uppercase tracking-wider mb-3">Admin Activity Log</h3>
              {loadingAudit ? (
                <p className="text-sm text-gray-500">Loading activity...</p>
              ) : auditLog.length === 0 ? (
                <p className="text-sm text-gray-500 italic">No activity recorded yet</p>
              ) : (
                <div className="space-y-2">
                  {auditLog.map((entry) => {
                    const d = entry.details_json || {}
                    const who = entry.changed_by_name || 'Admin'
                    const when = new Date(entry.created_at).toLocaleString('en-ZA', {
                      day: 'numeric',
                      month: 'short',
                      year: 'numeric',
                      hour: '2-digit',
                      minute: '2-digit',
                      timeZone: 'Africa/Johannesburg',
                    })

                    let description = ''
                    switch (entry.action_type) {
                      case 'booking_created':
                        description = `created this booking`
                        if (d.service) description += ` (${String(d.service)})`
                        break
                      case 'status_changed':
                        description = `changed status from ${String(d.from)} to ${String(d.to)}`
                        break
                      case 'rescheduled': {
                        const fromDate = d.from
                          ? new Date(String(d.from)).toLocaleString('en-ZA', {
                              day: 'numeric',
                              month: 'short',
                              hour: '2-digit',
                              minute: '2-digit',
                              timeZone: 'Africa/Johannesburg',
                            })
                          : '?'
                        const toDate = d.to
                          ? new Date(String(d.to)).toLocaleString('en-ZA', {
                              day: 'numeric',
                              month: 'short',
                              hour: '2-digit',
                              minute: '2-digit',
                              timeZone: 'Africa/Johannesburg',
                            })
                          : '?'
                        description = `rescheduled from ${fromDate} to ${toDate}`
                        break
                      }
                      case 'room_changed':
                        description = `changed room from "${String(d.from || '')}" to "${String(d.to || '')}"`
                        break
                      case 'payment_updated':
                        if (d.action === 'balance_paid') {
                          description = `marked balance paid (R${String(d.amount)})`
                        } else {
                          description = `updated payment`
                        }
                        break
                      case 'cancelled':
                        description = `cancelled the booking`
                        break
                      case 'completed':
                        description = `marked booking as completed`
                        break
                      case 'no_show':
                        description = `marked booking as no-show`
                        break
                      case 'note_added':
                        description = `added a note`
                        if (d.note_preview) description += `: "${String(d.note_preview)}"`
                        break
                      default:
                        description = entry.action_type.replace(/_/g, ' ')
                    }

                    const iconMap: Record<string, string> = {
                      booking_created: 'bg-blue-400',
                      status_changed: 'bg-gray-400',
                      rescheduled: 'bg-amber-400',
                      room_changed: 'bg-teal-400',
                      payment_updated: 'bg-green-400',
                      cancelled: 'bg-red-400',
                      completed: 'bg-green-600',
                      no_show: 'bg-gray-500',
                      note_added: 'bg-gray-400',
                    }

                    const dotClass = iconMap[entry.action_type] || 'bg-gray-400'

                    return (
                      <div key={entry.id} className="flex items-start gap-3">
                        <div className={`w-2 h-2 rounded-full mt-2 flex-shrink-0 ${dotClass}`} />
                        <div className="flex-1 min-w-0">
                          <p className="text-sm text-gray-900">
                            <span className="font-medium">{who}</span>{' '}
                            <span className="text-gray-600">{description}</span>
                          </p>
                          <p className="text-xs text-gray-400 mt-0.5">{when}</p>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </section>
          </div>
        )}
      </div>
    </div>
  )
}
