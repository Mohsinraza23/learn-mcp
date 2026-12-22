// Small text helpers the components share. Money and dates are never
// reformatted: the screen shows the exact text the server sent.

export type Cell = string | number | null | undefined;

// What stands in for a missing value.
export const NONE = "–";
export const show = (value: Cell): string => (value === null || value === undefined ? NONE : String(value));

// "total_spent" -> "Total spent"
export const labelOf = (column: string): string => {
  const words = column.replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
};

export const count = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;

// "2026-01-01 to latest sale", or "All time".
export const rangeText = (from: string | null, to: string | null): string => (from || to ? `${from ?? "First sale"} to ${to ?? "latest sale"}` : "All time");
