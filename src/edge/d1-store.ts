import { AppError, type Clock, type RecordRow, type RecordStore } from '../shared/contracts.js';
import type { D1Database, D1PreparedStatement, EdgeStoreMetrics } from './types.js';

declare module './types.js' {
 interface EdgeStoreMetrics {
  loadedKinds?: string[];
  selectiveLoad: boolean;
 }
}

export type { EdgeStoreMetrics } from './types.js';

const TENANT_ID_RE = /^[-A-Za-z0-9_:.]{1,128}$/;
const KIND_RE = /^[a-z][a-z0-9_-]{0,39}$/;
const RECORD_ID_RE = /^[-A-Za-z0-9_:.]{1,300}$/;
const SECRET_KEY_RE = /^[-A-Za-z0-9_:.]{1,200}$/;
const KEY_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const VERSIONED_CIPHERTEXT_RE = /^(v[1-9][0-9]*):([A-Za-z0-9_-]{1,32}):([A-Za-z0-9+/=_-]+)$/;
export const MIN_MASTER_KEY_LENGTH = 16;
const MIN_MASTER_KEY_DISTINCT_CHARS = 4;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

const defaultClock: Clock = {
 now: () => Date.now(),
 iso: () => new Date().toISOString()
};

function nowMs(): number {
 return typeof performance !== 'undefined' && typeof performance.now === 'function'
  ? performance.now()
  : Date.now();
}

function deepCopy<T>(value: T): T {
 return typeof structuredClone === 'function'
  ? structuredClone(value)
  : (JSON.parse(JSON.stringify(value)) as T);
}

function assertTenantId(tenantId: string): void {
 if (!TENANT_ID_RE.test(tenantId)) {
  throw new AppError('INVALID_TENANT', 'Invalid tenant identifier');
 }
}

function assertKind(kind: string): void {
 if (!KIND_RE.test(kind)) {
  throw new AppError('INVALID_RECORD', 'Invalid record identifier');
 }
}

function assertRecordIds(kind: string, id: string): void {
 if (!KIND_RE.test(kind) || !RECORD_ID_RE.test(id)) {
  throw new AppError('INVALID_RECORD', 'Invalid record identifier');
 }
}

function assertSecretKey(key: string): void {
 if (!SECRET_KEY_RE.test(key)) {
  throw new AppError('INVALID_INPUT', 'Invalid secret key identifier');
 }
}

function recordKey(kind: string, id: string): string {
 return `${kind}\0${id}`;
}

export function base64UrlEncode(bytes: Uint8Array): string {
 let binary = '';
 for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
 return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlDecode(input: string): Uint8Array {
 const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
 const padLen = (4 - (normalized.length % 4)) % 4;
 const binary = atob(normalized + '='.repeat(padLen));
 const bytes = new Uint8Array(binary.length);
 for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
 return bytes;
}

function hexEncode(bytes: Uint8Array): string {
 let out = '';
 for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
 return out;
}

export async function sha256Hex(input: string): Promise<string> {
 const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(input));
 return hexEncode(new Uint8Array(digest));
}

export function randomToken(bytes = 32): string {
 const length = Number.isInteger(bytes) && bytes >= 16 && bytes <= 128 ? bytes : 32;
 const buf = new Uint8Array(length);
 crypto.getRandomValues(buf);
 return base64UrlEncode(buf);
}

interface D1RecordRow {
 kind: string;
 id: string;
 version: number;
 updated_at: string;
 data_json: string;
}

interface PendingOp {
 kind: string;
 id: string;
 type: 'insert' | 'update' | 'delete';
 nextVersion: number | null;
}

export class EdgeD1Store implements RecordStore {
 private rows = new Map<string, RecordRow>();
 private baselineVersions = new Map<string, number>();
 private dirtyKeys = new Set<string>();
 private loadedAll = false;
 private loadedKindsSet = new Set<string>();
 private _metrics: EdgeStoreMetrics = {
  loadedRows: 0,
  writtenRows: 0,
  deletedRows: 0,
  loadMs: 0,
  flushMs: 0,
  selectiveLoad: false
 };

 constructor(
  private db: D1Database,
  public readonly tenantId: string,
  private clock: Clock = defaultClock
 ) {
  assertTenantId(tenantId);
 }

 static async load(db: D1Database, tenantId: string, clock: Clock = defaultClock): Promise<EdgeD1Store> {
  const store = new EdgeD1Store(db, tenantId, clock);
  await store.reload();
  return store;
 }

 static async loadKinds(
  db: D1Database,
  tenantId: string,
  kinds: readonly string[],
  clock: Clock = defaultClock
 ): Promise<EdgeD1Store> {
  const store = new EdgeD1Store(db, tenantId, clock);
  store.loadedAll = false;
  store._metrics.selectiveLoad = true;
  store._metrics.loadedKinds = [];
  await store.ensureKinds(kinds);
  return store;
 }

 private parseD1Row(r: D1RecordRow): RecordRow {
  assertRecordIds(r.kind, r.id);
  if (!Number.isSafeInteger(r.version) || r.version < 1) {
   throw new AppError('STORAGE_CORRUPT', 'Stored record version needs repair');
  }
  let data: unknown;
  try {
   data = JSON.parse(r.data_json);
  } catch {
   throw new AppError('STORAGE_CORRUPT', 'Stored record data needs repair');
  }
  return {
   kind: r.kind,
   id: r.id,
   version: r.version,
   updatedAt: r.updated_at,
   data
  };
 }

 async reload(): Promise<void> {
  const start = nowMs();
  const res = await this.db
   .prepare('SELECT kind, id, version, updated_at, data_json FROM records WHERE tenant_id = ?')
   .bind(this.tenantId)
   .all<D1RecordRow>();
  const nextRows = new Map<string, RecordRow>();
  const nextBaselines = new Map<string, number>();
  for (const r of res.results ?? []) {
   const parsed = this.parseD1Row(r);
   const key = recordKey(parsed.kind, parsed.id);
   nextRows.set(key, parsed);
   nextBaselines.set(key, parsed.version);
  }
  this.rows = nextRows;
  this.baselineVersions = nextBaselines;
  this.dirtyKeys.clear();
  this.loadedAll = true;
  this.loadedKindsSet.clear();
  this._metrics.loadedRows = nextRows.size;
  this._metrics.loadMs = Math.round((nowMs() - start) * 100) / 100;
  this._metrics.selectiveLoad = false;
  delete this._metrics.loadedKinds;
 }

 async ensureKinds(kinds: readonly string[]): Promise<void> {
  const uniqueRequested: string[] = [];
  const seen = new Set<string>();
  for (const kind of kinds) {
   assertKind(kind);
   if (!seen.has(kind)) {
    seen.add(kind);
    uniqueRequested.push(kind);
   }
  }
  if (this.loadedAll) {
   return;
  }
  const missingKinds = uniqueRequested.filter(kind => !this.loadedKindsSet.has(kind));
  if (missingKinds.length === 0) {
   return;
  }

  const start = nowMs();
  const parsedRows: RecordRow[] = [];
  // Stay well below Cloudflare D1's 100-parameter bound limit (1 tenant_id + <=90 kinds).
  const KIND_CHUNK_SIZE = 90;
  for (let offset = 0; offset < missingKinds.length; offset += KIND_CHUNK_SIZE) {
   const chunk = missingKinds.slice(offset, offset + KIND_CHUNK_SIZE);
   const placeholders = chunk.map(() => '?').join(', ');
   const sql = `SELECT kind, id, version, updated_at, data_json FROM records WHERE tenant_id = ? AND kind IN (${placeholders})`;
   const res = await this.db
    .prepare(sql)
    .bind(this.tenantId, ...chunk)
    .all<D1RecordRow>();
   for (const r of res.results ?? []) {
    parsedRows.push(this.parseD1Row(r));
   }
  }

  for (const parsed of parsedRows) {
   const key = recordKey(parsed.kind, parsed.id);
   if (this.dirtyKeys.has(key)) {
    // Preserve dirty uncommitted writes/deletes and their baselines untouched.
    continue;
   }
   this.rows.set(key, parsed);
   this.baselineVersions.set(key, parsed.version);
  }

  for (const kind of missingKinds) {
   this.loadedKindsSet.add(kind);
  }
  const elapsed = nowMs() - start;
  this._metrics.selectiveLoad = true;
  this._metrics.loadedKinds = [...this.loadedKindsSet].sort();
  this._metrics.loadedRows += parsedRows.length;
  this._metrics.loadMs = Math.round((this._metrics.loadMs + elapsed) * 100) / 100;
 }

 get<T = unknown>(kind: string, id: string): RecordRow<T> | null {
  assertRecordIds(kind, id);
  const row = this.rows.get(recordKey(kind, id));
  return row ? (deepCopy(row) as RecordRow<T>) : null;
 }

 list<T = unknown>(kind: string): RecordRow<T>[] {
  if (!KIND_RE.test(kind)) {
   throw new AppError('INVALID_RECORD', 'Invalid record identifier');
  }
  const out: RecordRow<T>[] = [];
  for (const row of this.rows.values()) {
   if (row.kind === kind) out.push(deepCopy(row) as RecordRow<T>);
  }
  return out;
 }

 put<T>(kind: string, id: string, data: T, expectedVersion: number | null): RecordRow<T> {
  assertRecordIds(kind, id);
  const key = recordKey(kind, id);
  const current = this.rows.get(key);
  if ((current?.version ?? null) !== expectedVersion) {
   throw new AppError('VERSION_CONFLICT', 'This item changed on another device');
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
   throw new AppError('INVALID_RECORD', 'Record data must be an object');
  }
  let payload: string;
  try {
   payload = JSON.stringify(data, (_k, v) => {
    if (typeof v === 'number' && !Number.isFinite(v)) throw new Error('nonfinite');
    return v;
   });
  } catch {
   throw new AppError('INVALID_RECORD', 'Record data must be JSON-compatible');
  }
  if (payload.length > 45000) {
   throw new AppError('RECORD_LIMIT', 'This item is too large to save');
  }
  if (!current && this.rows.size >= 20000) {
   throw new AppError('STORAGE_LIMIT', 'Archive or remove older app data before adding more');
  }
  const row: RecordRow<T> = {
   kind,
   id,
   version: (current?.version ?? 0) + 1,
   updatedAt: this.clock.iso(),
   data: JSON.parse(payload) as T
  };
  this.rows.set(key, row);
  this.dirtyKeys.add(key);
  return deepCopy(row);
 }

 remove(kind: string, id: string, expectedVersion: number): void {
  assertRecordIds(kind, id);
  const key = recordKey(kind, id);
  const row = this.rows.get(key);
  if (!row || row.version !== expectedVersion) {
   throw new AppError('VERSION_CONFLICT', 'This item changed on another device');
  }
  this.rows.delete(key);
  this.dirtyKeys.add(key);
 }

 atomic<T>(work: () => T): T {
  const backupRows = new Map<string, RecordRow>();
  for (const [k, v] of this.rows.entries()) backupRows.set(k, deepCopy(v));
  const backupDirty = new Set(this.dirtyKeys);
  try {
   return work();
  } catch (error) {
   this.rows = backupRows;
   this.dirtyKeys = backupDirty;
   throw error;
  }
 }

 isDirty(): boolean {
  return this.dirtyKeys.size > 0;
 }

 metrics(): EdgeStoreMetrics {
  const snapshot: EdgeStoreMetrics = { ...this._metrics };
  if (this._metrics.loadedKinds) {
   snapshot.loadedKinds = [...this._metrics.loadedKinds];
  }
  return snapshot;
 }

 async flush(): Promise<EdgeStoreMetrics> {
  const start = nowMs();
  const statements: D1PreparedStatement[] = [];
  const ops: PendingOp[] = [];
  let written = 0;
  let deleted = 0;

  for (const key of this.dirtyKeys) {
   const current = this.rows.get(key);
   const baseline = this.baselineVersions.get(key);

   if (!current) {
    if (baseline === undefined) continue; // inserted and removed before flush -> no-op
    const sep = key.indexOf('\0');
    const kind = key.slice(0, sep);
    const id = key.slice(sep + 1);
    statements.push(
     this.db
      .prepare('DELETE FROM records WHERE tenant_id = ? AND kind = ? AND id = ? AND version = ?')
      .bind(this.tenantId, kind, id, baseline)
    );
    ops.push({ kind, id, type: 'delete', nextVersion: null });
    deleted++;
    continue;
   }

   const dataJson = JSON.stringify(current.data);
   if (baseline === undefined) {
    statements.push(
     this.db
      .prepare(
       'INSERT INTO records (tenant_id, kind, id, version, updated_at, data_json) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .bind(this.tenantId, current.kind, current.id, current.version, current.updatedAt, dataJson)
    );
    ops.push({ kind: current.kind, id: current.id, type: 'insert', nextVersion: current.version });
    written++;
   } else {
    statements.push(
     this.db
      .prepare(
       'UPDATE records SET version = ?, updated_at = ?, data_json = ? WHERE tenant_id = ? AND kind = ? AND id = ? AND version = ?'
      )
      .bind(
       current.version,
       current.updatedAt,
       dataJson,
       this.tenantId,
       current.kind,
       current.id,
       baseline
      )
    );
    ops.push({ kind: current.kind, id: current.id, type: 'update', nextVersion: current.version });
    written++;
   }
  }

  if (statements.length === 0) {
   this.dirtyKeys.clear();
   this._metrics.flushMs = Math.round((nowMs() - start) * 100) / 100;
   return this.metrics();
  }

  const BATCH_CHUNK_SIZE = 50;
  // For multi-chunk (>50-row) flushes, preflight ALL pending versions via SELECT before committing
  // chunk 1 so a conflict in a later chunk fails cleanly without partially committing earlier chunks.
  if (statements.length > BATCH_CHUNK_SIZE) {
   const affectedKinds = [...new Set(ops.map(op => op.kind))];
   const liveVersions = new Map<string, number>();
   const KIND_CHUNK_SIZE = 90;
   for (let offset = 0; offset < affectedKinds.length; offset += KIND_CHUNK_SIZE) {
    const kindChunk = affectedKinds.slice(offset, offset + KIND_CHUNK_SIZE);
    const placeholders = kindChunk.map(() => '?').join(', ');
    const preflightRes = await this.db
     .prepare(`SELECT kind, id, version FROM records WHERE tenant_id = ? AND kind IN (${placeholders})`)
     .bind(this.tenantId, ...kindChunk)
     .all<{ kind: string; id: string; version: number }>();
    for (const r of preflightRes.results ?? []) {
     liveVersions.set(recordKey(r.kind, r.id), r.version);
    }
   }
   for (const op of ops) {
    const key = recordKey(op.kind, op.id);
    const live = liveVersions.get(key);
    if (op.type === 'insert') {
     if (live !== undefined) {
      throw new AppError('VERSION_CONFLICT', 'This item changed on another device');
     }
    } else {
     const baseline = this.baselineVersions.get(key);
     if (live === undefined || live !== baseline) {
      throw new AppError('VERSION_CONFLICT', 'This item changed on another device');
     }
    }
   }
  }

  let committedWritten = 0;
  let committedDeleted = 0;
  try {
   for (let offset = 0; offset < statements.length; offset += BATCH_CHUNK_SIZE) {
    const chunkOps = ops.slice(offset, offset + BATCH_CHUNK_SIZE);
    const chunkStmts = statements.slice(offset, offset + BATCH_CHUNK_SIZE);
    const results = await this.db.batch(chunkStmts);
    for (let i = 0; i < chunkOps.length; i++) {
     const changes = results[i]?.meta?.changes;
     if (typeof changes === 'number' && changes === 0) {
      throw new AppError('VERSION_CONFLICT', 'This item changed on another device');
     }
    }
    // Chunk committed durably in D1: immediately advance baselines and clear its dirty flags
    // so a failure in a later chunk never leaves committed rows with stale baselines on retry.
    for (const op of chunkOps) {
     const key = recordKey(op.kind, op.id);
     if (op.nextVersion === null) {
      this.baselineVersions.delete(key);
      committedDeleted++;
     } else {
      this.baselineVersions.set(key, op.nextVersion);
      committedWritten++;
     }
     this.dirtyKeys.delete(key);
    }
   }
  } catch (error) {
   this._metrics.writtenRows += committedWritten;
   this._metrics.deletedRows += committedDeleted;
   this._metrics.flushMs = Math.round((nowMs() - start) * 100) / 100;
   if (error instanceof AppError) throw error;
   const message = error instanceof Error ? error.message : '';
   if (/UNIQUE constraint/i.test(message)) {
    throw new AppError('VERSION_CONFLICT', 'This item changed on another device');
   }
   throw error;
  }

  this.dirtyKeys.clear();
  this._metrics.writtenRows += written;
  this._metrics.deletedRows += deleted;
  this._metrics.flushMs = Math.round((nowMs() - start) * 100) / 100;
  return this.metrics();
 }
}

interface D1SecretRow {
 ciphertext: string;
 iv: string;
 alg: string;
 updated_at: string;
}

interface D1KeyedSecretRow extends D1SecretRow {
 key: string;
}

export interface ParsedVersionedCiphertext {
 version: string | null;
 keyId: string | null;
 ciphertext: string;
}

export interface EdgeSecretVaultOptions {
 keyId?: string;
}

export function parseVersionedCiphertext(stored: string): ParsedVersionedCiphertext {
 const match = VERSIONED_CIPHERTEXT_RE.exec(stored);
 if (!match) {
  return { version: null, keyId: null, ciphertext: stored };
 }
 return { version: match[1], keyId: match[2], ciphertext: match[3] };
}

export function formatVersionedCiphertext(
 ciphertext: string,
 keyId: string,
 version = 'v1'
): string {
 if (!/^v[1-9][0-9]*$/.test(version) || !KEY_ID_RE.test(keyId)) {
  throw new AppError('INVALID_INPUT', 'Invalid secret version or keyId');
 }
 return `${version}:${keyId}:${ciphertext}`;
}

function prefixUpperBound(prefix: string): string | null {
 for (let i = prefix.length - 1; i >= 0; i--) {
  const code = prefix.charCodeAt(i);
  if (code < 0xffff) {
   return prefix.slice(0, i) + String.fromCharCode(code + 1);
  }
 }
 return null;
}

function isSafeObjectKey(key: string): boolean {
 return key !== '__proto__' && key !== 'constructor' && key !== 'prototype';
}

function assertMasterKeyStrength(masterKey: string): void {
 if (typeof masterKey !== 'string') {
  throw new AppError('SETUP_REQUIRED', 'WORKENVOY_MASTER_KEY is required');
 }
 const trimmed = masterKey.trim();
 if (!trimmed) {
  throw new AppError('SETUP_REQUIRED', 'WORKENVOY_MASTER_KEY is required');
 }
 if (trimmed.length < MIN_MASTER_KEY_LENGTH) {
  throw new AppError(
   'SETUP_REQUIRED',
   `WORKENVOY_MASTER_KEY must be at least ${MIN_MASTER_KEY_LENGTH} characters`
  );
 }
 if (new Set(trimmed).size < MIN_MASTER_KEY_DISTINCT_CHARS) {
  throw new AppError('SETUP_REQUIRED', 'WORKENVOY_MASTER_KEY is too weak; use a high-entropy secret');
 }
}

function tryDecodeRawKey32(masterKey: string): Uint8Array | null {
 if (!/^[A-Za-z0-9+/=_-]{43,44}$/.test(masterKey)) return null;
 try {
  const bytes = base64UrlDecode(masterKey);
  return bytes.length === 32 ? bytes : null;
 } catch {
  return null;
 }
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
 const copy = new Uint8Array(bytes.byteLength);
 copy.set(bytes);
 return copy.buffer;
}

export class EdgeSecretVault {
 private cryptoKeyPromise: Promise<CryptoKey> | null = null;
 private readonly keyId: string | null;

 constructor(
  private db: D1Database,
  public readonly tenantId: string,
  private masterKey: string,
  private clock: Clock = defaultClock,
  options?: EdgeSecretVaultOptions
 ) {
  assertTenantId(tenantId);
  assertMasterKeyStrength(masterKey);
  if (options?.keyId !== undefined) {
   if (!KEY_ID_RE.test(options.keyId)) {
    throw new AppError('INVALID_INPUT', 'Invalid secret vault keyId');
   }
   this.keyId = options.keyId;
  } else {
   this.keyId = null;
  }
 }

 private keyMaterial(): Promise<CryptoKey> {
  if (!this.cryptoKeyPromise) {
   this.cryptoKeyPromise = (async () => {
    const raw32 = tryDecodeRawKey32(this.masterKey);
    const keyBytes =
     raw32 ?? new Uint8Array(await crypto.subtle.digest('SHA-256', textEncoder.encode(this.masterKey)));
    return crypto.subtle.importKey('raw', toArrayBuffer(keyBytes), { name: 'AES-GCM' }, false, [
     'encrypt',
     'decrypt'
    ]);
   })();
  }
  return this.cryptoKeyPromise;
 }

 private aad(key: string): ArrayBuffer {
  return toArrayBuffer(textEncoder.encode(`${this.tenantId}\0${key}`));
 }

 private async decryptSecretRow(key: string, row: D1SecretRow, cryptoKey: CryptoKey): Promise<string> {
  if (row.alg !== 'AES-256-GCM') {
   throw new AppError('SECRET_DECRYPT_FAILED', 'Stored secret could not be decrypted');
  }
  const parsed = parseVersionedCiphertext(row.ciphertext);
  if (parsed.keyId !== null && this.keyId !== null && parsed.keyId !== this.keyId) {
   throw new AppError('SECRET_DECRYPT_FAILED', 'Stored secret keyId does not match active key');
  }
  try {
   const decrypted = await crypto.subtle.decrypt(
    {
     name: 'AES-GCM',
     iv: toArrayBuffer(base64UrlDecode(row.iv)),
     additionalData: this.aad(key)
    },
    cryptoKey,
    toArrayBuffer(base64UrlDecode(parsed.ciphertext))
   );
   return textDecoder.decode(new Uint8Array(decrypted));
  } catch {
   throw new AppError('SECRET_DECRYPT_FAILED', 'Stored secret could not be decrypted');
  }
 }

 async set(key: string, value: string): Promise<void> {
  assertSecretKey(key);
  const cryptoKey = await this.keyMaterial();
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const encrypted = await crypto.subtle.encrypt(
   { name: 'AES-GCM', iv: toArrayBuffer(iv), additionalData: this.aad(key) },
   cryptoKey,
   toArrayBuffer(textEncoder.encode(value))
  );
  const rawCiphertext = base64UrlEncode(new Uint8Array(encrypted));
  const ciphertext = this.keyId ? formatVersionedCiphertext(rawCiphertext, this.keyId) : rawCiphertext;
  const ivB64 = base64UrlEncode(iv);
  const updatedAt = this.clock.iso();
  await this.db
   .prepare(
    'INSERT INTO tenant_secrets (tenant_id, key, ciphertext, iv, alg, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (tenant_id, key) DO UPDATE SET ciphertext = excluded.ciphertext, iv = excluded.iv, alg = excluded.alg, updated_at = excluded.updated_at'
   )
   .bind(this.tenantId, key, ciphertext, ivB64, 'AES-256-GCM', updatedAt)
   .run();
 }

 async get(key: string): Promise<string | null> {
  assertSecretKey(key);
  const row = await this.db
   .prepare('SELECT ciphertext, iv, alg, updated_at FROM tenant_secrets WHERE tenant_id = ? AND key = ?')
   .bind(this.tenantId, key)
   .first<D1SecretRow>();
  if (!row) return null;
  const cryptoKey = await this.keyMaterial();
  return this.decryptSecretRow(key, row, cryptoKey);
 }

 async remove(key: string): Promise<void> {
  assertSecretKey(key);
  await this.db
   .prepare('DELETE FROM tenant_secrets WHERE tenant_id = ? AND key = ?')
   .bind(this.tenantId, key)
   .run();
 }

 async listKeys(prefix = ''): Promise<string[]> {
  if (prefix) {
   assertSecretKey(prefix);
   const upper = prefixUpperBound(prefix);
   const res = upper
    ? await this.db
       .prepare(
        'SELECT key FROM tenant_secrets WHERE tenant_id = ? AND key >= ? AND key < ? ORDER BY key ASC'
       )
       .bind(this.tenantId, prefix, upper)
       .all<{ key: string }>()
    : await this.db
       .prepare('SELECT key FROM tenant_secrets WHERE tenant_id = ? AND key >= ? ORDER BY key ASC')
       .bind(this.tenantId, prefix)
       .all<{ key: string }>();
   return (res.results ?? []).map(r => r.key).filter(k => k.startsWith(prefix));
  }
  const res = await this.db
   .prepare('SELECT key FROM tenant_secrets WHERE tenant_id = ? ORDER BY key ASC')
   .bind(this.tenantId)
   .all<{ key: string }>();
  return (res.results ?? []).map(r => r.key);
 }

 async getManyByPrefix(prefix: string): Promise<Record<string, string>> {
  if (prefix) {
   assertSecretKey(prefix);
  }
  const upper = prefix ? prefixUpperBound(prefix) : null;
  const res = prefix
   ? upper
     ? await this.db
        .prepare(
         'SELECT key, ciphertext, iv, alg, updated_at FROM tenant_secrets WHERE tenant_id = ? AND key >= ? AND key < ? ORDER BY key ASC'
        )
        .bind(this.tenantId, prefix, upper)
        .all<D1KeyedSecretRow>()
     : await this.db
        .prepare(
         'SELECT key, ciphertext, iv, alg, updated_at FROM tenant_secrets WHERE tenant_id = ? AND key >= ? ORDER BY key ASC'
        )
        .bind(this.tenantId, prefix)
        .all<D1KeyedSecretRow>()
   : await this.db
      .prepare(
       'SELECT key, ciphertext, iv, alg, updated_at FROM tenant_secrets WHERE tenant_id = ? ORDER BY key ASC'
      )
      .bind(this.tenantId)
      .all<D1KeyedSecretRow>();

  const rows = (res.results ?? []).filter(
   r => typeof r.key === 'string' && r.key.startsWith(prefix) && isSafeObjectKey(r.key)
  );
  if (rows.length === 0) return {};

  const cryptoKey = await this.keyMaterial();
  const decryptedPairs = await Promise.all(
   rows.map(async row => {
    try {
     const plaintext = await this.decryptSecretRow(row.key, row, cryptoKey);
     return [row.key, plaintext] as const;
    } catch {
     return null;
    }
   })
  );

  const out: Record<string, string> = {};
  for (const pair of decryptedPairs) {
   if (pair) out[pair[0]] = pair[1];
  }
  return out;
 }

 async getJsonManyByPrefix<T = unknown>(prefix: string): Promise<Record<string, T>> {
  const entries = await this.getManyByPrefix(prefix);
  const out: Record<string, T> = {};
  for (const [key, raw] of Object.entries(entries)) {
   if (!isSafeObjectKey(key)) continue;
   try {
    out[key] = JSON.parse(raw) as T;
   } catch {
    // Skip corrupt JSON entries so sibling secrets remain accessible.
   }
  }
  return out;
 }

 async setJson(key: string, value: unknown): Promise<void> {
  await this.set(key, JSON.stringify(value));
 }

 async getJson<T = unknown>(key: string): Promise<T | null> {
  const raw = await this.get(key);
  if (raw === null) return null;
  try {
   return JSON.parse(raw) as T;
  } catch {
   throw new AppError('SECRET_DECRYPT_FAILED', 'Stored secret could not be decoded');
  }
 }
}
