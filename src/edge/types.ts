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
 WORKENVOY_MODE?: EdgeMode;
 WORKENVOY_BASE_URL: string;
 WORKENVOY_MASTER_KEY: string;
 WORKENVOY_KEY_ID?: string;
 OWNER_EMAIL?: string;
 GOOGLE_CLIENT_ID: string;
 GOOGLE_CLIENT_SECRET: string;
 ZOHO_CLIENT_ID?: string;
 ZOHO_CLIENT_SECRET?: string;
 MICROSOFT_CLIENT_ID?: string;
 MICROSOFT_CLIENT_SECRET?: string;
 MICROSOFT_TENANT_ID?: string;
 AI_PROVIDER?: string;
 AI_API_KEY?: string;
 AI_API_KEYS?: string;
 AI_BASE_URL?: string;
 AI_MODEL?: string;
 AI_BILLING_TIER?: string;
 AI_FREE_PLAN_CONFIRMED?: string;
 AI_PAYG_CONFIRMED?: string;
 AI_FALLBACK_PROVIDERS?: string;
 GEMINI_API_KEY?: string;
 GEMINI_API_KEYS?: string;
 GEMINI_MODEL?: string;
 GEMINI_BILLING_TIER?: string;
 GEMINI_FREE_PLAN_CONFIRMED?: string;
 GEMINI_PAYG_CONFIRMED?: string;
 OPENAI_API_KEY?: string;
 OPENAI_API_KEYS?: string;
 OPENAI_MODEL?: string;
 OPENAI_PAYG_CONFIRMED?: string;
 ANTHROPIC_API_KEY?: string;
 ANTHROPIC_API_KEYS?: string;
 ANTHROPIC_MODEL?: string;
 ANTHROPIC_PAYG_CONFIRMED?: string;
 GROQ_API_KEY?: string;
 GROQ_API_KEYS?: string;
 GROQ_MODEL?: string;
 GROQ_FREE_PLAN_CONFIRMED?: string;
 GROQ_PAYG_CONFIRMED?: string;
 OPENROUTER_API_KEY?: string;
 OPENROUTER_API_KEYS?: string;
 OPENROUTER_MODEL?: string;
 OPENROUTER_FREE_PLAN_CONFIRMED?: string;
 OPENROUTER_PAYG_CONFIRMED?: string;
 DEEPSEEK_API_KEY?: string;
 DEEPSEEK_API_KEYS?: string;
 DEEPSEEK_MODEL?: string;
 DEEPSEEK_PAYG_CONFIRMED?: string;
 MISTRAL_API_KEY?: string;
 MISTRAL_API_KEYS?: string;
 MISTRAL_MODEL?: string;
 MISTRAL_FREE_PLAN_CONFIRMED?: string;
 MISTRAL_PAYG_CONFIRMED?: string;
 XAI_API_KEY?: string;
 XAI_API_KEYS?: string;
 XAI_MODEL?: string;
 XAI_PAYG_CONFIRMED?: string;
 TOGETHER_API_KEY?: string;
 TOGETHER_API_KEYS?: string;
 TOGETHER_MODEL?: string;
 TOGETHER_PAYG_CONFIRMED?: string;
 FIREWORKS_API_KEY?: string;
 FIREWORKS_API_KEYS?: string;
 FIREWORKS_MODEL?: string;
 FIREWORKS_PAYG_CONFIRMED?: string;
 STORAGE_SPREADSHEET_ID?: string;
 MAX_BETA_TENANTS?: string;
 ANDROID_APP_CERT_SHA256?: string;
 ANDROID_PACKAGE_NAME?: string;
 VAPID_PUBLIC_KEY?: string;
 VAPID_PRIVATE_KEY?: string;
 VAPID_SUBJECT?: string;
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
