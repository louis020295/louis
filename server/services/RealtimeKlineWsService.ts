export interface BarCloseEvent {
  timeframe: '15m' | '1h';
  symbols: string[];
  closedAtIso: string;
}

export interface RealtimeKlineWsStatus {
  enabled: boolean;
  connected: boolean;
  watchedSymbols: string[];
  timeframes: Array<'15m' | '1h'>;
  lastBarCloseAt: string | null;
  lastBarCloseTimeframe: '15m' | '1h' | null;
  lastTriggerSymbols: string[];
  triggerCount: number;
  reconnectCount: number;
  lastError: string | null;
}

const DEFAULT_CORE_SYMBOLS = [
  'BTCUSDT',
  'ETHUSDT',
  'SOLUSDT',
  'BNBUSDT',
  'XRPUSDT',
  'DOGEUSDT',
  'SUIUSDT',
  'LINKUSDT',
  'AVAXUSDT',
  'AAVEUSDT',
  'NEARUSDT',
  '1000PEPEUSDT',
  'ADAUSDT',
  'TONUSDT',
  'ARBUSDT',
  'OPUSDT',
];

/**
 * Zero-dependency Binance USD-M Futures WebSocket kline-close listener using Node 22 native WebSocket.
 * Subscribes to 15m and 1h kline streams for core coins and fires a coalesced callback ~2.5s after
 * confirmed bar close (`k.x === true`) so signal re-evaluation happens immediately without REST polling lag.
 */
export class RealtimeKlineWsService {
  private readonly symbols: string[];
  private readonly timeframes: Array<'15m' | '1h'> = ['15m', '1h'];
  private readonly onBarClose: (event: BarCloseEvent) => Promise<void> | void;
  private readonly enabled: boolean;

  private ws: WebSocket | null = null;
  private stopped = false;
  private connected = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private reconnectCount = 0;
  private lastError: string | null = null;

  private lastBarCloseAt: string | null = null;
  private lastBarCloseTimeframe: '15m' | '1h' | null = null;
  private lastTriggerSymbols: string[] = [];
  private triggerCount = 0;

  private readonly pendingByTf = new Map<'15m' | '1h', Set<string>>();
  private readonly debounceTimers = new Map<
    '15m' | '1h',
    ReturnType<typeof setTimeout>
  >();

  constructor(opts: {
    symbols?: string[];
    disabled?: boolean;
    onBarClose: (event: BarCloseEvent) => Promise<void> | void;
  }) {
    this.symbols = (opts.symbols?.length ? opts.symbols : DEFAULT_CORE_SYMBOLS).map(
      (s) => s.toUpperCase()
    );
    this.onBarClose = opts.onBarClose;
    this.enabled =
      !opts.disabled &&
      process.env.NODE_ENV !== 'test' &&
      typeof WebSocket === 'function';
  }

  public start(): void {
    if (!this.enabled || this.ws) return;
    this.stopped = false;
    this.connect();
  }

  public stop(): void {
    this.stopped = true;
    this.connected = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
    this.pendingByTf.clear();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore close errors
      }
      this.ws = null;
    }
  }

  public getStatus(): RealtimeKlineWsStatus {
    return {
      enabled: this.enabled,
      connected: this.connected,
      watchedSymbols: [...this.symbols],
      timeframes: [...this.timeframes],
      lastBarCloseAt: this.lastBarCloseAt,
      lastBarCloseTimeframe: this.lastBarCloseTimeframe,
      lastTriggerSymbols: [...this.lastTriggerSymbols],
      triggerCount: this.triggerCount,
      reconnectCount: this.reconnectCount,
      lastError: this.lastError,
    };
  }

  private buildStreamUrl(): string {
    const streams: string[] = [];
    for (const sym of this.symbols) {
      const lower = sym.toLowerCase();
      for (const tf of this.timeframes) {
        streams.push(`${lower}@kline_${tf}`);
      }
    }
    return `wss://fstream.binance.com/stream?streams=${streams.join('/')}`;
  }

  private connect(): void {
    if (this.stopped || !this.enabled) return;
    try {
      const url = this.buildStreamUrl();
      const socket = new WebSocket(url);
      this.ws = socket;

      socket.addEventListener('open', () => {
        this.connected = true;
        this.reconnectAttempt = 0;
        this.lastError = null;
      });

      socket.addEventListener('message', (evt) => {
        try {
          const raw = typeof evt.data === 'string' ? evt.data : String(evt.data);
          const msg = JSON.parse(raw) as {
            data?: {
              e?: string;
              s?: string;
              k?: { i?: string; x?: boolean };
            };
          };
          const payload = msg?.data;
          if (!payload || payload.e !== 'kline' || !payload.k?.x) return;
          const tf = payload.k.i;
          if (tf !== '15m' && tf !== '1h') return;
          const sym = String(payload.s ?? '').toUpperCase();
          if (!sym) return;
          this.scheduleBarClose(tf, sym);
        } catch {
          // ignore malformed frames
        }
      });

      socket.addEventListener('error', () => {
        this.lastError = 'Binance Futures WebSocket stream error';
      });

      socket.addEventListener('close', () => {
        this.connected = false;
        this.ws = null;
        if (!this.stopped) {
          this.scheduleReconnect();
        }
      });
    } catch (err) {
      this.connected = false;
      this.ws = null;
      this.lastError =
        err instanceof Error ? err.message : 'WebSocket connect failed';
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectAttempt += 1;
    this.reconnectCount += 1;
    const delayMs = Math.min(60_000, 3000 * Math.pow(2, Math.min(this.reconnectAttempt - 1, 4)));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
    if (typeof (this.reconnectTimer as NodeJS.Timeout).unref === 'function') {
      (this.reconnectTimer as NodeJS.Timeout).unref();
    }
  }

  private scheduleBarClose(tf: '15m' | '1h', symbol: string): void {
    let set = this.pendingByTf.get(tf);
    if (!set) {
      set = new Set<string>();
      this.pendingByTf.set(tf, set);
    }
    set.add(symbol);

    const existing = this.debounceTimers.get(tf);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
      this.debounceTimers.delete(tf);
      const closedSymbols = Array.from(this.pendingByTf.get(tf) ?? []);
      this.pendingByTf.delete(tf);
      if (closedSymbols.length === 0) return;

      const closedAtIso = new Date().toISOString();
      this.lastBarCloseAt = closedAtIso;
      this.lastBarCloseTimeframe = tf;
      this.lastTriggerSymbols = closedSymbols;
      this.triggerCount += 1;

      Promise.resolve(
        this.onBarClose({
          timeframe: tf,
          symbols: closedSymbols,
          closedAtIso,
        })
      ).catch((err) => {
        this.lastError =
          err instanceof Error ? err.message : 'Bar-close callback error';
      });
    }, 2500);

    if (typeof (timer as NodeJS.Timeout).unref === 'function') {
      (timer as NodeJS.Timeout).unref();
    }
    this.debounceTimers.set(tf, timer);
  }
}
