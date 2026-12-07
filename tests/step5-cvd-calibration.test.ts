import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  CvdDivergenceType,
  Kline,
  PremiumDiscountRange,
  SmcEventSequenceState,
  SmcMtfAlignment,
} from '../src/types/market.ts';
import { SIGNAL_GATING_PRESETS } from '../server/engine/SignalGatingConfig.ts';
import {
  CVD_IMBALANCE_MIN,
  CVD_MIN_VALID_BARS,
  CVD_PRICE_PCT_MIN,
  CVD_WINDOW_BARS,
  analyseCvdFromKlines,
  classifyCvdFromKlines,
  resolveSignalDecision,
  type ResolveSignalInput,
  type SideStructureFlags,
} from '../server/engine/SignalConfidence.ts';
import { SMC_RULE_VERSION } from '../server/engine/SmcRuleEngine.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function cvdBars(params: {
  count: number;
  firstClose: number;
  lastClose: number;
  imbalance: number;
  quote?: number;
  startOpenTime?: number;
  withTaker?: boolean;
}): Kline[] {
  const quote = params.quote ?? 100_000;
  const net = Math.round(params.imbalance * quote);
  const buy = (quote + net) / 2;
  const step = 15 * 60_000;
  const start = params.startOpenTime ?? 1_700_000_000_000;
  const withTaker = params.withTaker !== false;
  return Array.from({ length: params.count }, (_, i) => {
    const close =
      params.count === 1
        ? params.lastClose
        : params.firstClose + ((params.lastClose - params.firstClose) * i) / (params.count - 1);
    const openTime = start + i * step;
    return {
      openTime,
      open: close,
      high: close * 1.0005,
      low: close * 0.9995,
      close,
      volume: 100,
      closeTime: openTime + step - 1,
      quoteVolume: quote,
      takerBuyQuoteVolume: withTaker ? buy : undefined,
      isClosed: true,
    };
  });
}

const noneFlags: SideStructureFlags = {
  bosOrMss: false,
  sweep: false,
  displacement: false,
  fvgOrOb: false,
};
const fullFlags: SideStructureFlags = {
  bosOrMss: true,
  sweep: true,
  displacement: true,
  fvgOrOb: true,
};

function mtf(direction: 'BULL' | 'BEAR'): SmcMtfAlignment {
  return {
    aligned: true,
    dominantDirection: direction,
    byTimeframe: { '5m': direction, '15m': direction, '1h': direction, '4h': direction },
    description: direction,
  };
}

function sequence(direction: 'LONG' | 'SHORT'): SmcEventSequenceState {
  const step = (key: SmcEventSequenceState['steps'][number]['key']) => ({
    key,
    complete: true,
    barIndex: 1,
    timestamp: 1,
    detail: key,
  });
  return {
    direction,
    isComplete: true,
    windowBars: 24,
    completedStepCount: 4,
    informational: true,
    steps: [
      step('LIQUIDITY_SWEEP'),
      step('MSS_CHOCH'),
      step('DISPLACEMENT'),
      step('FVG_OR_OB'),
    ],
  };
}

function range(zone: 'DISCOUNT' | 'PREMIUM'): PremiumDiscountRange {
  return {
    zone,
    labels: zone === 'DISCOUNT' ? ['IN_DISCOUNT', 'IN_OTE'] : ['IN_PREMIUM', 'IN_OTE'],
    inOte: true,
    pricePositionPct: zone === 'DISCOUNT' ? 30 : 72,
    oteDirection: zone === 'PREMIUM' ? 'BEAR' : 'BULL',
    rangeHigh: 120,
    rangeLow: 80,
    equilibrium: 100,
    oteLow: 90,
    oteHigh: 100,
    oteSweetSpot: 95,
  };
}

function decisionInput(overrides: Partial<ResolveSignalInput>): ResolveSignalInput {
  return {
    preset: 'standard',
    primaryTimeframe: '15m',
    mtfAlignment: mtf('BULL'),
    eventSequence: sequence('LONG'),
    premiumDiscount: range('DISCOUNT'),
    longFlags: fullFlags,
    shortFlags: noneFlags,
    quoteVolume24h: 20_000_000,
    spreadPercent: 0.02,
    fundingRate: 0.0001,
    priceChangePercent24h: 1,
    openInterestPresent: true,
    ...overrides,
  };
}

describe('step 5 CVD calibration', () => {
  it('flags absorption, exhaustion, and confirmed trend on one 32-bar window', () => {
    const absorption = analyseCvdFromKlines(
      cvdBars({ count: 32, firstClose: 100, lastClose: 98.8, imbalance: 0.1 })
    );
    assert.equal(absorption.divergence, 'BULLISH_ABSORPTION');
    assert.equal(absorption.windowBars, CVD_WINDOW_BARS);
    assert.equal(absorption.validBars, 32);
    assert.ok(absorption.periodPricePct != null && absorption.periodPricePct <= -1.2 + 0.05);
    assert.ok(absorption.imbalance != null && absorption.imbalance >= 0.1 - 1e-9);

    const exhaustion = classifyCvdFromKlines(
      cvdBars({ count: 32, firstClose: 100, lastClose: 101.2, imbalance: -0.1 })
    );
    assert.equal(exhaustion, 'BEARISH_EXHAUSTION');

    const confirmedUp = classifyCvdFromKlines(
      cvdBars({ count: 32, firstClose: 100, lastClose: 101.2, imbalance: 0.1 })
    );
    const confirmedDown = classifyCvdFromKlines(
      cvdBars({ count: 32, firstClose: 100, lastClose: 98.8, imbalance: -0.1 })
    );
    assert.equal(confirmedUp, 'CONFIRMED_TREND');
    assert.equal(confirmedDown, 'CONFIRMED_TREND');
  });

  it('treats a 2% move with a weak imbalance as NONE, and 8% as the imbalance edge', () => {
    assert.equal(
      classifyCvdFromKlines(cvdBars({ count: 32, firstClose: 100, lastClose: 102, imbalance: -0.02 })),
      'NONE'
    );
    assert.equal(
      classifyCvdFromKlines(cvdBars({ count: 32, firstClose: 100, lastClose: 102, imbalance: -0.079 })),
      'NONE'
    );
    assert.equal(
      classifyCvdFromKlines(cvdBars({ count: 32, firstClose: 100, lastClose: 102, imbalance: -0.08 })),
      'BEARISH_EXHAUSTION'
    );
    assert.equal(CVD_IMBALANCE_MIN, 0.08);
    assert.equal(CVD_PRICE_PCT_MIN, 1);
  });

  it('ignores bars before the last 32 even when the caller passes 122', () => {
    const head = cvdBars({
      count: 90,
      firstClose: 100,
      lastClose: 80,
      imbalance: 0.4,
    });
    const tailStart = head[head.length - 1].openTime + 15 * 60_000;
    const tail = cvdBars({
      count: 32,
      firstClose: 80,
      lastClose: 80.32,
      imbalance: -0.01,
      startOpenTime: tailStart,
    });
    assert.equal(classifyCvdFromKlines(head), 'BULLISH_ABSORPTION');
    const full = analyseCvdFromKlines([...head, ...tail]);
    assert.equal(full.divergence, 'NONE');
    assert.equal(full.windowBars, 32);
    assert.equal(full.validBars, 32);
    assert.ok(full.periodPricePct != null && full.periodPricePct > 0 && full.periodPricePct < 1);
    assert.ok(full.imbalance != null && full.imbalance > -0.02 && full.imbalance < 0);
  });

  it('is UNAVAILABLE below 16 valid bars or without taker buy, and uses a shorter window as-is', () => {
    const thin = cvdBars({ count: 15, firstClose: 100, lastClose: 97, imbalance: 0.2 });
    const missing = analyseCvdFromKlines(thin);
    assert.equal(missing.divergence, 'UNAVAILABLE');
    assert.equal(missing.validBars, 15);
    assert.ok(missing.validBars < CVD_MIN_VALID_BARS);

    const noTaker = analyseCvdFromKlines(
      cvdBars({ count: 32, firstClose: 100, lastClose: 98, imbalance: 0.2, withTaker: false })
    );
    assert.equal(noTaker.divergence, 'UNAVAILABLE');
    assert.equal(noTaker.validBars, 0);

    const sixteen = analyseCvdFromKlines(
      cvdBars({ count: 16, firstClose: 100, lastClose: 98, imbalance: 0.12 })
    );
    assert.equal(sixteen.divergence, 'BULLISH_ABSORPTION');
    assert.equal(sixteen.windowBars, 16);
    assert.equal(sixteen.validBars, 16);

    const twenty = analyseCvdFromKlines(
      cvdBars({ count: 20, firstClose: 100, lastClose: 98, imbalance: 0.12 })
    );
    assert.equal(twenty.windowBars, 20);
    assert.equal(twenty.divergence, 'BULLISH_ABSORPTION');
  });

  it('raises the price floor with ATR so a 1.2% move is NONE at atrPercent 3', () => {
    const quiet = cvdBars({ count: 32, firstClose: 100, lastClose: 101.2, imbalance: -0.1 });
    const lastQuiet = quiet[quiet.length - 1].close;
    const blocked = analyseCvdFromKlines(quiet, { atr14: lastQuiet * 0.03 });
    assert.equal(blocked.divergence, 'NONE');
    assert.ok(blocked.atrPercent != null && Math.abs(blocked.atrPercent - 3) < 1e-9);
    assert.ok(blocked.priceThresholdPct != null && Math.abs(blocked.priceThresholdPct - 1.5) < 1e-9);
    assert.match(blocked.priceThresholdPct?.toFixed(2) ?? '', /1\.50/);

    const cleared = cvdBars({ count: 32, firstClose: 100, lastClose: 101.6, imbalance: -0.1 });
    const lastCleared = cleared[cleared.length - 1].close;
    const hit = analyseCvdFromKlines(cleared, { atr14: lastCleared * 0.03 });
    assert.equal(hit.divergence, 'BEARISH_EXHAUSTION');
    assert.equal(classifyCvdFromKlines(quiet), 'BEARISH_EXHAUSTION');
  });

  it('matches the published 11-30 window stats for BTC, BAN, and GOAT', () => {
    const expected: Record<string, CvdDivergenceType> = {
      BTCUSDT: 'NONE',
      BANUSDT: 'BEARISH_EXHAUSTION',
      GOATUSDT: 'CONFIRMED_TREND',
    };
    for (const symbol of Object.keys(expected)) {
      const fixture = JSON.parse(
        fs.readFileSync(path.join(HERE, 'fixtures/step5-cvd-1130', `${symbol}.json`), 'utf8')
      ) as {
        expectedDivergence: CvdDivergenceType;
        publishedPeriodPricePct: number;
        publishedImbalance: number;
        klines: Kline[];
      };
      const analysis = analyseCvdFromKlines(fixture.klines);
      assert.equal(analysis.divergence, expected[symbol], symbol);
      assert.equal(analysis.divergence, fixture.expectedDivergence, symbol);
      assert.equal(classifyCvdFromKlines(fixture.klines), analysis.divergence);
      assert.ok(
        analysis.periodPricePct != null &&
          Math.abs(analysis.periodPricePct - fixture.publishedPeriodPricePct) < 0.02,
        `${symbol} price ${analysis.periodPricePct}`
      );
      assert.ok(
        analysis.imbalance != null &&
          Math.abs(analysis.imbalance - fixture.publishedImbalance) < 1e-9,
        `${symbol} imbalance ${analysis.imbalance}`
      );
      assert.equal(analysis.priceThresholdPct, 1);
    }
  });

  it('aligns CONFIRMED_TREND to the window price, not the 24h change', () => {
    const klines = cvdBars({ count: 32, firstClose: 100, lastClose: 102, imbalance: 0.1 });
    const longDecision = resolveSignalDecision(
      decisionInput({
        klinesForCvd: klines,
        priceChangePercent24h: -4,
      })
    );
    const longCvd = longDecision.components.find((row) => row.key === 'cvd');
    assert.equal(longDecision.side, 'LONG');
    assert.equal(longCvd?.points, 4);
    assert.match(longCvd?.reasonZh ?? '', /近 32 根窗口價格 \+2\.00%/);
    assert.match(longCvd?.reasonZh ?? '', /失衡 \+10\.00%/);
    assert.match(longCvd?.reasonZh ?? '', /門檻 1\.00%/);
    assert.match(longCvd?.reasonZh ?? '', /門檻 8\.00%/);
    assert.equal((longCvd?.reasonZh ?? '').includes('-4'), false);

    const shortDecision = resolveSignalDecision(
      decisionInput({
        klinesForCvd: klines,
        priceChangePercent24h: -4,
        mtfAlignment: mtf('BEAR'),
        eventSequence: sequence('SHORT'),
        premiumDiscount: range('PREMIUM'),
        longFlags: noneFlags,
        shortFlags: fullFlags,
      })
    );
    const shortCvd = shortDecision.components.find((row) => row.key === 'cvd');
    assert.equal(shortDecision.side, 'SHORT');
    assert.equal(shortCvd?.points, -3);
    assert.match(shortCvd?.reasonZh ?? '', /窗口價格 \+2\.00%/);
  });

  it('keeps CVD confidence-only at the same weights and bumps the rule version', () => {
    assert.equal(SIGNAL_GATING_PRESETS.standard.weights.cvdSupport, 6);
    assert.equal(SIGNAL_GATING_PRESETS.standard.weights.cvdOppose, -4);
    assert.equal(SIGNAL_GATING_PRESETS.standard.formalMinConfidence, 60);
    assert.equal(SIGNAL_GATING_PRESETS.standard.watchMinConfidence, 40);
    assert.equal(SMC_RULE_VERSION, 'v1.3.0-smc-trade-plan-step5');

    const supported = resolveSignalDecision(
      decisionInput({ cvdDivergence: 'BULLISH_ABSORPTION' })
    );
    const opposed = resolveSignalDecision(
      decisionInput({ cvdDivergence: 'BEARISH_EXHAUSTION' })
    );
    assert.equal(supported.components.find((row) => row.key === 'cvd')?.points, 6);
    assert.equal(opposed.side, 'LONG');
    assert.equal(opposed.components.find((row) => row.key === 'cvd')?.points, -4);
    assert.equal(
      supported.requiredGates.some((gate) => gate.key.toUpperCase().includes('CVD')),
      false
    );

    const engine = fs.readFileSync(
      path.join(HERE, '../server/engine/DerivativesStructureEngine.ts'),
      'utf8'
    );
    assert.match(engine, /analyseCvdFromKlines/);
    assert.equal(/secondHalf/.test(engine), false);
    assert.equal(/[=<>]\s*-?0\.35\b/.test(engine), false);
  });
});
