export interface Coupon {
  readonly code: string;
  readonly percent: number;
}

export function couponPercent(coupon: Coupon): number {
  return coupon.percent;
}

export function parseCoupon(raw: string): Coupon | null {
  const match = /^([A-Z0-9]{3,12}):(\d{1,2})$/.exec(raw.trim());
  if (match === null) {
    return null;
  }
  const [, code, percentText] = match;
  const percent = Number(percentText);
  if (code === undefined || percent > 100) {
    return null;
  }
  return { code, percent };
}
