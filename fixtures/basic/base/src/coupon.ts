export interface Coupon {
  readonly code: string;
  readonly percent: number;
}

export function couponPercent(coupon: Coupon): number {
  return coupon.percent;
}
