import { FETCH_PLAN, MAX_CALLS_PER_CYCLE } from "../config";
import { TF_SECONDS, type Candle, type Timeframe } from "../engine/types";
import { tradingDayKey } from "../engine/sessions";
import { validateCandles, type QualityReport } from "./quality";
import { DataProviderError } from "./twelvedata";

export type Fetcher = (tf: Timeframe, outputsize: number) => Promise<Candle[]>;
export interface CacheRow { tf: Timeframe; candles: Candle[]; fetched_at: string }

export interface LoadResult {
  candles: Partial<Record<Timeframe, Candle[]>>;
  reports: QualityReport[];
  credits: number;
  errors: string[];
  /** filas a guardar en candles_cache */
  writes: { tf: Timeframe; candles: Candle[]; fetched_at: string; last_close: number | null }[];
  /** si TwelveData dijo que se acabó el cupo del día: bloquear hasta este instante (UTC s) */
  blockUntil: number | null;
  rateLimited: boolean;
}

/** Agrega velas a una temporalidad mayor (buckets alineados a UTC). La vela incompleta la descarta validateCandles. */
export function aggregate(src: Candle[], tfSec: number): Candle[] {
  const out: Candle[] = [];
  for (const c of src) {
    const t = c.time - (c.time % tfSec);
    const l = out[out.length - 1];
    if (l && l.time === t) {
      l.high = Math.max(l.high, c.high);
      l.low = Math.min(l.low, c.low);
      l.close = c.close;
    } else out.push({ time: t, open: c.open, high: c.high, low: c.low, close: c.close });
  }
  return out;
}

/** 00:00 UTC del día siguiente: TwelveData reinicia el cupo diario a medianoche UTC. */
export const nextUtcMidnight = (now: number) => (Math.floor(now / 86400) + 1) * 86400;

/**
 * Plan de descarga por ciclo. Prioridad: M5 (cada ciclo) → M1 (sólo si hay operación abierta) → H1 → H4 → D1.
 * M15 NO se descarga: se arma desde M5. Máximo MAX_CALLS_PER_CYCLE llamadas; ante un 429 se detiene y usa caché.
 *   mode "live": refresco normal · "closeOnce": fin de semana, sólo si el caché es anterior al cierre · "cacheOnly": nada
 */
export async function loadCandles(p: {
  now: number;
  cache: Map<Timeframe, CacheRow>;
  fetcher: Fetcher | null;
  needM1: boolean;
  mode: "live" | "closeOnce" | "cacheOnly";
  closeTime?: number | null;
  blockedUntil?: number | null;
}): Promise<LoadResult> {
  const { now, cache } = p;
  const r: LoadResult = { candles: {}, reports: [], credits: 0, errors: [], writes: [], blockUntil: null, rateLimited: false };
  const blocked = p.blockedUntil && now < p.blockedUntil;
  if (blocked) r.errors.push(`Cupo diario de TwelveData agotado: sin descargas hasta ${new Date(p.blockedUntil! * 1000).toISOString().slice(11, 16)} UTC (se usa el caché)`);
  const order: Timeframe[] = ["M5", ...(p.needM1 ? (["M1"] as Timeframe[]) : []), "H1", "H4", "D1"];
  let calls = 0;
  let stop = !p.fetcher || blocked || p.mode === "cacheOnly";
  const raw: Partial<Record<Timeframe, Candle[]>> = {};
  for (const tf of order) {
    const c = cache.get(tf);
    const fetchedAt = c ? Date.parse(c.fetched_at) / 1000 : -Infinity;
    let due: boolean;
    if (p.mode === "closeOnce") due = !c || (p.closeTime != null && fetchedAt < p.closeTime);
    else {
      const dayChanged = !!c && tf === "D1" && tradingDayKey(fetchedAt) !== tradingDayKey(now);
      due = !c || now - fetchedAt >= FETCH_PLAN[tf].refreshSec || dayChanged;
    }
    if (!due || stop) continue;
    if (calls >= MAX_CALLS_PER_CYCLE) break;
    calls++;
    try {
      raw[tf] = await p.fetcher!(tf, FETCH_PLAN[tf].outputsize);
      r.credits++;
    } catch (e) {
      const err = e as DataProviderError;
      r.errors.push(`${tf}: ${err.message}`);
      if (err.limit === "day") { r.blockUntil = nextUtcMidnight(now); stop = true; }
      else if (err.limit === "minute") { r.rateLimited = true; stop = true; }
    }
  }
  const iso = new Date(now * 1000).toISOString();
  for (const tf of ["M5", "M1", "H1", "H4", "D1"] as Timeframe[]) {
    if (tf === "M1" && !raw.M1 && !p.needM1) continue; // M1 sólo se usa si se pidió
    const src = raw[tf] ?? cache.get(tf)?.candles ?? [];
    if (!src.length && tf === "M1") continue;
    const v = validateCandles(tf, src, now);
    r.reports.push(v.report);
    r.candles[tf] = v.candles;
    if (raw[tf] && v.candles.length) r.writes.push({ tf, candles: v.candles, fetched_at: iso, last_close: v.report.lastClose });
  }
  // M15 derivada de M5 (sin crédito). validateCandles elimina el bucket aún incompleto.
  if (r.candles.M5?.length) {
    const v = validateCandles("M15", aggregate(r.candles.M5, TF_SECONDS.M15), now);
    r.reports.push(v.report);
    r.candles.M15 = v.candles;
    if (raw.M5) r.writes.push({ tf: "M15", candles: v.candles, fetched_at: iso, last_close: v.report.lastClose });
  }
  return r;
}
