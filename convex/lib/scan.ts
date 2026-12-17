import { fail } from "./errors";

/** Rows must come from `.take(cap + 1)`. Throws instead of silently dropping rows past the cap. */
export function assertWithinCap<T>(rows: T[], cap: number): T[] {
  if (rows.length > cap) fail("INTERNAL", "Device list too large for scan; needs indexed pagination");
  return rows;
}
