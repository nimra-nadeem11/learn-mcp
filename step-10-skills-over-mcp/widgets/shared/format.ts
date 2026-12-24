// Small display helpers shared by the widgets.

const rupees = new Intl.NumberFormat("en-PK", { maximumFractionDigits: 0 });

/** 125000 -> "PKR 125,000". Amounts in this server are always PKR. */
export function pkr(amount: number): string {
  return `PKR ${rupees.format(amount)}`;
}

/** Reads a number from a summary row, where a cell can be a number, text or null. */
export function asNumber(value: unknown): number {
  return typeof value === "number" ? value : Number(value ?? 0) || 0;
}
