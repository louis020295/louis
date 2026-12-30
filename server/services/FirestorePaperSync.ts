import type {
  PaperLedgerEntry,
  PaperTrackedSignalRecord,
} from '../../src/types/market.ts';

export interface PaperTrialCloudMeta {
  running: boolean;
  exchange: string;
  startedAt: string;
  lastSyncAt: string;
  signalCount: number;
  ledgerCount: number;
}

export interface FirestoreSyncStatus {
  enabled: boolean;
  connected: boolean;
  projectId: string | null;
  databaseId: string | null;
  lastSyncAt: string | null;
  lastError: string | null;
  hydratedSignals: number;
  hydratedLedgerEntries: number;
  cloudStartedAt: string | null;
  cloudRunning: boolean;
}

interface MetadataTokenCache {
  accessToken: string;
  expiresAtMs: number;
}

interface FirestoreDocument {
  name?: string;
  fields?: Record<string, FirestoreValue>;
}

interface FirestoreValue {
  stringValue?: string;
  booleanValue?: boolean;
  integerValue?: string;
  doubleValue?: number;
}

/**
 * Lightweight, zero-dependency Firestore REST v1 persistence bridge for Cloud Run.
 * Uses the Cloud Run GCE metadata server ADC token to persist 30-day Forward Paper Trial
 * metadata, tracked signals, and paper ledger entries into Firestore Enterprise so data
 * survives container scale-to-zero and restarts without adding heavy gRPC dependencies.
 */
export class FirestorePaperSync {
  private readonly projectId: string | null;
  private readonly databaseId: string | null;
  private readonly enabled: boolean;
  private tokenCache: MetadataTokenCache | null = null;

  private connected = false;
  private lastSyncAt: string | null = null;
  private lastError: string | null = null;

  private cloudMeta: PaperTrialCloudMeta | null = null;
  private readonly signalCache = new Map<string, PaperTrackedSignalRecord>();
  private readonly ledgerCache = new Map<string, PaperLedgerEntry>();

  constructor(opts?: { projectId?: string | null; databaseId?: string | null }) {
    this.projectId =
      opts?.projectId ?? process.env.FIRESTORE_PROJECT_ID ?? null;
    this.databaseId =
      opts?.databaseId ?? process.env.FIRESTORE_DATABASE_ID ?? null;
    this.enabled = Boolean(this.projectId && this.databaseId);
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  public getStatus(): FirestoreSyncStatus {
    return {
      enabled: this.enabled,
      connected: this.connected,
      projectId: this.projectId,
      databaseId: this.databaseId,
      lastSyncAt: this.lastSyncAt,
      lastError: this.lastError,
      hydratedSignals: this.signalCache.size,
      hydratedLedgerEntries: this.ledgerCache.size,
      cloudStartedAt: this.cloudMeta?.startedAt ?? null,
      cloudRunning: this.cloudMeta?.running ?? false,
    };
  }

  public getCloudMeta(): PaperTrialCloudMeta | null {
    return this.cloudMeta;
  }

  public getCachedSignals(): PaperTrackedSignalRecord[] {
    return Array.from(this.signalCache.values()).sort((a, b) =>
      String(b.signalDetectedAt ?? '').localeCompare(
        String(a.signalDetectedAt ?? '')
      )
    );
  }

  public getCachedLedgerEntries(): PaperLedgerEntry[] {
    return Array.from(this.ledgerCache.values()).sort(
      (a, b) => Number(b.id) - Number(a.id)
    );
  }

  private getBaseUrl(): string {
    return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
      this.projectId!
    )}/databases/${encodeURIComponent(this.databaseId!)}/documents`;
  }

  private async getAccessToken(): Promise<string | null> {
    if (!this.enabled) return null;
    const now = Date.now();
    if (this.tokenCache && now < this.tokenCache.expiresAtMs - 60_000) {
      return this.tokenCache.accessToken;
    }

    // Allow explicit token override in non-GCE environments if provided
    const envToken = process.env.FIRESTORE_ACCESS_TOKEN;
    if (envToken) {
      this.tokenCache = {
        accessToken: envToken,
        expiresAtMs: now + 10 * 60_000,
      };
      return envToken;
    }

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3000);
      const res = await fetch(
        'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
        {
          headers: { 'Metadata-Flavor': 'Google' },
          signal: controller.signal,
        }
      );
      clearTimeout(timer);
      if (!res.ok) {
        this.lastError = `Metadata token HTTP ${res.status}`;
        return null;
      }
      const data = (await res.json()) as {
        access_token?: string;
        expires_in?: number;
      };
      if (!data.access_token) {
        this.lastError = 'Metadata token missing access_token';
        return null;
      }
      this.tokenCache = {
        accessToken: data.access_token,
        expiresAtMs: now + Math.max(60, Number(data.expires_in ?? 1800)) * 1000,
      };
      return data.access_token;
    } catch (err) {
      this.lastError =
        err instanceof Error ? err.message : 'Metadata token unavailable';
      return null;
    }
  }

  private async firestoreRequest(
    path: string,
    init?: RequestInit
  ): Promise<Response | null> {
    const token = await this.getAccessToken();
    if (!token) return null;
    const url = `${this.getBaseUrl()}${path}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(url, {
        ...init,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          ...(init?.headers ?? {}),
        },
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (res.ok) {
        this.connected = true;
        this.lastError = null;
        this.lastSyncAt = new Date().toISOString();
      } else if (res.status !== 404) {
        const bodyText = await res.text().catch(() => '');
        this.lastError = `Firestore HTTP ${res.status}: ${bodyText.slice(0, 180)}`;
      }
      return res;
    } catch (err) {
      clearTimeout(timer);
      this.lastError =
        err instanceof Error ? err.message : 'Firestore request failed';
      return null;
    }
  }

  /**
   * Hydrate persisted 30-day Paper Trial metadata, tracked signals, and ledger entries on startup.
   */
  public async hydrate(): Promise<void> {
    if (!this.enabled) return;

    // 1. Load paper_trial_meta/state
    const metaRes = await this.firestoreRequest('/paper_trial_meta/state', {
      method: 'GET',
    });
    if (metaRes && metaRes.ok) {
      const doc = (await metaRes.json()) as FirestoreDocument;
      const f = doc.fields ?? {};
      this.cloudMeta = {
        running: Boolean(f.running?.booleanValue),
        exchange: f.exchange?.stringValue ?? 'binance_usdm',
        startedAt: f.startedAt?.stringValue ?? new Date().toISOString(),
        lastSyncAt: f.lastSyncAt?.stringValue ?? new Date().toISOString(),
        signalCount: Number(f.signalCount?.integerValue ?? f.signalCount?.doubleValue ?? 0),
        ledgerCount: Number(f.ledgerCount?.integerValue ?? f.ledgerCount?.doubleValue ?? 0),
      };
    }

    // 2. Load paper_trial_signals (up to 300 most recent)
    const sigRes = await this.firestoreRequest(
      '/paper_trial_signals?pageSize=300',
      { method: 'GET' }
    );
    if (sigRes && sigRes.ok) {
      const body = (await sigRes.json()) as { documents?: FirestoreDocument[] };
      for (const doc of body.documents ?? []) {
        const payload = doc.fields?.payloadJson?.stringValue;
        if (!payload) continue;
        try {
          const parsed = JSON.parse(payload) as PaperTrackedSignalRecord;
          if (parsed && parsed.signalId) {
            this.signalCache.set(parsed.signalId, parsed);
          }
        } catch {
          // ignore malformed document
        }
      }
    }

    // 3. Load paper_ledger_entries (up to 300)
    const ledRes = await this.firestoreRequest(
      '/paper_ledger_entries?pageSize=300',
      { method: 'GET' }
    );
    if (ledRes && ledRes.ok) {
      const body = (await ledRes.json()) as { documents?: FirestoreDocument[] };
      for (const doc of body.documents ?? []) {
        const payload = doc.fields?.payloadJson?.stringValue;
        if (!payload) continue;
        try {
          const parsed = JSON.parse(payload) as PaperLedgerEntry;
          if (parsed && parsed.id) {
            this.ledgerCache.set(String(parsed.id), parsed);
          }
        } catch {
          // ignore malformed document
        }
      }
    }
  }

  public async saveTrialMeta(params: {
    running: boolean;
    exchange: string;
    startedAt?: string | null;
  }): Promise<void> {
    const nowIso = new Date().toISOString();
    const resolvedStart =
      this.cloudMeta?.startedAt ?? params.startedAt ?? nowIso;
    const nextMeta: PaperTrialCloudMeta = {
      running: params.running,
      exchange: params.exchange,
      startedAt: resolvedStart,
      lastSyncAt: nowIso,
      signalCount: this.signalCache.size,
      ledgerCount: this.ledgerCache.size,
    };
    this.cloudMeta = nextMeta;

    if (!this.enabled) return;
    await this.firestoreRequest('/paper_trial_meta/state', {
      method: 'PATCH',
      body: JSON.stringify({
        fields: {
          running: { booleanValue: nextMeta.running },
          exchange: { stringValue: nextMeta.exchange },
          startedAt: { stringValue: nextMeta.startedAt },
          lastSyncAt: { stringValue: nextMeta.lastSyncAt },
          signalCount: { integerValue: String(nextMeta.signalCount) },
          ledgerCount: { integerValue: String(nextMeta.ledgerCount) },
        },
      }),
    });
  }

  public async syncSignals(signals: PaperTrackedSignalRecord[]): Promise<void> {
    if (!signals || signals.length === 0) return;
    const nowIso = new Date().toISOString();
    for (const sig of signals) {
      if (!sig?.signalId) continue;
      const prev = this.signalCache.get(sig.signalId);
      const serialized = JSON.stringify(sig);
      if (prev && JSON.stringify(prev) === serialized) continue;
      this.signalCache.set(sig.signalId, sig);

      if (!this.enabled) continue;
      const docId = encodeURIComponent(sig.signalId.replaceAll('/', '_'));
      await this.firestoreRequest(`/paper_trial_signals/${docId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          fields: {
            signalId: { stringValue: String(sig.signalId) },
            symbol: { stringValue: String(sig.symbol ?? '') },
            direction: { stringValue: String(sig.direction ?? 'NONE') },
            status: { stringValue: String(sig.status ?? 'OPEN') },
            signalDetectedAt: {
              stringValue: String(sig.signalDetectedAt ?? nowIso),
            },
            payloadJson: { stringValue: serialized.slice(0, 31000) },
            updatedAt: { stringValue: nowIso },
          },
        }),
      });
    }
  }

  public async syncLedgerEntries(entries: PaperLedgerEntry[]): Promise<void> {
    if (!entries || entries.length === 0) return;
    const nowIso = new Date().toISOString();
    for (const entry of entries) {
      if (!entry?.id) continue;
      const key = String(entry.id);
      const prev = this.ledgerCache.get(key);
      const serialized = JSON.stringify(entry);
      if (prev && JSON.stringify(prev) === serialized) continue;
      this.ledgerCache.set(key, entry);

      if (!this.enabled) continue;
      const docId = encodeURIComponent(key.replaceAll('/', '_'));
      await this.firestoreRequest(`/paper_ledger_entries/${docId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          fields: {
            id: { stringValue: key },
            symbol: { stringValue: String(entry.symbol ?? '') },
            status: { stringValue: String(entry.status ?? 'OPEN') },
            payloadJson: { stringValue: serialized.slice(0, 31000) },
            updatedAt: { stringValue: nowIso },
          },
        }),
      });
    }
  }
}
