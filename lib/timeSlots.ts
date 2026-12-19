export interface BusinessHours {
  open_time: string
  close_time: string
  after_hours_enabled: boolean
  after_hours_end_time: string | null
}

export interface ServiceTimeWindow {
  service_slug: string
  start_time: string
  end_time: string
}

export interface TimeBlock {
  id: string
  block_date: string
  start_time: string | null
  end_time: string | null
  is_full_day: boolean
  reason: string | null
  room_id?: string | null
}

export interface TimeSlotConfig {
  serviceSlug: string
  serviceDurationMinutes: number
  businessHours: BusinessHours
  serviceTimeWindow?: ServiceTimeWindow | null
  timeBlocks?: TimeBlock[]
}

export const BOOKING_BUFFER_MINUTES = 10
export const SLOT_INTERVAL_MINUTES = 10
export const AFTER_HOURS_START_TIME = '16:30'
export const LATEST_START_TIME = '17:30'
export const NORMAL_HOURS_START_TIME = '08:30'
export const AFTER_HOURS_BOOKING_START_TIME = '17:30'
const CROWNED_NIGHT_SERVICES = ['crowned-night-a', 'crowned-night-b']

// Minimum hours required between now and a booking slot
const MIN_ADVANCE_HOURS = 12

export const ROOM_GROUPS = {
  GROUP_1: { min: 1, max: 2 },
  GROUP_2: { min: 3, max: 4 },
  GROUP_3: { min: 5, max: 6 },
} as const

/**
 * Returns true if the booking slot is less than MIN_ADVANCE_HOURS (12h) from now.
 * When timeString is provided the check is against that specific slot datetime (in SAST).
 * When omitted it falls back to midnight of the given date, which is a safe conservative check.
 */
export function isSameDayBooking(dateString: string, timeString?: string): boolean {
  const bookingDateTime = timeString
    ? new Date(`${dateString}T${timeString}:00+02:00`)
    : new Date(`${dateString}T00:00:00+02:00`)
  const diffHours = (bookingDateTime.getTime() - Date.now()) / (1000 * 60 * 60)
  return diffHours < MIN_ADVANCE_HOURS
}

/**
 * Returns the earliest selectable date in YYYY-MM-DD format (SAST).
 * This is the calendar date that is MIN_ADVANCE_HOURS (12h) from now.
 * e.g. if it is currently 20:00 SAST, this returns tomorrow's date
 *      (because 20:00 + 12h = 08:00 tomorrow).
 *      If it is currently 03:00 SAST, this returns today's date
 *      (because 03:00 + 12h = 15:00 today, which is within business hours).
 */
export function getMinimumBookingDate(): string {
  const minBookingTime = new Date(Date.now() + MIN_ADVANCE_HOURS * 60 * 60 * 1000)
  return minBookingTime.toLocaleDateString('sv-SE', { timeZone: 'Africa/Johannesburg' })
}

/**
 * Returns today's calendar date in SAST, formatted YYYY-MM-DD.
 * Used as the `min` for admin date pickers: admins may move bookings
 * within the MIN_ADVANCE_HOURS window (including today), but not into the past.
 */
export function getTodayDate(): string {
  return new Date().toLocaleDateString('sv-SE', { timeZone: 'Africa/Johannesburg' })
}

function timeToMinutes(time: string): number {
  const [hours, minutes] = time.split(':').map(Number)
  return hours * 60 + minutes
}

function minutesToTime(minutes: number): string {
  const hours = Math.floor(minutes / 60)
  const mins = minutes % 60
  return `${hours.toString().padStart(2, '0')}:${mins.toString().padStart(2, '0')}`
}

export function generateTimeSlots(config: TimeSlotConfig): string[] {
  const { serviceSlug, serviceDurationMinutes, businessHours, serviceTimeWindow, timeBlocks } = config
  const slots: string[] = []
  const latestStartMinutes = timeToMinutes(LATEST_START_TIME)

  const isCrownedNight = CROWNED_NIGHT_SERVICES.includes(serviceSlug)

  if (isCrownedNight && serviceTimeWindow) {
    const windowStart = timeToMinutes(serviceTimeWindow.start_time)
    const windowEnd = timeToMinutes(serviceTimeWindow.end_time)

    for (let time = windowStart; time + serviceDurationMinutes <= windowEnd; time += SLOT_INTERVAL_MINUTES) {
      if (time <= latestStartMinutes) {
        slots.push(minutesToTime(time))
      }
    }
  } else {
    const openTime = timeToMinutes(businessHours.open_time)
    const closeTime = timeToMinutes(businessHours.close_time)
    const afterHoursEnd = businessHours.after_hours_enabled && businessHours.after_hours_end_time
      ? timeToMinutes(businessHours.after_hours_end_time)
      : closeTime

    for (let time = openTime; time + serviceDurationMinutes <= closeTime; time += SLOT_INTERVAL_MINUTES) {
      if (time <= latestStartMinutes) {
        slots.push(minutesToTime(time))
      }
    }

    if (businessHours.after_hours_enabled && businessHours.after_hours_end_time) {
      for (let time = closeTime; time + serviceDurationMinutes <= afterHoursEnd; time += SLOT_INTERVAL_MINUTES) {
        if (!slots.includes(minutesToTime(time)) && time <= latestStartMinutes) {
          slots.push(minutesToTime(time))
        }
      }
    }
  }

  if (timeBlocks && timeBlocks.length > 0) {
    return filterBlockedSlots(slots, timeBlocks, serviceDurationMinutes)
  }

  return slots
}

/**
 * Strict interval overlap — NO buffer applied.
 * A slot starting exactly when a block ends is NOT blocked.
 * Use this for time block checks only.
 */
export function overlapsTimeBlock(
  slotStartMin: number,
  slotEndMin: number,
  blockStartMin: number,
  blockEndMin: number
): boolean {
  return slotStartMin < blockEndMin && slotEndMin > blockStartMin
}

/**
 * Buffered overlap — applies BOOKING_BUFFER_MINUTES after existing booking end.
 * Use this for booking-vs-booking checks only.
 */
export function overlapsBooking(
  slotStartMin: number,
  slotEndMin: number,
  bookingStartMin: number,
  bookingEndMin: number
): boolean {
  const bufferedEnd = bookingEndMin + BOOKING_BUFFER_MINUTES
  return slotStartMin < bufferedEnd && slotEndMin > bookingStartMin
}

export function filterBlockedSlots(
  slots: string[],
  timeBlocks: TimeBlock[],
  serviceDurationMinutes: number
): string[] {
  const globalFullDayBlock = timeBlocks.find(block => block.is_full_day && !block.room_id)
  if (globalFullDayBlock) {
    console.log('[TimeSlots] Full-day global block — all slots removed. Reason:', globalFullDayBlock.reason)
    return []
  }

  const partialBlocks = timeBlocks.filter(block => !block.is_full_day && block.start_time && block.end_time)

  return slots.filter(slot => {
    const slotStart = timeToMinutes(slot)
    const slotEnd = slotStart + serviceDurationMinutes

    for (const block of partialBlocks) {
      const blockStart = timeToMinutes(block.start_time!)
      const blockEnd = timeToMinutes(block.end_time!)

      if (overlapsTimeBlock(slotStart, slotEnd, blockStart, blockEnd)) {
        console.log(
          `[TimeSlots] Slot ${slot} rejected — overlaps time block ${block.start_time?.slice(0,5)}-${block.end_time?.slice(0,5)}` +
          ` (NO buffer applied). Reason: ${block.reason || 'none'}`
        )
        return false
      }
    }

    return true
  })
}

export function isDateFullyBlocked(timeBlocks: TimeBlock[]): boolean {
  return timeBlocks.some(block => block.is_full_day)
}

export function isAfterHoursSlot(
  time: string,
  serviceSlug: string,
  _businessHours: BusinessHours
): boolean {
  if (CROWNED_NIGHT_SERVICES.includes(serviceSlug)) {
    return false
  }

  const slotMinutes = timeToMinutes(time)
  const afterHoursThreshold = timeToMinutes(AFTER_HOURS_START_TIME)

  return slotMinutes >= afterHoursThreshold
}

export function calculateAfterHoursSurcharge(
  time: string,
  serviceSlug: string,
  peopleCount: number,
  businessHours: BusinessHours,
  surchargePerPerson: number = 100
): number {
  if (!isAfterHoursSlot(time, serviceSlug, businessHours)) {
    return 0
  }

  return surchargePerPerson * peopleCount
}
