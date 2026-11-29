import type { Candle, Timeframe } from "../engine/types";

const INTERVAL: Record<Timeframe, string> = { M1: "1min", M5: "5min", M15: "15min", H1: "1h", H4: "4h", D1: "1day" };
const BASE = "https://api.twelvedata.com";

/** minute = límite por minuto (8 en plan gratuito) · day = cupo diario (800) agotado. */
export type LimitKind = "minute" | "day" | null;

export class DataProviderError extends Error {
  constructor(msg: string, public code?: number, public limit: LimitKind = null) {
    super(msg);
  }
}

/** Clasifica el mensaje de TwelveData: "...run out of API credits for the current minute" vs "...for the day". */
export function classifyLimit(code: number | undefined, message: string): LimitKind {
  const m = message.toLowerCase();
  if (m.includes("for the day") || m.includes("daily")) return "day";
  if (code === 429 || m.includes("for the current minute") || m.includes("api credits") || m.includes("rate limit")) return "minute";
  return null;
}

interface TdValue { datetime: string; open: string; high: string; low: string; close: string; volume?: string }

/** Velas OHLC de TwelveData en UTC, orden ascendente. Lanza error si no hay datos: nunca simula. */
export async function fetchCandles(tf: Timeframe, outputsize: number, apiKey: string, opts: { endDate?: string; signal?: AbortSignal } = {}): Promise<Candle[]> {
  const u = new URL(`${BASE}/time_series`);
  u.searchParams.set("symbol", "USD/JPY");
  u.searchParams.set("interval", INTERVAL[tf]);
  u.searchParams.set("outputsize", String(outputsize));
  u.searchParams.set("timezone", "UTC");
  u.searchParams.set("order", "ASC");
  u.searchParams.set("apikey", apiKey);
  if (opts.endDate) u.searchParams.set("end_date", opts.endDate);
  const j = await fetchJson(u.toString(), opts.signal);
  if (j.status === "error") {
    const msg = String(j.message ?? "error");
    throw new DataProviderError(`TwelveData ${tf}: ${msg}`, j.code, classifyLimit(j.code, msg));
  }
  const vals: TdValue[] = j.values ?? [];
  if (!vals.length) throw new DataProviderError(`TwelveData ${tf}: respuesta sin velas`);
  return vals.map((v) => ({
    time: Math.floor(Date.parse(v.datetime.replace(" ", "T") + (v.datetime.length <= 10 ? "T00:00:00Z" : "Z")) / 1000),
    open: +v.open,
    high: +v.high,
    low: +v.low,
    close: +v.close,
    volume: v.volume ? +v.volume : undefined,
  }));
}

/**
 * Reintenta SOLO errores de red (reconexión). Un 429 NO se reintenta: reintentarlo en el mismo minuto
 * vuelve a chocar con el límite y alimenta el problema. El mensaje real de TwelveData se conserva.
 */
async function fetchJson(url: string, signal?: AbortSignal, attempts = 2) {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    let res: Response;
    try {
      res = await fetch(url, { signal, cache: "no-store" });
    } catch (e) {
      lastErr = e;
      if (signal?.aborted) break;
      await new Promise((r) => setTimeout(r, 800));
      continue;
    }
    let body: { status?: string; code?: number; message?: string; values?: TdValue[] } = {};
    try { body = await res.json(); } catch { /* cuerpo no JSON */ }
    if (res.status === 429 || body.code === 429) {
      const msg = body.message ?? "HTTP 429";
      throw new DataProviderError(`TwelveData: ${msg}`, 429, classifyLimit(429, msg));
    }
    if (!res.ok) throw new DataProviderError(`HTTP ${res.status}${body.message ? `: ${body.message}` : ""}`, res.status);
    return body;
  }
  throw lastErr instanceof Error ? new DataProviderError(`Red: ${lastErr.message}`) : new DataProviderError(String(lastErr));
}
