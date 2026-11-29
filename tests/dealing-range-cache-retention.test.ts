import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ExchangeAdapter } from '../server/adapters/ExchangeAdapter.ts';
import { RadarDatabase } from '../server/db/RadarDatabase.ts';
import {
  computePremiumDiscount,
  SMC_CLOSED_BAR_RETENTION,
} from '../server/engine/PremiumDiscount.ts';
import { SmcBatchScanService } from '../server/services/SmcBatchScanService.ts';
import type {
  DataProvenance,
  ExchangeId,
  Kline,
  MarketTicker,
  Timeframe,
} from '../src/types/market.ts';

function provenance(anchorMs: number, source: string): DataProvenance {
  return {
    source,
    fetchedAt: new Date(anchorMs).toISOString(),
    stale: false,
    fallback: false,
    missingData: [],
    isDemo: false,
  };
}

function ticker(anchorMs: number): MarketTicker {
  return {
    symbol: 'BTCUSDT',
    baseAsset: 'BTC',
    quoteAsset: 'USDT',
    lastPrice: 100,
    bidPrice: 99.99,
    askPrice: 100.01,
    spreadPercent: 0.02,
    priceChangePercent24h: 1.2,
    quoteVolume24h: 150_000_000,
    fundingRate: 0.0001,
    nextFundingTime: anchorMs + 3_600_000,
    openInterest: 500_000,
    openInterestValue: 50_000_000,
    provenance: provenance(anchorMs, 'Binance USDⓈ-M Futures REST (/fapi/v1/ticker/24hr)'),
  };
}

function barsFor(timeframe: Timeframe, anchorMs: number, limit: number): Kline[] {
  const stepMs =
    timeframe === '5m' ? 300_000 : timeframe === '15m' ? 900_000 : timeframe === '1h' ? 3_600_000 : 14_400_000;
  const alignedCloseMs = Math.floor(anchorMs / stepMs) * stepMs - 1;
  const bars: Kline[] = [];
  for (let i = 0; i < limit; i++) {
    const closeTime = alignedCloseMs - (limit - 1 - i) * stepMs;
    const openTime = closeTime - stepMs + 1;
    let high = 105;
    let low = 95;
    let close = 100;
    if (timeframe === '15m' && i === 8) {
      high = 98;
      low = 50;
      close = 90;
    } else if (timeframe === '15m' && i === Math.min(100, limit - 3)) {
      high = 200;
      low = 110;
      close = 150;
    }
    bars.push({
      openTime,
      closeTime,
      open: 100,
      high,
      low,
      close,
      volume: 10,
      quoteVolume: 2_000_000,
      isClosed: true,
    });
  }
  return bars;
}

class RetentionMockAdapter implements ExchangeAdapter {
  public readonly id: ExchangeId = 'binance_usdm';
  public readonly displayName = 'Binance USDⓈ-M Futures (retention test)';
  public readonly enabled = true;
  public readonly isDemo = false;
  public readonly status = 'LIVE' as const;
  public readonly anchorMs: number;
  public klineFetchCalls: Array<{ timeframe: Timeframe; limit: number }> = [];

  constructor(anchorMs: number) {
    this.anchorMs = anchorMs;
  }

  async fetchMarketSnapshot() {
    return {
      tickers: [ticker(this.anchorMs)],
      provenance: provenance(this.anchorMs, 'Binance USDⓈ-M Futures REST (/fapi/v1/ticker/24hr)'),
    };
  }

  async fetchKlines(_symbol: string, timeframe: Timeframe, limit = 60) {
    this.klineFetchCalls.push({ timeframe, limit });
    return {
      klines: barsFor(timeframe, this.anchorMs, limit),
      provenance: provenance(
        this.anchorMs,
        `Binance USDⓈ-M Futures REST (/fapi/v1/klines BTCUSDT ${timeframe})`
      ),
    };
  }

  async fetchOpenInterest() {
    return {
      openInterest: 500_000,
      openInterestValue: 50_000_000,
      provenance: provenance(this.anchorMs, 'Binance USDⓈ-M Futures REST (/fapi/v1/openInterest BTCUSDT)'),
    };
  }
}

describe('dealing-range cache retention through the batch scan', () => {
  it('keeps a swing outside the last 60 bars and uses it as the range low', async () => {
    const step15m = 900_000;
    const anchorMs = Math.floor(Date.now() / step15m) * step15m + 30_000;
    const adapter = new RetentionMockAdapter(anchorMs);
    const dbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'radar-retention-')), 'radar.sqlite');
    const db = new RadarDatabase(dbPath);
    const scanner = new SmcBatchScanService({
      db,
      adapters: {
        binance_usdm: adapter,
        bybit_linear: adapter,
        bingx_swap: adapter,
        demo_synthetic: adapter,
      },
    });

    await scanner.priorityRefreshSymbol({
      symbol: 'BTCUSDT',
      exchange: 'binance_usdm',
      mode: 'live',
      executeImmediately: true,
      forceRefresh: true,
    });

    const cold15m = adapter.klineFetchCalls.filter((call) => call.timeframe === '15m');
    assert.ok(cold15m.length >= 1);
    assert.ok(cold15m.every((call) => call.limit >= SMC_CLOSED_BAR_RETENTION));
    assert.equal(SMC_CLOSED_BAR_RETENTION, 122);

    const cached = db.getSmcCandlesCache('binance_usdm', 'BTCUSDT', '15m', anchorMs + 10_000);
    assert.ok(cached);
    assert.ok(cached.klines.length >= SMC_CLOSED_BAR_RETENTION);
    const lowIndex = cached.klines.findIndex((bar) => bar.low === 50);
    assert.ok(lowIndex >= 0);
    assert.ok(lowIndex < cached.klines.length - 60);

    const zone = computePremiumDiscount({
      candles: cached.klines,
      price: 100,
      swingConfirmationBars: 2,
    });
    assert.equal(zone.rangeLow, 50);
    assert.notEqual(zone.zone, 'UNAVAILABLE');

    const clipped = computePremiumDiscount({
      candles: cached.klines.slice(-60),
      price: 100,
      swingConfirmationBars: 2,
    });
    assert.equal(clipped.zone, 'UNAVAILABLE');
  });
});
