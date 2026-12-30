import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  DemoExchangeAdapter,
  ExchangeAdapter,
} from '../server/adapters/ExchangeAdapter.ts';
import { PaperMonitorDatabase } from '../server/db/PaperMonitorDatabase.ts';
import { RadarDatabase } from '../server/db/RadarDatabase.ts';
import { runMarketScan } from '../server/engine/MarketScanner.ts';
import { SMC_RULE_VERSION } from '../server/engine/SmcRuleEngine.ts';
import { SmcBatchScanService } from '../server/services/SmcBatchScanService.ts';
import { ExchangeId, MarketTicker, Timeframe } from '../src/types/market.ts';

function createNullOiUniverseAdapter(
  nullOiSymbols: Set<string>,
  symbolCount = 25,
  onFetchOi?: (symbol: string) => void
): ExchangeAdapter {
  const demo = new DemoExchangeAdapter();
  const exchange: ExchangeId = 'binance_usdm';
  const sourceLabel = 'Binance USDⓈ-M Futures REST (https://fapi.binance.com)';
  let klineDelayMs = 0;

  return {
    id: exchange,
    displayName: sourceLabel,
    enabled: true,
    isDemo: false,
    status: 'LIVE',
    async fetchMarketSnapshot() {
      const snap = await demo.fetchMarketSnapshot();
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const template = snap.tickers[0]!;
      const tickers: MarketTicker[] = [];
      for (let i = 0; i < symbolCount; i++) {
        const sym = i === 0 ? 'BTCUSDT' : `P26X${String(i).padStart(3, '0')}USDT`;
        tickers.push({
          ...template,
          symbol: sym,
          openInterest: null,
          openInterestValue: null,
          fundingRate: 0.00012,
          nextFundingTime: nowMs + 4 * 3600_000,
          quoteVolume24h: 50_000_000 - i * 1000,
          provenance: {
            source: sourceLabel,
            fetchedAt: nowIso,
            stale: false,
            fallback: false,
            missingData: [],
            isDemo: false,
          },
        });
      }
      return {
        tickers,
        provenance: {
          source: sourceLabel,
          fetchedAt: nowIso,
          stale: false,
          fallback: false,
          missingData: [],
          isDemo: false,
        },
      };
    },
    async fetchKlines(symbol: string, timeframe: Timeframe, limit = 60) {
      if (klineDelayMs > 0) {
        await new Promise((r) => setTimeout(r, klineDelayMs));
      }
      const proxySymbol = symbol === 'BTCUSDT' ? 'BTCUSDT' : 'ETHUSDT';
      const res = await demo.fetchKlines(proxySymbol, timeframe, limit);
      const nowMs = Date.now();
      const barMs =
        timeframe === '5m'
          ? 300_000
          : timeframe === '15m'
            ? 900_000
            : timeframe === '1h'
              ? 3_600_000
              : 14_400_000;
      const latestClosedEnd = Math.floor(nowMs / barMs) * barMs - 1;
      const closedBars = res.klines.filter((k) => k.isClosed);
      const aligned = closedBars.map((k, idx) => {
        const offsetFromEnd = closedBars.length - 1 - idx;
        const closeTime = latestClosedEnd - offsetFromEnd * barMs;
        return {
          ...k,
          openTime: closeTime - barMs + 1,
          closeTime,
          isClosed: true,
        };
      });
      return {
        klines: aligned,
        provenance: {
          source: sourceLabel,
          fetchedAt: new Date(nowMs).toISOString(),
          stale: false,
          fallback: false,
          missingData: [],
          isDemo: false,
        },
      };
    },
    async fetchOpenInterest(symbol: string, referencePrice?: number) {
      onFetchOi?.(symbol);
      if (nullOiSymbols.has(symbol)) {
        return {
          openInterest: null,
          openInterestValue: null,
          provenance: {
            source: sourceLabel,
            fetchedAt: new Date().toISOString(),
            stale: false,
            fallback: false,
            missingData: ['openInterest'],
            isDemo: false,
          },
        };
      }
      const res = await demo.fetchOpenInterest('BTCUSDT', referencePrice);
      return {
        openInterest: res.openInterest ?? 500_000,
        openInterestValue: res.openInterestValue ?? 50_000_000,
        provenance: {
          source: sourceLabel,
          fetchedAt: new Date().toISOString(),
          stale: false,
          fallback: false,
          missingData: [],
          isDemo: false,
        },
      };
    },
  };
}

describe('Phase 26: SQLite 歷史膨脹裁剪、指紋隔離、Null OI 冷卻與快取收斂', () => {
  let tmpDir = '';

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmr-p26-'));
  });

  after(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('1. pruneRuntimeHistoryAndBloat 裁剪大量歷史 jobs/volume/telemetry 並保留紙上交易紀錄，且 non-SMC 寫入不使指紋失效', () => {
    const db = new RadarDatabase(path.join(tmpDir, 'p26-bloat-prune.sqlite'));
    const raw = db.getRawDb();
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    // Seed paper ledger + tracked signals that MUST survive pruning
    raw
      .prepare(
        `INSERT INTO paper_trading_ledger (
          symbol, exchange, timeframe, side, category, action_state,
          entry_price, invalidation_price, target_price, current_price,
          status, pnl_r, pnl_percent, rule_version, evidences_json, notes,
          opened_at, provenance_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        'BTCUSDT',
        'binance_usdm',
        '15m',
        'LONG',
        '準備動作',
        'LONG',
        100000,
        99000,
        103000,
        100500,
        'OPEN',
        0.5,
        0.5,
        SMC_RULE_VERSION,
        '[]',
        'preserve me',
        nowIso,
        '{"source":"test","fetchedAt":"' + nowIso + '","stale":false,"fallback":false,"missingData":[],"isDemo":false}'
      );
    new PaperMonitorDatabase(db);
    raw
      .prepare(
        `INSERT INTO paper_tracked_signals (
          signal_id, monitor_run_id, scan_run_id, database_instance_id,
          symbol, exchange, timeframe, direction, market_radar_category,
          smc_evaluation_status, smc_action_state, final_trade_signal,
          rule_version, snapshot_at, evaluated_at, status,
          source, missing_data_json, wait_reasons_json, evidences_json,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        'sig_p26_preserve',
        'mon_p26',
        'scan_p26',
        db.databaseInstanceId,
        'BTCUSDT',
        'binance_usdm',
        '15m',
        'LONG',
        '準備動作',
        'EVALUATED',
        'LONG',
        'LONG',
        SMC_RULE_VERSION,
        nowIso,
        nowIso,
        'OPEN',
        'test',
        '[]',
        '[]',
        '[]',
        nowIso,
        nowIso
      );

    // Seed > 10,000 old SUCCEEDED jobs across 20 symbols (>500 per symbol)
    raw.exec('BEGIN');
    const insertJob = raw.prepare(`
      INSERT INTO smc_scan_jobs (
        exchange, symbol, status, priority, requested_at, completed_at,
        rule_version, window_key, retry_count
      ) VALUES (?, ?, 'SUCCEEDED', 10, ?, ?, ?, ?, 0)
    `);
    for (let s = 0; s < 20; s++) {
      const sym = `SYM${s}USDT`;
      for (let j = 0; j < 520; j++) {
        const ts = new Date(nowMs - (520 - j) * 60_000).toISOString();
        insertJob.run(
          'binance_usdm',
          sym,
          ts,
          ts,
          SMC_RULE_VERSION,
          `win_${s}_${j}`
        );
      }
    }

    // Seed > 10,000 historical_volume_samples (both >14d old and >90 per symbol)
    const insertVol = raw.prepare(`
      INSERT OR IGNORE INTO historical_volume_samples (
        symbol, exchange, volume_timeframe, bucket_time, quote_volume, source, fetched_at
      ) VALUES (?, 'binance_usdm', '15m', ?, ?, 'Binance USDⓈ-M Futures REST (https://fapi.binance.com)', ?)
    `);
    for (let s = 0; s < 20; s++) {
      const sym = `SYM${s}USDT`;
      for (let k = 0; k < 520; k++) {
        const bucketMs = nowMs - (k < 200 ? 20 * 24 * 3600_000 + k * 900_000 : k * 900_000);
        insertVol.run(sym, bucketMs, 1_000_000 + k, nowIso);
      }
    }

    // Seed excess smc_scan_cycles (90 rows)
    const insertCycle = raw.prepare(`
      INSERT INTO smc_scan_cycles (
        scan_cycle_id, exchange, window_key, rule_version, cycle_started_at, cycle_completed_at,
        cycle_status, total_contracts, evaluated_count, pending_count,
        failed_count, rate_limited_count, wait_count, watch_count, high_risk_count,
        long_candidate_count, short_candidate_count, candidate_status, stats_version,
        database_instance_id, wait_reason_counts_json, gate_stats_json, reason_category_counts_json
      ) VALUES (?, 'binance_usdm', ?, ?, ?, ?, 'COMPLETED', 20, 20, 0, 0, 0, 10, 5, 4, 1, 0, 'HAS_CANDIDATES', 1, ?, '{"BIG":"1"}', '{"BIG":"1"}', '{"BIG":"1"}')
    `);
    for (let c = 0; c < 90; c++) {
      const ts = new Date(nowMs - (90 - c) * 60_000).toISOString();
      insertCycle.run(`cyc_${c}`, `win_${c}`, SMC_RULE_VERSION, ts, ts, db.databaseInstanceId);
    }
    raw.exec('COMMIT');

    const pruneRes = db.pruneRuntimeHistoryAndBloat();
    assert.ok(pruneRes.deletedJobs >= 10_000, `Expected >=10000 deleted jobs, got ${pruneRes.deletedJobs}`);
    assert.ok(pruneRes.deletedVolSamples >= 8_000, `Expected >=8000 deleted vol samples, got ${pruneRes.deletedVolSamples}`);

    const remainingJobs = Number(
      (raw.prepare('SELECT COUNT(*) AS cnt FROM smc_scan_jobs').get() as { cnt: number }).cnt
    );
    assert.equal(remainingJobs, 40, 'Should keep newest 2 jobs per symbol (20 * 2 = 40)');

    const remainingCycles = Number(
      (raw.prepare('SELECT COUNT(*) AS cnt FROM smc_scan_cycles').get() as { cnt: number }).cnt
    );
    assert.equal(remainingCycles, 60, 'Should keep newest 60 scan cycles');

    const clearedOldCycles = Number(
      (
        raw
          .prepare(`SELECT COUNT(*) AS cnt FROM smc_scan_cycles WHERE gate_stats_json = '{}'`)
          .get() as { cnt: number }
      ).cnt
    );
    assert.equal(clearedOldCycles, 40, 'Should blank heavy JSON on cycles older than newest 20');

    // Paper records untouched
    const paperRows = Number(
      (raw.prepare('SELECT COUNT(*) AS cnt FROM paper_trading_ledger').get() as { cnt: number }).cnt
    );
    const signalRows = Number(
      (raw.prepare('SELECT COUNT(*) AS cnt FROM paper_tracked_signals').get() as { cnt: number }).cnt
    );
    assert.equal(paperRows, 1);
    assert.equal(signalRows, 1);

    // Fingerprint isolation check across non-SMC writes
    const snap1 = db.getAtomicSmcSnapshot('binance_usdm');
    const fp1 = db.getDbStructuralFingerprint('binance_usdm');

    db.updateRuntimeHttpMetrics('binance_usdm', {
      incrementCompletedHttpRequests: 5,
    });
    db.recordProgressEvidenceSample({
      sampleId: `smp_p26_${nowMs}`,
      sampledAt: nowIso,
      monitoringWindowId: 'win_test',
      exchange: 'binance_usdm',
      cycleId: 'cyc_test',
      snapshotAt: nowIso,
      statsVersion: snap1.statsVersion,
      workerState: 'IDLE',
      monitorWorkerState: 'RUNNING',
      scanWorkerState: 'IDLE',
      queueWorkerState: 'HEALTHY',
      maxConcurrency: 4,
      runningJobCount: 0,
      concurrencyValid: true,
      scannerHealth: 'HEALTHY',
      queueHealth: 'HEALTHY',
      exchangeApiHealth: 'HEALTHY',
      evaluatedCount: 0,
      pendingCount: 0,
      queuedCount: 0,
      failedCount: 0,
      rateLimitedCount: 0,
      lastProgressAt: nowIso,
      progressRatePerMinute: 0,
      progressRateStatus: 'NO_ACTIVE_PROGRESS',
      oldestPendingAgeMs: 0,
      stalledSuspected: false,
      stalledReasons: [],
      integrityCheck: 'ok',
      externalNotificationCount: 0,
      cacheHealth: 'HEALTHY',
      pendingReasonCounts: {
        QUEUED: 0,
        RUNNING: 0,
        WAITING_FOR_CACHE: 0,
        WAITING_FOR_RATE_LIMIT: 0,
        WAITING_FOR_NEXT_BATCH: 0,
        RETRY_SCHEDULED: 0,
        FAILED_RETRYABLE: 0,
      },
      lastJobCompletedAt: null,
      estimatedRemainingDuration: 0,
    });
    db.performDatabaseHealthCheck('binance_usdm', {
      runBackup: false,
      workerState: 'IDLE',
      maxConcurrency: 4,
      progressRatePerMinute: 0,
    });

    const fp2 = db.getDbStructuralFingerprint('binance_usdm');
    assert.equal(fp2, fp1, 'Non-SMC telemetry writes must not invalidate structural fingerprint');

    const fastCounts = db.getFastSmcQueueCounts('binance_usdm');
    assert.equal(fastCounts.queuedCount, 20);
    assert.equal(fastCounts.runningJobCount, 0);

    const t0 = performance.now();
    const volMap = db.getBulkHistoricalVolumeMap('binance_usdm', 60, '15m');
    const snap2 = db.getAtomicSmcSnapshot('binance_usdm');
    const claimed = db.claimNextSmcScanJobs('binance_usdm', 3, nowIso, {
      maxConcurrency: 4,
      workerId: 'slot-1',
    });
    const elapsedMs = performance.now() - t0;
    assert.equal(volMap.size, 20);
    assert.equal(snap2.statsVersion, snap1.statsVersion);
    assert.equal(claimed.length, 3);
    assert.ok(elapsedMs < 250, `Expected fast read & claim under 250ms, took ${elapsedMs.toFixed(1)}ms`);

    const fpAfterClaim = db.getDbStructuralFingerprint('binance_usdm');
    assert.ok(db.heartbeatSmcJob(Number(claimed[0]!.id), 'slot-1', 60_000, nowIso));
    const fpAfterHb = db.getDbStructuralFingerprint('binance_usdm');
    assert.equal(fpAfterHb, fpAfterClaim, 'heartbeatSmcJob must not invalidate structural fingerprint');

    db.close();
  });

  it('2. Null OI 標的進入 30 分鐘冷卻避免重複刷新，且僅 1/25 無 OI 時仍可收斂為快取可用並保留精確 oiCacheCoverage', async () => {
    const db = new RadarDatabase(path.join(tmpDir, 'p26-null-oi-converge.sqlite'));
    let oiCallsForNullSymbol = 0;
    const nullOiSet = new Set(['P26X001USDT']);
    const adapter = createNullOiUniverseAdapter(nullOiSet, 25, (sym) => {
      if (sym === 'P26X001USDT') {
        oiCallsForNullSymbol += 1;
      }
    });

    const scanner = new SmcBatchScanService({
      adapters: {
        binance_usdm: adapter,
        bybit_linear: adapter,
        bingx_swap: adapter,
        demo_synthetic: adapter,
      },
      db,
      config: {
        maxHttpConcurrency: 4,
        maxRequestsPerMinute: 300,
      },
    });

    const snap = await adapter.fetchMarketSnapshot();
    const preScan = runMarketScan(snap.tickers, snap.provenance, {
      mode: 'live',
      exchange: 'binance_usdm',
      volumeTimeframe: '15m',
    });

    // Seed all 25 symbols with fresh 5m/15m/1h/4h + funding, and valid OI on 24/25 symbols
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresLong = new Date(nowMs + 300_000).toISOString();
    const oiExpiresLong = new Date(nowMs + 900_000).toISOString();
    for (const ticker of snap.tickers) {
      for (const tf of ['5m', '15m', '1h', '4h'] as Timeframe[]) {
        const k = await adapter.fetchKlines(ticker.symbol, tf, 60);
        const hasOi = !nullOiSet.has(ticker.symbol);
        db.saveSmcCandlesCache({
          symbol: ticker.symbol,
          exchange: 'binance_usdm',
          timeframe: tf,
          klines: k.klines,
          openInterest: tf === '15m' && hasOi ? 500_000 : null,
          openInterestValue: tf === '15m' && hasOi ? 50_000_000 : null,
          fundingRate: tf === '15m' ? 0.00012 : null,
          nextFundingTime: tf === '15m' ? nowMs + 4 * 3600_000 : null,
          oiFetchedAt: tf === '15m' && hasOi ? nowIso : null,
          oiExpiresAt: tf === '15m' && hasOi ? oiExpiresLong : null,
          dataTimestamp: k.klines[k.klines.length - 1]!.closeTime,
          ruleVersion: SMC_RULE_VERSION,
          windowKey: 'win_test_p26',
          expiresAt: expiresLong,
          provenance: k.provenance,
        });
      }
    }

    scanner.enqueueMarketUniverse({
      exchange: 'binance_usdm',
      tickers: snap.tickers,
      candidates: preScan.candidates,
    });
    // Mark all jobs succeeded so pendingCount = 0
    const raw = db.getRawDb();
    raw
      .prepare(
        `UPDATE smc_scan_jobs SET status = 'SUCCEEDED', pending_reason = NULL, completed_at = ? WHERE exchange = 'binance_usdm'`
      )
      .run(nowIso);

    // 1st refresh: hits P26X001USDT OI once, gets null, sets 30m cooldown
    const res1 = await scanner.refreshExpiredCachesIfNeeded('binance_usdm', {
      force: true,
      maxSymbolsPerRun: 40,
    });
    assert.equal(res1.skipped, false);
    assert.equal(oiCallsForNullSymbol, 1);

    // Simulate next periodic non-forced tick immediately after 10s
    const res2 = await scanner.refreshExpiredCachesIfNeeded('binance_usdm', {
      nowMs: Date.now() + 15_000,
      maxSymbolsPerRun: 40,
    });
    assert.equal(
      oiCallsForNullSymbol,
      1,
      'Non-forced refresh should skip null-OI-only symbol during 30m cooldown'
    );
    assert.equal(res2.remainingExpiredCount, 0);

    const atomic = db.getAtomicSmcSnapshot('binance_usdm');
    assert.equal(atomic.oiCacheCoverage, 96, 'Exact OI coverage 24/25 = 96% must be preserved');
    assert.equal(atomic.cacheStatus, '快取可用');
    assert.equal(atomic.cacheStatusLabel, '快取可用');
    assert.equal(atomic.prewarmRequiredCount, 0);
    assert.equal(atomic.expiredCacheCount, 0);

    scanner.stop();
    db.close();
  });

  it('3. recoverInterruptedSmcJobs 會恢復 aborted / timeout / ETIMEDOUT / ECONNRESET / fetch failed 的 FAILED 任務回 QUEUED', () => {
    const db = new RadarDatabase(path.join(tmpDir, 'p26-recover-failed.sqlite'));
    const raw = db.getRawDb();
    const nowIso = new Date().toISOString();
    const errors = [
      'Error: The operation was aborted due to timeout',
      'Fetch timeout after 8000ms',
      'connect ETIMEDOUT 1.2.3.4:443',
      'read ECONNRESET',
      'TypeError: fetch failed',
      'Invalid symbol on exchange (delisted)', // permanent error should stay FAILED
    ];

    errors.forEach((errMsg, idx) => {
      raw
        .prepare(
          `INSERT INTO smc_scan_jobs (
            exchange, symbol, status, priority, requested_at, last_error,
            retry_count, rule_version, window_key
          ) VALUES ('binance_usdm', ?, 'FAILED', 10, ?, ?, 3, ?, ?)`
        )
        .run(`REC${idx}USDT`, nowIso, errMsg, SMC_RULE_VERSION, `win_rec_${idx}`);
    });

    const recovered = db.recoverInterruptedSmcJobs('binance_usdm', 'STARTUP_RECOVERY');
    assert.equal(recovered, 5, 'Should recover the 5 transient network/timeout FAILED jobs');

    const queuedRows = raw
      .prepare(
        `SELECT symbol, retry_count, last_error FROM smc_scan_jobs WHERE exchange = 'binance_usdm' AND status = 'QUEUED' ORDER BY symbol`
      )
      .all() as Array<{ symbol: string; retry_count: number; last_error: string | null }>;
    assert.equal(queuedRows.length, 5);
    for (const r of queuedRows) {
      assert.equal(r.retry_count, 0);
      assert.equal(r.last_error, null);
    }

    const failedRows = raw
      .prepare(
        `SELECT symbol FROM smc_scan_jobs WHERE exchange = 'binance_usdm' AND status = 'FAILED'`
      )
      .all() as Array<{ symbol: string }>;
    assert.equal(failedRows.length, 1);
    assert.equal(failedRows[0]!.symbol, 'REC5USDT');

    db.close();
  });

  it('4. 背景 refreshExpiredCachesIfNeeded 執行期間，既有熱快取狀態不會被 getStatus 強制覆寫為「正在預熱」', async () => {
    const db = new RadarDatabase(path.join(tmpDir, 'p26-status-no-override.sqlite'));
    const baseAdapter = createNullOiUniverseAdapter(new Set(), 22);
    // Delay kline fetch slightly during refresh so getStatus() runs mid-flight
    let slowRefresh = false;
    const adapter: ExchangeAdapter = {
      ...baseAdapter,
      async fetchKlines(symbol, timeframe, limit) {
        if (slowRefresh) {
          await new Promise((r) => setTimeout(r, 80));
        }
        return baseAdapter.fetchKlines(symbol, timeframe, limit);
      },
    };

    const scanner = new SmcBatchScanService({
      adapters: {
        binance_usdm: adapter,
        bybit_linear: adapter,
        bingx_swap: adapter,
        demo_synthetic: adapter,
      },
      db,
      config: {
        maxHttpConcurrency: 2,
        maxRequestsPerMinute: 300,
      },
    });

    const snap = await adapter.fetchMarketSnapshot();
    const preScan = runMarketScan(snap.tickers, snap.provenance, {
      mode: 'live',
      exchange: 'binance_usdm',
      volumeTimeframe: '15m',
    });

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const freshExpiry = new Date(nowMs + 300_000).toISOString();
    const expired5m = new Date(nowMs - 60_000).toISOString();
    const oiExpiry = new Date(nowMs + 900_000).toISOString();

    for (const ticker of snap.tickers) {
      for (const tf of ['5m', '15m', '1h', '4h'] as Timeframe[]) {
        const k = await adapter.fetchKlines(ticker.symbol, tf, 60);
        db.saveSmcCandlesCache({
          symbol: ticker.symbol,
          exchange: 'binance_usdm',
          timeframe: tf,
          klines: k.klines,
          openInterest: tf === '15m' ? 500_000 : null,
          openInterestValue: tf === '15m' ? 50_000_000 : null,
          fundingRate: tf === '15m' ? 0.00012 : null,
          nextFundingTime: tf === '15m' ? nowMs + 4 * 3600_000 : null,
          oiFetchedAt: tf === '15m' ? nowIso : null,
          oiExpiresAt: tf === '15m' ? oiExpiry : null,
          dataTimestamp: k.klines[k.klines.length - 1]!.closeTime,
          ruleVersion: SMC_RULE_VERSION,
          windowKey: 'win_test_p26_4',
          expiresAt: freshExpiry,
          provenance: k.provenance,
        });
      }
    }

    scanner.enqueueMarketUniverse({
      exchange: 'binance_usdm',
      tickers: snap.tickers,
      candidates: preScan.candidates,
    });
    await scanner.processNextBatch('binance_usdm', 'live', 30);

    // Now expire ONLY the last symbol's 5m cache while warm results exist
    const lastSym = snap.tickers[snap.tickers.length - 1]!.symbol;
    const c5 = db.getSmcCandlesCache('binance_usdm', lastSym, '5m')!;
    db.saveSmcCandlesCache({
      ...c5,
      expiresAt: expired5m,
    });

    slowRefresh = true;
    const refreshPromise = scanner.refreshExpiredCachesIfNeeded('binance_usdm', {
      force: true,
      maxSymbolsPerRun: 5,
    });
    await new Promise((r) => setTimeout(r, 25));

    const midFlightStatus = scanner.getStatus('binance_usdm', 'live');
    assert.notEqual(
      midFlightStatus.cacheStatus,
      '正在預熱',
      'Background expired-cache refresh must not override cacheStatus to 正在預熱'
    );

    await refreshPromise;
    scanner.stop();
    db.close();
  });
});
