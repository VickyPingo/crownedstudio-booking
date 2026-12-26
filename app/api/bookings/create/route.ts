// app/api/bookings/create/route.ts
import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase/server'
import { CreateBookingPayload } from '@/types/booking'
import { fetchBookingForEmail, buildBookingEmailData } from '@/lib/email/helpers'
import { sendNewBookingToSpa, sendBookingConfirmationToClient, sendBookingRequestToClient, scheduleReminder } from '@/lib/email/service'
import {
  allocateRoom,
  assignRoomsToBooking,
  getBlockingTimeBlock,
  type MultiRoomAllocationResult,
} from '@/lib/roomAllocation'
import { isSameDayBooking } from '@/lib/timeSlots'
import { getAllowedStartTimes, FIXED_TIME_EXEMPT_SLUGS } from '@/lib/fixedStartTimes'
import { getPromoRule, getDepositPercent, isAfterLastBookingDate } from '@/lib/promoRules'

const PAYMENT_EXPIRY_MINUTES = 20
const REPEAT_CUSTOMER_DISCOUNT_PERCENT = 0.1

async function sendEmailNotifications(bookingId: string, startDateTime: Date, isZeroPayment: boolean) {
  console.log(`Booking ${bookingId}: Starting email notifications, isZeroPayment=${isZeroPayment}`)

  try {
    const bookingData = await fetchBookingForEmail(bookingId)
    if (!bookingData) {
      console.error(`Booking ${bookingId}: Failed to fetch booking data for emails`)
      return
    }

    const emailData = buildBookingEmailData(bookingData)

    const spaResult = await sendNewBookingToSpa(emailData)
    console.log(`Booking ${bookingId}: Spa notification sent=${spaResult}`)

    if (isZeroPayment) {
      const clientResult = await sendBookingConfirmationToClient(emailData)
      console.log(`Booking ${bookingId}: Confirmation to client sent=${clientResult}`)
      await scheduleReminder(bookingId, startDateTime)
      console.log(`Booking ${bookingId}: Reminder scheduled`)
    } else {
      const clientResult = await sendBookingRequestToClient(emailData)
      console.log(`Booking ${bookingId}: Request to client sent=${clientResult}`)
    }
  } catch (error) {
    console.error(`Booking ${bookingId}: Error sending emails:`, error)
  }
}

async function recordVoucherUsage(
  supabase: typeof supabaseAdmin,
  voucherId: string,
  bookingId: string,
  discountApplied: number
): Promise<void> {
  await supabase
    .from('voucher_usage')
    .insert({
      voucher_id: voucherId,
      booking_id: bookingId,
      discount_applied: discountApplied,
    })

  await supabase.rpc('increment_voucher_usage', { voucher_id: voucherId })
}

function createSouthAfricaDateTime(dateString: string, timeString: string): Date {
  const saTimeString = `${dateString}T${timeString}:00+02:00`
  return new Date(saTimeString)
}

async function checkRepeatCustomer(
  supabase: typeof supabaseAdmin,
  email: string,
  phone: string
): Promise<boolean> {
  const { data: confirmedBookings } = await supabase
    .from('bookings')
    .select('id, customers!inner(email, phone)')
    .eq('status', 'confirmed')
    .or(`email.eq.${email},phone.eq.${phone}`, { referencedTable: 'customers' })
    .limit(1)

  return confirmedBookings !== null && confirmedBookings.length > 0
}

function isWeekend(dateString: string): boolean {
  const [year, month, day] = dateString.split('-').map(Number)
  const date = new Date(year, month - 1, day)
  const dayOfWeek = date.getDay()
  return dayOfWeek === 0 || dayOfWeek === 6
}

async function isPublicHoliday(
  supabase: typeof supabaseAdmin,
  dateString: string
): Promise<boolean> {
  const { data } = await supabase
    .from('public_holidays')
    .select('id')
    .eq('date', dateString)
    .eq('active', true)
    .limit(1)

  return data !== null && data.length > 0
}

function resolveUpsellPrice(upsellPrice: number, quantityRule: string, durationMinutes: number): number {
  if (quantityRule === 'per_hour') {
    return upsellPrice * Math.ceil(durationMinutes / 60)
  }
  return upsellPrice
}

export async function POST(request: NextRequest) {
  try {
    const supabase = supabaseAdmin
    const payload: CreateBookingPayload = await request.json()

    if (isSameDayBooking(payload.selectedDate)) {
      return NextResponse.json(
        { error: 'Same-day bookings are not allowed. Please choose a date from tomorrow onward.' },
        { status: 400 }
      )
    }

    // ── PROMO / DAY RESTRICTIONS (server-side mirror of the availability route) ──
    {
      const unavailable = () =>
        NextResponse.json(
          { error: 'This service is not available on the selected date. Please choose another date.' },
          { status: 400 }
        )
      if (isAfterLastBookingDate(payload.serviceSlug, payload.selectedDate)) return unavailable()
      if (getPromoRule(payload.serviceSlug)?.blockPublicHolidays && (await isPublicHoliday(supabase, payload.selectedDate))) {
        return unavailable()
      }
      const { data: timeWindow } = await supabase
        .from('service_time_windows')
        .select('days_allowed')
        .eq('service_slug', payload.serviceSlug)
        .maybeSingle()
      if (timeWindow?.days_allowed) {
        const DAY_ABBRS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT']
        const dayAbbr = DAY_ABBRS[new Date(`${payload.selectedDate}T12:00:00+02:00`).getDay()]
        const allowed = String(timeWindow.days_allowed).split(',').map((d) => d.trim().toUpperCase())
        if (!allowed.includes(dayAbbr)) return unavailable()
      }
    }

    let customerId: string

    const { data: existingCustomer } = await supabase
      .from('customers')
      .select('id')
      .eq('email', payload.customerEmail)
      .maybeSingle()

    if (existingCustomer) {
      customerId = existingCustomer.id

      await supabase
        .from('customers')
        .update({
          full_name: payload.customerName,
          phone: payload.customerPhone,
          date_of_birth: payload.customerDateOfBirth || null,
          allergies: payload.customerAllergies || null,
          massage_pressure: payload.customerMassagePressure || 'medium',
          medical_notes: payload.customerMedicalHistory || null,
        })
        .eq('id', customerId)
    } else {
      const { data: newCustomer, error: customerError } = await supabase
        .from('customers')
        .insert({
          full_name: payload.customerName,
          email: payload.customerEmail,
          phone: payload.customerPhone,
          date_of_birth: payload.customerDateOfBirth || null,
          allergies: payload.customerAllergies || null,
          massage_pressure: payload.customerMassagePressure || 'medium',
          medical_notes: payload.customerMedicalHistory || null,
        })
        .select('id')
        .single()

      if (customerError) {
        console.error('Customer creation error:', customerError)
        return NextResponse.json(
          { error: 'Failed to create customer record' },
          { status: 500 }
        )
      }

      customerId = newCustomer.id
    }

    const hasPromoVoucher = !!(payload.voucherId || payload.voucherCode)

    const startDateTime = createSouthAfricaDateTime(payload.selectedDate, payload.selectedTime)
    const endDateTime = new Date(startDateTime.getTime() + payload.durationMinutes * 60000)
    const paymentExpiresAt = new Date(Date.now() + PAYMENT_EXPIRY_MINUTES * 60000)

    const { data: service } = await supabase
      .from('services')
      .select('service_area, weekend_surcharge_pp, active')
      .eq('slug', payload.serviceSlug)
      .maybeSingle()

    const serviceArea = service?.service_area || 'treatment'

    // Only the fixed online start times may be booked (where configured)
    if (!FIXED_TIME_EXEMPT_SLUGS.has(payload.serviceSlug)) {
      const allowedStartTimes = await getAllowedStartTimes(payload.selectedDate, serviceArea, supabase)
      const requestedTime = String(payload.selectedTime || '').slice(0, 5)
      if (allowedStartTimes.length > 0 && !allowedStartTimes.includes(requestedTime)) {
        console.warn(
          `[BookingCreate] Rejected start time ${requestedTime} for area "${serviceArea}" —` +
          ` allowed: ${allowedStartTimes.join(',')}`
        )
        return NextResponse.json(
          { error: 'This time is no longer available. Please go back and choose one of the available times.' },
          { status: 409 }
        )
      }
    }
    const weekendSurchargePP = Number(service?.weekend_surcharge_pp) || 0

    let weekendSurchargeAmount = 0
    if (weekendSurchargePP > 0) {
      const dateIsWeekend = isWeekend(payload.selectedDate)
      const dateIsHoliday = await isPublicHoliday(supabase, payload.selectedDate)
      if (dateIsWeekend || dateIsHoliday) {
        weekendSurchargeAmount = weekendSurchargePP * payload.peopleCount
      }
    }

    const subtotal = payload.basePrice + payload.upsellsTotal + weekendSurchargeAmount

    let discountAmount = 0
    let discountType: string | null = null

    if (hasPromoVoucher) {
      discountAmount = payload.voucherDiscount || 0
      discountType = 'voucher'
    } else if (!getPromoRule(payload.serviceSlug)?.noRepeatCustomerDiscount) {
      const isRepeatCustomer = await checkRepeatCustomer(supabase, payload.customerEmail, payload.customerPhone)
      if (isRepeatCustomer) {
        discountAmount = Math.round(subtotal * REPEAT_CUSTOMER_DISCOUNT_PERCENT)
        discountType = 'repeat_customer'
      }
    }

    // ── GIFT VOUCHER CHECK ────────────────────────────────────────────────────
    // If a voucherCode is provided (no voucherId), check the gift_vouchers table.
    // A valid gift voucher overrides any other discount and covers the full price.
    let giftVoucherId: string | null = null

    if (payload.voucherCode && !payload.voucherId) {
      const { data: gv } = await supabase
        .from('gift_vouchers')
        .select('id, service_slug, people_count, amount_paid, status, expires_at')
        .eq('code', payload.voucherCode.toUpperCase().trim())
        .eq('status', 'active')
        .maybeSingle()

      if (gv) {
        // Validate service match
        if (gv.service_slug !== payload.serviceSlug) {
          return NextResponse.json(
            { error: 'This gift voucher is not valid for this service' },
            { status: 400 }
          )
        }

        // Validate people count match
        if (gv.people_count !== payload.peopleCount) {
          return NextResponse.json(
            {
              error: `This gift voucher is for ${gv.people_count} ${gv.people_count === 1 ? 'person' : 'people'}`,
            },
            { status: 400 }
          )
        }

        // Validate not expired
        if (new Date(gv.expires_at) < new Date()) {
          await supabase
            .from('gift_vouchers')
            .update({ status: 'expired', updated_at: new Date().toISOString() })
            .eq('id', gv.id)
          return NextResponse.json({ error: 'This gift voucher has expired' }, { status: 400 })
        }

        // Apply full discount — gift voucher covers the entire price
        discountAmount = subtotal
        discountType = 'gift_voucher'
        giftVoucherId = gv.id

        console.log(`[BookingCreate] Gift voucher ${payload.voucherCode} applied — full discount R${subtotal}`)
      }
    }
    // ─────────────────────────────────────────────────────────────────────────

    // ── RETIRED SERVICE GATE ──────────────────────────────────────────────────
    // A service switched off in the `services` table is off sale. It stays
    // bookable only so customers holding a paid gift voucher can redeem it, so
    // a booking without a valid gift voucher must be rejected here — the
    // booking page is reachable by direct link. See lib/redemptionOnly.ts.
    if (service && service.active === false && !giftVoucherId) {
      console.warn(
        `[BookingCreate] Rejected booking for inactive service "${payload.serviceSlug}" — no valid gift voucher`
      )
      return NextResponse.json(
        {
          error:
            'This special has ended and is no longer available to book. If you hold a gift voucher for it, please enter your voucher code to continue.',
        },
        { status: 400 }
      )
    }
    // ─────────────────────────────────────────────────────────────────────────

    const cappedDiscount = Math.min(discountAmount, subtotal)
    const totalPrice = Math.max(0, subtotal - cappedDiscount)
    const depositDue = Math.max(0, Math.round(totalPrice * getDepositPercent(payload.serviceSlug)))
    const isZeroPayment = totalPrice === 0 || depositDue === 0

    let roomAllocation: MultiRoomAllocationResult
    try {
      roomAllocation = await allocateRoom(
        serviceArea,
        startDateTime,
        endDateTime,
        payload.peopleCount,
        undefined,
        payload.serviceSlug
      )
    } catch (err) {
      console.error('Room allocation error:', err)
      roomAllocation = { room_ids: [], room_names: [], assignments: [], error: 'Room allocation failed' }
    }

    if (roomAllocation.error || roomAllocation.room_ids.length === 0) {
      return NextResponse.json(
        { error: roomAllocation.error || 'No rooms available for this time slot. Please choose another time.' },
        { status: 409 }
      )
    }

    for (const roomId of roomAllocation.room_ids) {
      const blockingBlock = await getBlockingTimeBlock(roomId, startDateTime, endDateTime)
      if (blockingBlock) {
        const blockDesc = blockingBlock.is_full_day
          ? 'all day'
          : `${blockingBlock.start_time?.slice(0, 5)} to ${blockingBlock.end_time?.slice(0, 5)}`
        console.error(
          `[BookingCreate] Rejected — room ${roomId} is blocked by time block id=${blockingBlock.id}` +
          ` (${blockingBlock.room_id ? 'room-specific' : 'global'}) ${blockDesc}` +
          ` | requested ${startDateTime.toISOString()} – ${endDateTime.toISOString()}`
        )
        return NextResponse.json(
          { error: `Selected room is unavailable due to a time block (${blockDesc})` },
          { status: 409 }
        )
      }
    }

    const bookingStatus = isZeroPayment ? 'confirmed' : 'pending_payment'
    const isFreeBooking = !depositDue || depositDue <= 0

    const { data: booking, error: bookingError } = await supabase
      .from('bookings')
      .insert({
        customer_id: customerId,
        service_slug: payload.serviceSlug,
        people_count: payload.peopleCount,
        status: isFreeBooking ? 'confirmed' : bookingStatus,
        start_time: startDateTime.toISOString(),
        end_time: endDateTime.toISOString(),
        base_price: payload.basePrice,
        upsells_total: payload.upsellsTotal,
        weekend_surcharge_amount: weekendSurchargeAmount,
        discount_amount: cappedDiscount,
        discount_type: discountType,
        total_price: totalPrice,
        deposit_due: depositDue,
        payment_expires_at: isFreeBooking ? null : paymentExpiresAt.toISOString(),
        allergies: payload.customerAllergies || null,
        massage_pressure: payload.customerMassagePressure,
        medical_history: payload.customerMedicalHistory || null,
        customer_date_of_birth: payload.customerDateOfBirth || null,
        pressure_preferences: payload.pressureByPerson || {},
        is_pregnant: payload.customerIsPregnant || false,
        pregnancy_weeks: payload.customerPregnancyWeeks || null,
        voucher_code: payload.voucherCode || null,
        voucher_id: payload.voucherId || null,
        voucher_discount: Math.min(payload.voucherDiscount || 0, subtotal),
        room_id: roomAllocation.room_ids[0] || null,
        pricing_option_name: payload.pricingOptionName || null,
        terms_accepted: payload.termsAccepted,
        terms_accepted_at: payload.termsAcceptedAt,
      })
      .select('id, customer_id, status, deposit_due, discount_amount, discount_type, total_price, start_time, payment_expires_at, created_at, voucher_code, voucher_discount, room_id, pricing_option_name')
      .single()

    if (bookingError) {
      console.error('Booking creation error:', bookingError)
      return NextResponse.json(
        { error: 'Failed to create booking' },
        { status: 500 }
      )
    }

    // Pass the per-room split explicitly. Without it, booking_rooms.capacity_used
    // falls back to its column default of 1 for every room, which makes a split
    // booking look like a 1-person booking in each room it occupies.
    await assignRoomsToBooking(
      booking.id,
      roomAllocation.room_ids,
      roomAllocation.assignments.length > 0 ? roomAllocation.assignments : undefined
    )

    // ── REDEEM GIFT VOUCHER ───────────────────────────────────────────────────
    if (giftVoucherId) {
      const { error: redeemError } = await supabase
        .from('gift_vouchers')
        .update({
          status: 'redeemed',
          redeemed_at: new Date().toISOString(),
          redeemed_booking_id: booking.id,
          updated_at: new Date().toISOString(),
        })
        .eq('id', giftVoucherId)
        .eq('status', 'active') // safety: don't double-redeem

      if (redeemError) {
        console.error('[BookingCreate] Failed to mark gift voucher as redeemed:', redeemError)
      } else {
        console.log(`[BookingCreate] Gift voucher ${payload.voucherCode} redeemed for booking ${booking.id}`)
      }
    }
    // ─────────────────────────────────────────────────────────────────────────

    // ✅ PER-PERSON UPSELLS
    const hasPerPersonUpsells = payload.selectedUpsellsByPerson &&
      Object.values(payload.selectedUpsellsByPerson).some(arr => arr.length > 0)

    if (hasPerPersonUpsells) {
      const allUpsellIds = [...new Set(Object.values(payload.selectedUpsellsByPerson).flat())]

      if (allUpsellIds.length > 0) {
        const { data: upsells, error: upsellsError } = await supabase
          .from('upsells')
          .select('id, slug, price, quantity_rule, duration_added_minutes')
          .in('id', allUpsellIds)

        if (upsellsError) {
          console.error('Upsells query error:', upsellsError)
        }

        if (upsells && upsells.length > 0) {
          const upsellMap = new Map(upsells.map(u => [u.id, u]))
          const bookingUpsells: Array<{
            booking_id: string
            upsell_id: string
            quantity: number
            price_total: number
            duration_added_minutes: number
            person_number: number
          }> = []

          for (const [personKey, personUpsellIds] of Object.entries(payload.selectedUpsellsByPerson)) {
            const personNumber = parseInt(personKey, 10)
            for (const upsellId of personUpsellIds) {
              const upsell = upsellMap.get(upsellId)
              if (upsell) {
                bookingUpsells.push({
                  booking_id: booking.id,
                  upsell_id: upsell.id,
                  quantity: 1,
                  price_total: resolveUpsellPrice(upsell.price, upsell.quantity_rule, payload.durationMinutes),
                  duration_added_minutes: upsell.duration_added_minutes,
                  person_number: personNumber,
                })
              }
            }
          }

          if (bookingUpsells.length > 0) {
            const { error: insertError } = await supabase.from('booking_upsells').insert(bookingUpsells)
            if (insertError) {
              console.error('booking_upsells insert error:', insertError)
            }
          }
        }
      }
    } else if (payload.selectedUpsellIds && payload.selectedUpsellIds.length > 0) {
      // ✅ LEGACY UPSELLS PATH
      const { data: upsells, error: upsellsError } = await supabase
        .from('upsells')
        .select('id, slug, price, quantity_rule, duration_added_minutes')
        .in('id', payload.selectedUpsellIds)

      if (upsellsError) {
        console.error('Upsells query error (legacy):', upsellsError)
      }

      if (upsells && upsells.length > 0) {
        const bookingUpsells = upsells.map((upsell) => ({
          booking_id: booking.id,
          upsell_id: upsell.id,
          quantity: 1,
          price_total: resolveUpsellPrice(upsell.price, upsell.quantity_rule, payload.durationMinutes),
          duration_added_minutes: upsell.duration_added_minutes,
          person_number: 1,
        }))

        const { error: insertError } = await supabase.from('booking_upsells').insert(bookingUpsells)
        if (insertError) {
          console.error('booking_upsells insert error (legacy):', insertError)
        }
      }
    }

    // Record promo voucher usage (only for regular vouchers, not gift vouchers)
    if (hasPromoVoucher && payload.voucherId && discountType !== 'gift_voucher') {
      await recordVoucherUsage(supabase, payload.voucherId, booking.id, payload.voucherDiscount || 0)
    }

    await sendEmailNotifications(booking.id, startDateTime, isZeroPayment)

    return NextResponse.json({
      success: true,
      booking: {
        id: booking.id,
        customerId: booking.customer_id,
        status: booking.status,
        depositDue: booking.deposit_due,
        discountAmount: booking.discount_amount,
        discountType: booking.discount_type,
        totalPrice: booking.total_price,
        startTime: booking.start_time,
        paymentExpiresAt: booking.payment_expires_at,
        createdAt: booking.created_at,
        voucherCode: booking.voucher_code,
        voucherDiscount: booking.voucher_discount,
        roomId: booking.room_id,
      },
    })
  } catch (error) {
    console.error('Unexpected error:', error)
    return NextResponse.json(
      { error: 'An unexpected error occurred' },
      { status: 500 }
    )
  }
}
