import { supabaseAdmin } from '@/lib/supabase/server'

/**
 * "Redemption-only" services.
 *
 * A promotion is retired by setting `active = false` on its `services` row.
 * That immediately hides it from the home page, the booking pages and the
 * gift voucher purchase page — which is what we want for new sales.
 *
 * The problem: promotions like `christmas-voucher` are sold as gift vouchers
 * that are redeemed later by booking the same slug. Switching the service off
 * while paid, unredeemed vouchers are still in circulation locks those
 * customers out of booking what they already paid for.
 *
 * So an inactive service that still has at least one paid, unexpired voucher
 * against it stays bookable — but only with a valid gift voucher code, which
 * is enforced server-side in `app/api/bookings/create/route.ts`. It does not
 * reappear in any service list and it cannot be bought as a voucher again.
 */

/** Slugs that are inactive but still have paid, unexpired vouchers against them. */
export async function getRedemptionOnlySlugs(): Promise<string[]> {
  const { data: vouchers } = await supabaseAdmin
    .from('gift_vouchers')
    .select('service_slug')
    .eq('status', 'active')
    .gt('expires_at', new Date().toISOString())

  const voucherSlugs = Array.from(
    new Set((vouchers || []).map((v) => v.service_slug).filter(Boolean))
  ) as string[]

  if (voucherSlugs.length === 0) return []

  const { data: inactiveServices } = await supabaseAdmin
    .from('services')
    .select('slug')
    .in('slug', voucherSlugs)
    .eq('active', false)

  return (inactiveServices || []).map((s) => s.slug as string)
}

/** True when this slug is inactive but still redeemable by voucher holders. */
export async function isRedemptionOnlySlug(slug?: string | null): Promise<boolean> {
  if (!slug) return false

  const { data: service } = await supabaseAdmin
    .from('services')
    .select('slug, active')
    .eq('slug', slug)
    .maybeSingle()

  // Unknown service, or still on sale — nothing special to do.
  if (!service || service.active) return false

  const { data: vouchers } = await supabaseAdmin
    .from('gift_vouchers')
    .select('id')
    .eq('service_slug', slug)
    .eq('status', 'active')
    .gt('expires_at', new Date().toISOString())
    .limit(1)

  return !!vouchers && vouchers.length > 0
}
