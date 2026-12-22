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
