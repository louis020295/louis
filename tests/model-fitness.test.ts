import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  classifyMarketRegimeSeries,
  evaluateSymbolModelFitness,
} from '../server/engine/ModelFitnessEvaluator.ts';
import { DemoExchangeAdapter } from '../server/adapters/ExchangeAdapter.ts';
import { Kline } from '../src/types/market.ts';

function makeTrendKlines(
  count: number,
  direction: 'UP' | 'DOWN' | 'FLAT',
  startPrice = 100
): Kline[] {
  const klines: Kline[] = [];
  const stepMs = 60 * 60 * 1000;
  const baseTime = Date.UTC(2026, 0, 1, 0, 0, 0);
  let price = startPrice;
  for (let i = 0; i < count; i++) {
    const open = price;
    const delta =
      direction === 'UP'
        ? 0.8 + (i % 3 === 0 ? 0.3 : 0.1)
        : direction === 'DOWN'
          ? -(0.8 + (i % 3 === 0 ? 0.3 : 0.1))
          : Math.sin(i * 0.9) * 0.4;
    const close = Math.max(5, open + delta);
    const high = Math.max(open, close) + 0.6;
    const low = Math.max(1, Math.min(open, close) - 0.6);
    const quoteVolume = 500_000 + (i % 5) * 40_000;
    const takerBuyQuoteVolume =
      direction === 'UP'
        ? quoteVolume * 0.64
        : direction === 'DOWN'
          ? quoteVolume * 0.36
          : quoteVolume * 0.5;
    klines.push({
      openTime: baseTime + i * stepMs,
      closeTime: baseTime + (i + 1) * stepMs - 1,
      open,
      high,
      low,
      close,
      volume: quoteVolume / close,
      quoteVolume,
      takerBuyQuoteVolume,
      isClosed: true,
    });
    price = close;
  }
  return klines;
}

describe('Single-Symbol 4-Model Historical Fitness & Regime Engine', () => {
  it('1. classifyMarketRegimeSeries distinguishes BULLISH, BEARISH, and RANGING cleanly', () => {
    const up = classifyMarketRegimeSeries(makeTrendKlines(120, 'UP', 100));
    const down = classifyMarketRegimeSeries(makeTrendKlines(120, 'DOWN', 300));
    const flat = classifyMarketRegimeSeries(makeTrendKlines(120, 'FLAT', 100));

    assert.equal(up[up.length - 1].regime, 'BULLISH');
    assert.equal(down[down.length - 1].regime, 'BEARISH');
    assert.equal(flat[flat.length - 1].regime, 'RANGING');
    assert.ok((up[up.length - 1].adx14 ?? 0) >= 20);
    assert.ok((down[down.length - 1].adx14 ?? 0) >= 20);
  });

  it('2. evaluateSymbolModelFitness ignores unclosed bars, computes all 4 models, and enforces unified config', async () => {
    const demo = new DemoExchangeAdapter();
    const { klines } = await demo.fetchKlines('BTCUSDT', '1h', 420);
    const withUnclosed: Kline[] = [
      ...klines,
      {
        ...klines[klines.length - 1],
        openTime: klines[klines.length - 1].openTime + 3600_000,
        closeTime: klines[klines.length - 1].closeTime + 3600_000,
        isClosed: false,
      },
    ];

    const report = evaluateSymbolModelFitness({
      symbol: 'BTCUSDT',
      timeframe: '1h',
      klines: withUnclosed,
      lookbackBars: 300,
    });

    assert.equal(report.symbol, 'BTCUSDT');
    assert.equal(report.timeframe, '1h');
    assert.equal(report.lookbackBars, 300);
    assert.equal(report.models.length, 4);
    assert.deepEqual(
      report.models.map((m) => m.modelId),
      ['SMC', 'IFVG', 'ICT', 'ORDER_FLOW']
    );
    assert.equal(report.settlementConfig.stopAtrMultiple, 1.5);
    assert.equal(report.settlementConfig.rewardRiskRatio, 1.5);
    assert.equal(report.settlementConfig.maxHoldingBars, 24);
    assert.equal(report.settlementConfig.minOverallSamples, 5);
    assert.equal(report.settlementConfig.minRegimeSamples, 3);
    assert.ok(report.orderFlowProxyDisclosureZh.includes('Taker Buy'));

    // Verify unclosed bar was excluded from currentRegime barTimeMs
    const lastClosed = klines.filter((k) => k.isClosed).slice(-1)[0];
    assert.equal(report.currentRegime.barTimeMs, lastClosed.openTime);

    // Verify sample threshold invariant on every model
    for (const m of report.models) {
      assert.equal(m.insufficientSample, m.trades < 5);
      for (const rKey of ['BULLISH', 'BEARISH', 'RANGING'] as const) {
        assert.equal(
          m.byRegime[rKey].sufficientSample,
          m.byRegime[rKey].trades >= 3
        );
      }
    }
  });
});
