/**
 * Where the live timeline starts. A message drops samples older than the retention window
 * only when a new one of it arrives, so a slow one (some BMS messages go 20 s between
 * sends) keeps samples from before the window. Starting at the oldest sample made the
 * start lag and then jump, and fast lanes like the VCU state showed "no data" at the left
 * in between. The start is the window's edge instead, so things slide off smoothly.
 * Older data in the cold store, where there is one, still extends it.
 */
export function liveCollectionStart(
  hotOldest: number | null,
  hotNewest: number | null,
  retentionMs: number,
  coldOldest: number | null = null,
): number | null {
  const hotStart =
    hotOldest !== null && hotNewest !== null ? Math.max(hotOldest, hotNewest - retentionMs) : hotOldest;
  if (hotStart !== null && coldOldest !== null) return Math.min(hotStart, coldOldest);
  return hotStart ?? coldOldest;
}
