// Límite de intentos de PIN por dirección: después de varios PIN malos seguidos,
// esa dirección queda bloqueada un rato. Un PIN de 4 dígitos sin límite se adivina
// en segundos; con 5 intentos cada 5 minutos tardaría semanas.

export class PinGuard {
  private readonly fails = new Map<string, { count: number; until: number }>();

  constructor(
    private readonly maxFails = 5,
    private readonly blockMs = 5 * 60_000,
  ) {}

  /** ¿Esta dirección está bloqueada ahora? */
  isBlocked(who: string, now = Date.now()): boolean {
    return this.waitMs(who, now) > 0;
  }

  /** Cuánto le falta a esta dirección para poder probar otra vez; 0 si no está bloqueada. */
  waitMs(who: string, now = Date.now()): number {
    const entry = this.fails.get(who);
    if (!entry || entry.until === 0) return 0;
    if (now >= entry.until) {
      this.fails.delete(who);
      return 0;
    }
    return entry.until - now;
  }

  /** Anota un PIN malo; devuelve true si con este quedó bloqueada. */
  fail(who: string, now = Date.now()): boolean {
    const entry = this.fails.get(who) ?? { count: 0, until: 0 };
    entry.count += 1;
    if (entry.count >= this.maxFails) entry.until = now + this.blockMs;
    this.fails.set(who, entry);
    return entry.until > 0;
  }

  /** Un PIN bueno borra la cuenta de esa dirección. */
  success(who: string): void {
    this.fails.delete(who);
  }
}
