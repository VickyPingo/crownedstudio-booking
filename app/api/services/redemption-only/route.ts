import { NextResponse } from 'next/server'
import { getRedemptionOnlySlugs } from '@/lib/redemptionOnly'

export const dynamic = 'force-dynamic'

/**
 * Slugs of retired services (active = false) that still have paid, unexpired
 * gift vouchers against them. The admin booking modal uses this so the office
 * can still book a redemption over the phone. See lib/redemptionOnly.ts.
 */
export async function GET() {
  try {
    const slugs = await getRedemptionOnlySlugs()
    return NextResponse.json({ slugs })
  } catch (err) {
    console.error('[RedemptionOnly] Failed to load slugs:', err)
    return NextResponse.json({ slugs: [] })
  }
}
