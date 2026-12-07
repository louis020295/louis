import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { computePremiumDiscount } from '../server/engine/PremiumDiscount.ts';
import { impulseFromSequence } from '../server/engine/SmcRuleEngine.ts';
import type { Kline } from '../src/types/market.ts';

function candle(index: number, open: number, high: number, low: number, close: number): Kline {
  const openTime = 1_700_000_000_000 + index * 60_000;
  return {
    openTime,
    open,
    high,
    low,
    close,
    volume: 1,
    closeTime: openTime + 59_000,
    quoteVolume: 100,
    isClosed: true,
  };
}

/**
 * Confirmation of 2: swing low at index 4 (low 100), swing high at index 10 (high 200).
 * Neighbors stay inside (110, 190) so only those two pivots print.
 */
function dealingRange(): Kline[] {
  const bars: Kline[] = [];
  for (let i = 0; i < 16; i++) {
    bars.push(candle(i, 150, 160, 140, 150));
  }
  bars[4] = candle(4, 130, 135, 100, 120);
  bars[10] = candle(10, 170, 200, 165, 180);
  return bars;
}

describe('premium / discount / OTE', () => {
  it('places a bullish retracement in discount and inside the 0.62–0.79 OTE', () => {
    const candles = dealingRange();
    // Later swing is the high → bullish OTE.
    // OTE = 200 - 0.79*(100) .. 200 - 0.62*(100) = 121 .. 138
    const price = 130;
    const zone = computePremiumDiscount({
      candles,
      price,
      swingConfirmationBars: 2,
      timeframe: '15m',
    });
    assert.equal(zone.rangeLow, 100);
    assert.equal(zone.rangeHigh, 200);
    assert.equal(zone.equilibrium, 150);
    assert.equal(zone.pricePositionPct, 30);
    assert.equal(zone.zone, 'DISCOUNT');
    assert.equal(zone.oteDirection, 'BULL');
    assert.ok(Math.abs((zone.oteLow ?? 0) - 121) < 1e-6);
    assert.ok(Math.abs((zone.oteHigh ?? 0) - 138) < 1e-6);
    assert.ok(Math.abs((zone.oteSweetSpot ?? 0) - (200 - 0.705 * 100)) < 1e-6);
    assert.equal(zone.inOte, true);
    assert.deepEqual(zone.labels, ['IN_DISCOUNT', 'IN_OTE']);
  });

  it('mirrors a bearish retracement into premium OTE', () => {
    const candles = dealingRange();
    // Move the swing low to after the swing high so the later extreme is the low.
    const bearish = candles.map((bar, index) => ({ ...bar }));
    bearish[4] = candle(4, 170, 200, 165, 180);
    bearish[10] = candle(10, 130, 135, 100, 120);
    const price = 170;
    const zone = computePremiumDiscount({
      candles: bearish,
      price,
      swingConfirmationBars: 2,
      timeframe: '5m',
    });
    assert.equal(zone.rangeLow, 100);
    assert.equal(zone.rangeHigh, 200);
    assert.equal(zone.zone, 'PREMIUM');
    assert.equal(zone.oteDirection, 'BEAR');
    assert.equal(zone.pricePositionPct, 70);
    assert.ok(Math.abs((zone.oteLow ?? 0) - 162) < 1e-6);
    assert.ok(Math.abs((zone.oteHigh ?? 0) - 179) < 1e-6);
    assert.ok(Math.abs((zone.oteSweetSpot ?? 0) - 170.5) < 1e-6);
    assert.equal(zone.inOte, true);
    assert.ok(zone.labels.includes('IN_PREMIUM'));
    assert.ok(zone.labels.includes('IN_OTE'));
  });

  it('marks equilibrium at 50% and treats a breakout as a provisional range', () => {
    const candles = dealingRange();
    const mid = computePremiumDiscount({
      candles,
      price: 150,
      swingConfirmationBars: 2,
    });
    assert.equal(mid.zone, 'EQUILIBRIUM');
    assert.deepEqual(mid.labels, ['AT_EQUILIBRIUM']);
    assert.equal(mid.inOte, false);

    const outside = computePremiumDiscount({
      candles,
      price: 250,
      swingConfirmationBars: 2,
    });
    assert.equal(outside.provisional, true);
    assert.equal(outside.provisionalEdge, 'HIGH');
    assert.equal(outside.rangeLow, 100);
    assert.equal(outside.rangeHigh, 200);
    assert.equal(outside.zone, 'PREMIUM');
    assert.ok(outside.labels.includes('PROVISIONAL_EDGE'));
  });

  it('uses the dominant impulse instead of the last tiny 15m leg', () => {
    const bars: Kline[] = [];
    for (let i = 0; i < 28; i++) bars.push(candle(i, 1.05, 1.08, 1.02, 1.05));
    bars[6] = candle(6, 0.98, 1.01, 0.936, 0.99);
    bars[14] = candle(14, 1.12, 1.199, 1.1, 1.16);
    bars[22] = candle(22, 1.12, 1.14, 1.0667, 1.09);
    const zone = computePremiumDiscount({
      candles: bars,
      price: 1.0829,
      swingConfirmationBars: 2,
    });
    assert.equal(zone.zone, 'PREMIUM');
    assert.ok(Math.abs((zone.rangeLow ?? 0) - 0.936) < 1e-6);
    assert.ok((zone.rangeHigh ?? 0) >= 1.14);
    assert.ok((zone.rangeLow ?? 2) < 1.06);
    assert.ok((zone.pricePositionPct ?? 0) > 50);
  });

  it('keeps an older extreme that sits inside the most recent wide bracket', () => {
    const bars: Kline[] = [];
    for (let i = 0; i < 36; i++) bars.push(candle(i, 140, 142, 138, 140));
    bars[6] = candle(6, 120, 125, 100, 118);
    bars[12] = candle(12, 180, 200, 170, 175);
    bars[20] = candle(20, 130, 135, 110, 128);
    bars[28] = candle(28, 165, 180, 155, 170);
    const zone = computePremiumDiscount({
      candles: bars,
      price: 140,
      swingConfirmationBars: 2,
    });
    assert.equal(zone.rangeHigh, 200);
    assert.equal(zone.rangeLow, 100);
  });

  it('extends the chosen pivots to the extreme wick between them', () => {
    const bars: Kline[] = [];
    for (let i = 0; i < 36; i++) bars.push(candle(i, 140, 142, 138, 140));
    bars[6] = candle(6, 120, 125, 100, 118);
    bars[14] = candle(14, 190, 210, 175, 185);
    bars[24] = candle(24, 165, 180, 155, 170);
    const zone = computePremiumDiscount({
      candles: bars,
      price: 150,
      swingConfirmationBars: 2,
    });
    assert.equal(zone.rangeHigh, 210);
    assert.equal(zone.rangeLow, 100);
  });

  it('reads a short on the down-leg as discount, not a tiny bounce premium', () => {
    const bars: Kline[] = [];
    for (let i = 0; i < 28; i++) bars.push(candle(i, 3.02, 3.05, 2.99, 3.02));
    bars[8] = candle(8, 3.08, 3.132, 3.05, 3.09);
    bars[16] = candle(16, 3.0, 3.02, 2.947, 2.97);
    const zone = computePremiumDiscount({
      candles: bars,
      price: 2.985,
      swingConfirmationBars: 2,
    });
    assert.equal(zone.zone, 'DISCOUNT');
    assert.ok((zone.pricePositionPct ?? 100) < 50);
  });

  it('finds an older swing pair when the lookback is long enough', () => {
    const bars: Kline[] = [];
    for (let i = 0; i < 40; i++) bars.push(candle(i, 700, 710, 690, 700));
    bars[4] = candle(4, 690, 700, 676.64, 688);
    bars[12] = candle(12, 740, 761.49, 730, 750);
    const price = 676.64 + (761.49 - 676.64) * 0.69;
    const shortWindow = computePremiumDiscount({
      candles: bars,
      price,
      swingConfirmationBars: 2,
      lookbackBars: 12,
    });
    const longWindow = computePremiumDiscount({
      candles: bars,
      price,
      swingConfirmationBars: 2,
      lookbackBars: 40,
    });
    assert.equal(shortWindow.zone, 'UNAVAILABLE');
    assert.equal(longWindow.zone, 'PREMIUM');
    assert.ok(Math.abs((longWindow.rangeLow ?? 0) - 676.64) < 1e-6);
    assert.ok(Math.abs((longWindow.rangeHigh ?? 0) - 761.49) < 1e-6);
  });

  it('uses a complete sequence impulse and otherwise stays on the swing pivots', () => {
    const candles: Kline[] = [];
    for (let i = 0; i < 24; i++) candles.push(candle(i, 150, 152, 148, 150));
    candles[6] = candle(6, 140, 145, 100, 130);
    candles[14] = candle(14, 180, 200, 170, 190);
    const sequence = {
      direction: 'SHORT' as const,
      isComplete: false,
      windowBars: 12,
      completedStepCount: 1,
      informational: true as const,
      sweepLevel: 0.0318,
      invalidated: false,
      invalidationReasonZh: null,
      steps: [
        {
          key: 'LIQUIDITY_SWEEP' as const,
          complete: true,
          barIndex: 0,
          timestamp: candles[0].openTime,
          detail: 'sweep',
        },
        { key: 'MSS_CHOCH' as const, complete: false, barIndex: null, timestamp: null, detail: '' },
        { key: 'DISPLACEMENT' as const, complete: false, barIndex: null, timestamp: null, detail: '' },
        { key: 'FVG_OR_OB' as const, complete: false, barIndex: null, timestamp: null, detail: '' },
      ],
    };
    assert.equal(impulseFromSequence(sequence, candles), null);
    assert.equal(
      impulseFromSequence({ ...sequence, isComplete: true, invalidated: true }, candles),
      null
    );
    const swings = computePremiumDiscount({
      candles,
      price: 150,
      swingConfirmationBars: 2,
    });
    assert.equal(swings.rangeLow, 100);
    assert.equal(swings.rangeHigh, 200);

    const wickCandles = [
      candle(0, 0.0312, 0.03201, 0.0304, 0.0315),
      candle(1, 0.0314, 0.0316, 0.029946, 0.0306),
      candle(2, 0.0306, 0.031, 0.0302, 0.0307),
      candle(3, 0.0307, 0.0311, 0.0303, 0.0308),
      candle(4, 0.0308, 0.031, 0.0304, 0.0307),
      candle(5, 0.0307, 0.0309, 0.0305, 0.0308),
    ];
    const impulse = impulseFromSequence(
      {
        ...sequence,
        isComplete: true,
        invalidated: false,
        steps: sequence.steps.map((step) =>
          step.key === 'LIQUIDITY_SWEEP'
            ? { ...step, timestamp: wickCandles[0].openTime }
            : step
        ),
      },
      wickCandles
    );
    assert.equal(impulse?.high, 0.03201);
    assert.equal(impulse?.low, 0.029946);
    const priced = computePremiumDiscount({
      candles: wickCandles,
      price: 0.030893,
      impulse,
      swingConfirmationBars: 2,
    });
    assert.equal(priced.zone, 'DISCOUNT');
    assert.ok(Math.abs((priced.pricePositionPct ?? 0) - 45.9) < 0.2);
  });
});
