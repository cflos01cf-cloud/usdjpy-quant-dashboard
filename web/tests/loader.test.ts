import { describe, it, expect } from "vitest";
import { loadCandles, aggregate, nextUtcMidnight, type CacheRow } from "../lib/data/loader";
import { DataProviderError, classifyLimit } from "../lib/data/twelvedata";
import { dataStatus } from "../lib/data/quality";
import { TF_SECONDS, type Timeframe, type Candle } from "../lib/engine/types";
import { synthCandles } from "./helpers";

// martes 10:02 UTC (mercado abierto)
const NOW = Date.UTC(2026, 10, 24, 10, 2) / 1000;
const series = (tf: Timeframe, n = 400) => synthCandles(n, TF_SECONDS[tf], NOW - n * TF_SECONDS[tf] - TF_SECONDS[tf]);
const row = (tf: Timeframe, ageSec: number): [Timeframe, CacheRow] => [tf, { tf, candles: series(tf), fetched_at: new Date((NOW - ageSec) * 1000).toISOString() }];

function fetcher(calls: Timeframe[], fail?: (tf: Timeframe) => Error | null) {
  return async (tf: Timeframe) => {
    calls.push(tf);
    const e = fail?.(tf);
    if (e) throw e;
    return series(tf);
  };
}

describe("cargador de velas", () => {
  it("ciclo normal sin operación abierta: sólo M5 (M15 se arma de M5, sin M1)", async () => {
    const calls: Timeframe[] = [];
    const cache = new Map([row("H1", 60), row("H4", 60), row("D1", 60)]);
    const r = await loadCandles({ now: NOW, cache, fetcher: fetcher(calls), needM1: false, mode: "live" });
    expect(calls).toEqual(["M5"]);
    expect(r.credits).toBe(1);
    expect(r.candles.M15!.length).toBeGreaterThan(100);
    expect(r.candles.M1).toBeUndefined();
    // M15 derivada: ninguna vela en formación
    expect(r.candles.M15!.at(-1)!.time + 900).toBeLessThanOrEqual(NOW);
  });

  it("con operación abierta pide M1; H1 vencida se pide; nunca más de 4 llamadas", async () => {
    const calls: Timeframe[] = [];
    const r = await loadCandles({ now: NOW, cache: new Map(), fetcher: fetcher(calls), needM1: true, mode: "live" });
    expect(calls).toEqual(["M5", "M1", "H1", "H4"]);
    expect(r.credits).toBe(4);
  });

  it("un 429 por minuto detiene el ciclo (sin reintentos) y usa el caché", async () => {
    const calls: Timeframe[] = [];
    const cache = new Map([row("M5", 400), row("H1", 4000), row("H4", 9000), row("D1", 90000)]);
    const r = await loadCandles({ now: NOW, cache, needM1: false, mode: "live",
      fetcher: fetcher(calls, (tf) => (tf === "H1" ? new DataProviderError("TwelveData: You have run out of API credits for the current minute", 429, "minute") : null)) });
    expect(calls).toEqual(["M5", "H1"]);
    expect(r.rateLimited).toBe(true);
    expect(r.blockUntil).toBeNull();
    expect(r.candles.H1?.length).toBeGreaterThan(0); // del caché
  });

  it("cupo diario agotado: bloquea hasta 00:00 UTC y después no llama", async () => {
    const calls: Timeframe[] = [];
    const r = await loadCandles({ now: NOW, cache: new Map(), needM1: false, mode: "live",
      fetcher: fetcher(calls, () => new DataProviderError("TwelveData: You have run out of API credits for the day", 429, "day")) });
    expect(calls).toEqual(["M5"]);
    expect(r.blockUntil).toBe(nextUtcMidnight(NOW));
    const calls2: Timeframe[] = [];
    const r2 = await loadCandles({ now: NOW + 600, cache: new Map(), fetcher: fetcher(calls2), needM1: false, mode: "live", blockedUntil: r.blockUntil });
    expect(calls2).toEqual([]);
    expect(r2.errors[0]).toMatch(/Cupo diario/);
  });

  it("fin de semana: descarga una vez tras el cierre y luego sólo caché", async () => {
    const close = NOW - 3600;
    const calls: Timeframe[] = [];
    await loadCandles({ now: NOW, cache: new Map([row("M5", 7200)]), fetcher: fetcher(calls), needM1: false, mode: "closeOnce", closeTime: close });
    expect(calls).toEqual(["M5", "H1", "H4", "D1"]);
    const calls2: Timeframe[] = [];
    const fresh = new Map((["M5", "H1", "H4", "D1"] as Timeframe[]).map((tf) => row(tf, 60)));
    await loadCandles({ now: NOW, cache: fresh, fetcher: fetcher(calls2), needM1: false, mode: "closeOnce", closeTime: close });
    expect(calls2).toEqual([]);
  });

  it("clasifica mensajes de TwelveData y el estado LIVE con M5", () => {
    expect(classifyLimit(429, "You have run out of API credits for the day.")).toBe("day");
    expect(classifyLimit(429, "You have run out of API credits for the current minute.")).toBe("minute");
    expect(dataStatus(NOW - 400, NOW, 300)).toBe("LIVE");
    expect(dataStatus(NOW - 500, NOW, 300)).toBe("DELAYED");
    expect(dataStatus(NOW - 100, NOW, 60)).toBe("LIVE");
  });

  it("aggregate respeta OHLC", () => {
    const c: Candle[] = [{ time: 0, open: 1, high: 2, low: 0.5, close: 1.5 }, { time: 300, open: 1.5, high: 3, low: 1, close: 2 }, { time: 600, open: 2, high: 2.5, low: 0.2, close: 1 }];
    expect(aggregate(c, 900)).toEqual([{ time: 0, open: 1, high: 3, low: 0.2, close: 1 }]);
  });
});
