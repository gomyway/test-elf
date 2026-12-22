export interface CartItem {
  readonly unitPrice: number;
  readonly quantity: number;
}

export function lineTotal(item: CartItem): number {
  return item.unitPrice * item.quantity;
}

export function cartTotal(items: readonly CartItem[]): number {
  return items.reduce((sum, item) => sum + lineTotal(item), 0);
}

export function applyDiscount(total: number, percent: number): number {
  if (percent < 0 || percent > 100) {
    throw new RangeError(`discount out of range: ${percent}`);
  }
  const discounted = total * (1 - percent / 100);
  return Math.round(discounted * 100) / 100;
}
