import type { Capability } from '../shared/contracts.js';

export interface D1Result<T = unknown> {
 results: T[];
 success: boolean;
 meta?: {
  changes?: number;
  last_row_id?: number;
  duration?: number;
  [key: string]: unknown;
 };
}

export interface D1PreparedStatement {
 bind(...values: unknown[]): D1PreparedStatement;
 first<T = unknown>(colName?: string): Promise<T | null>;
 all<T = unknown>(): Promise<D1Result<T>>;
 run(): Promise<D1Result<unknown>>;
}

export interface D1Database {
 prepare(query: string): D1PreparedStatement;
 batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
 exec?(query: string): Promise<{ count: number; duration: number }>;
}

export type EdgeMode = 'self_hosted' | 'beta_multi_tenant';

export interface EdgeEnv {
 DB: D1Database;
 ORBITDESK_MODE?: EdgeMode;
 ORBITDESK_BASE_URL: string;
 ORBITDESK_MASTER_KEY: string;
 OWNER_EMAIL?: string;
 GOOGLE_CLIENT_ID: string;
 GOOGLE_CLIENT_SECRET: string;
 GEMINI_API_KEY?: string;
 GEMINI_MODEL?: string;
 GROQ_API_KEY?: string;
 MAX_BETA_TENANTS?: string;
}

export interface TenantContext {
 tenantId: string;
 email: string;
 name?: string;
 scopes: string[];
 clientId?: string;
}

export interface GoogleGrantRecord {
 connectionId: string;
 email: string;
 sub: string;
 accessToken: string;
 refreshToken?: string;
 expiresAt: number;
 scopes: string[];
 capabilities: Capability[];
 updatedAt: string;
}

export interface EdgeEncryptedSecret {
 ciphertext: string;
 iv: string;
 alg: 'AES-256-GCM';
 updatedAt: string;
}

export interface EdgeStoreMetrics {
 loadedRows: number;
 writtenRows: number;
 deletedRows: number;
 loadMs: number;
 flushMs: number;
}
