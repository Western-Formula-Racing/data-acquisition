/**
 * Colour families for state names, checked in order: red for faults, amber to lime on
 * the way to driving, green when driving or HV is active. Each state in a family takes
 * the family's next shade, so neighbouring states such as PRECHARGE_ENABLE and
 * PRECHARGE_OK still look different.
 */
const STATE_FAMILIES: Array<{ pattern: RegExp; shades: string[] }> = [
  { pattern: /FAULT|ERROR/, shades: ["#ef4444", "#be123c", "#f87171"] },
  { pattern: /PRECHARG|STARTUP|DELAY|ENABLE/, shades: ["#d97706", "#facc15", "#a3e635", "#fb923c"] },
  { pattern: /DRIVE|ACTIVE|READY|RUN/, shades: ["#22c55e", "#10b981"] },
  { pattern: /BALANC/, shades: ["#a855f7", "#d8b4fe"] },
  { pattern: /CHARG/, shades: ["#0ea5e9", "#7dd3fc"] },
  { pattern: /START|IDLE|INIT|OFF/, shades: ["#64748b", "#94a3b8"] },
];
const STATE_FALLBACK_COLORS = ["#14b8a6", "#f472b6", "#818cf8", "#eab308", "#06b6d4", "#c084fc"];

/** A colour for each named value of a state signal, so every state looks different. */
export function stateColors(names: Record<number, string> | null | undefined): Map<number, string> {
  const colors = new Map<number, string>();
  const used = new Map<number, number>();
  const values = Object.keys(names ?? {}).map(Number).sort((a, b) => a - b);
  for (const value of values) {
    const name = names![value].toUpperCase();
    const familyIdx = STATE_FAMILIES.findIndex((f) => f.pattern.test(name));
    if (familyIdx < 0) continue;
    const n = used.get(familyIdx) ?? 0;
    used.set(familyIdx, n + 1);
    const shades = STATE_FAMILIES[familyIdx].shades;
    colors.set(value, shades[n % shades.length]);
  }
  return colors;
}

export function stateColor(colors: Map<number, string>, value: number): string {
  return colors.get(value) ?? STATE_FALLBACK_COLORS[Math.abs(Math.trunc(value)) % STATE_FALLBACK_COLORS.length];
}
