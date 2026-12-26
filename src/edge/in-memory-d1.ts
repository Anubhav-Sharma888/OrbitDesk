import type { D1Database, D1PreparedStatement, D1Result } from './types.js';

type Row = Record<string, unknown>;

interface TableSchema {
 primaryKey: string[];
 uniqueColumns?: string[];
}

const SCHEMAS: Record<string, TableSchema> = {
 tenants: { primaryKey: ['tenant_id'], uniqueColumns: ['email'] },
 records: { primaryKey: ['tenant_id', 'kind', 'id'] },
 tenant_secrets: { primaryKey: ['tenant_id', 'key'] },
 oauth_clients: { primaryKey: ['client_id'] },
 oauth_auth_codes: { primaryKey: ['code_hash'] },
 oauth_tokens: { primaryKey: ['token_hash'] },
 oauth_pending_google: { primaryKey: ['state_hash'] },
 mcp_sessions: { primaryKey: ['session_id'] },
 rate_limits: { primaryKey: ['bucket_key'] }
};

function cloneRow(row: Row): Row {
 return { ...row };
}

function splitTopLevel(expr: string): string[] {
 const parts: string[] = [];
 let depth = 0;
 let inQuote = false;
 let current = '';
 for (let i = 0; i < expr.length; i++) {
  const ch = expr[i];
  if (ch === "'" && expr[i - 1] !== '\\') {
   inQuote = !inQuote;
   current += ch;
   continue;
  }
  if (!inQuote) {
   if (ch === '(') depth++;
   else if (ch === ')') depth = Math.max(0, depth - 1);
   else if (ch === ',' && depth === 0) {
    if (current.trim()) parts.push(current.trim());
    current = '';
    continue;
   }
  }
  current += ch;
 }
 if (current.trim()) parts.push(current.trim());
 return parts;
}

function stripIdentifier(name: string): string {
 return name.trim().replace(/^["'`]|["'`]$/g, '');
}

interface BoundReader {
 next(): unknown;
}

function parseValueToken(token: string, reader: BoundReader): unknown {
 const trimmed = token.trim();
 if (trimmed === '?') return reader.next();
 if (/^null$/i.test(trimmed)) return null;
 if (/^true$/i.test(trimmed)) return true;
 if (/^false$/i.test(trimmed)) return false;
 if (/^'.*'$/.test(trimmed)) return trimmed.slice(1, -1).replace(/''/g, "'");
 if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
 return trimmed;
}

function matchesLike(value: unknown, pattern: string): boolean {
 if (value === null || value === undefined) return false;
 const str = String(value);
 const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.');
 return new RegExp(`^${escaped}$`, 'i').test(str);
}

function splitLogicalAnd(clause: string): string[] {
 const parts: string[] = [];
 let depth = 0;
 let inQuote = false;
 let start = 0;
 for (let i = 0; i < clause.length; i++) {
  const ch = clause[i];
  if (ch === "'" && clause[i - 1] !== '\\') {
   inQuote = !inQuote;
   continue;
  }
  if (inQuote) continue;
  if (ch === '(') depth++;
  else if (ch === ')') depth = Math.max(0, depth - 1);
  else if (depth === 0 && /^and\b/i.test(clause.slice(i)) && (i === 0 || /\s/.test(clause[i - 1]))) {
   parts.push(clause.slice(start, i).trim());
   i += 3;
   start = i;
  }
 }
 const tail = clause.slice(start).trim();
 if (tail) parts.push(tail);
 return parts;
}

function splitLogicalOr(clause: string): string[] {
 const parts: string[] = [];
 let depth = 0;
 let inQuote = false;
 let start = 0;
 for (let i = 0; i < clause.length; i++) {
  const ch = clause[i];
  if (ch === "'" && clause[i - 1] !== '\\') {
   inQuote = !inQuote;
   continue;
  }
  if (inQuote) continue;
  if (ch === '(') depth++;
  else if (ch === ')') depth = Math.max(0, depth - 1);
  else if (depth === 0 && /^or\b/i.test(clause.slice(i)) && (i === 0 || /\s/.test(clause[i - 1]))) {
   parts.push(clause.slice(start, i).trim());
   i += 2;
   start = i;
  }
 }
 const tail = clause.slice(start).trim();
 if (tail) parts.push(tail);
 return parts;
}

function evaluateCondition(cond: string, row: Row, params: unknown[]): boolean {
 const trimmed = cond.trim();
 if (!trimmed) return true;
 if (trimmed.startsWith('(') && trimmed.endsWith(')')) {
  let depth = 0;
  let wrapped = true;
  for (let i = 0; i < trimmed.length - 1; i++) {
   if (trimmed[i] === '(') depth++;
   else if (trimmed[i] === ')') depth--;
   if (depth === 0) {
    wrapped = false;
    break;
   }
  }
  if (wrapped) return evaluateCondition(trimmed.slice(1, -1), row, params);
 }
 const orParts = splitLogicalOr(trimmed);
 if (orParts.length > 1) {
  return orParts.some(p => evaluateCondition(p, row, params));
 }
 const andParts = splitLogicalAnd(trimmed);
 if (andParts.length > 1) {
  let offset = 0;
  for (const part of andParts) {
   const placeholders = (part.match(/\?/g) ?? []).length;
   const slice = params.slice(offset, offset + placeholders);
   offset += placeholders;
   if (!evaluateCondition(part, row, slice)) return false;
  }
  return true;
 }

 let idx = 0;
 const reader: BoundReader = { next: () => params[idx++] };

 const isNullMatch = trimmed.match(/^([A-Za-z0-9_."'`]+)\s+IS\s+(NOT\s+)?NULL$/i);
 if (isNullMatch) {
  const col = stripIdentifier(isNullMatch[1]);
  const negated = Boolean(isNullMatch[2]);
  const val = row[col];
  return negated ? val !== null && val !== undefined : val === null || val === undefined;
 }

 const likeMatch = trimmed.match(/^([A-Za-z0-9_."'`]+)\s+LIKE\s+(.+)$/i);
 if (likeMatch) {
  const col = stripIdentifier(likeMatch[1]);
  const pat = parseValueToken(likeMatch[2], reader);
  return matchesLike(row[col], String(pat ?? ''));
 }

 const inMatch = trimmed.match(/^([A-Za-z0-9_."'`]+)\s+(NOT\s+)?IN\s*\(([\s\S]*)\)$/i);
 if (inMatch) {
  const col = stripIdentifier(inMatch[1]);
  const negated = Boolean(inMatch[2]);
  const items = splitTopLevel(inMatch[3]).map(tok => parseValueToken(tok, reader));
  const actual = row[col];
  const matched = items.some(item => actual === item);
  return negated ? !matched : matched;
 }

 const cmpMatch = trimmed.match(/^([A-Za-z0-9_."'`]+)\s*(=|!=|<>|<=|>=|<|>)\s*(.+)$/);
 if (!cmpMatch) {
  throw new Error(`Unsupported WHERE condition in InMemoryD1Database: ${trimmed}`);
 }
 const col = stripIdentifier(cmpMatch[1]);
 const op = cmpMatch[2];
 const expected = parseValueToken(cmpMatch[3], reader);
 const actual = row[col];
 switch (op) {
  case '=':
   return actual === expected;
  case '!=':
  case '<>':
   return actual !== expected;
  case '<':
   return (actual as number | string) < (expected as number | string);
  case '<=':
   return (actual as number | string) <= (expected as number | string);
  case '>':
   return (actual as number | string) > (expected as number | string);
  case '>=':
   return (actual as number | string) >= (expected as number | string);
  default:
   return false;
 }
}

function buildWhereMatcher(whereClause: string | undefined, params: unknown[]): {
 match: (row: Row) => boolean;
 consumed: number;
} {
 if (!whereClause) return { match: () => true, consumed: 0 };
 const placeholders = (whereClause.match(/\?/g) ?? []).length;
 const slice = params.slice(0, placeholders);
 return {
  consumed: placeholders,
  match: (row: Row) => {
   // Pre-split OR placeholders deterministically when used
   const orParts = splitLogicalOr(whereClause);
   if (orParts.length > 1) {
    let offset = 0;
    let matched = false;
    for (const part of orParts) {
     const c = (part.match(/\?/g) ?? []).length;
     const sub = slice.slice(offset, offset + c);
     offset += c;
     if (!matched && evaluateCondition(part, row, sub)) matched = true;
    }
    return matched;
   }
   return evaluateCondition(whereClause, row, slice);
  }
 };
}

function rowKey(table: string, row: Row): string {
 const schema = SCHEMAS[table];
 if (!schema) throw new Error(`Unknown table: ${table}`);
 return schema.primaryKey.map(col => JSON.stringify(row[col] ?? null)).join('|');
}

function assertUnique(table: string, rows: Map<string, Row>, candidate: Row, ignoreKey?: string): void {
 const schema = SCHEMAS[table];
 if (!schema) throw new Error(`Unknown table: ${table}`);
 const pk = rowKey(table, candidate);
 if (pk !== ignoreKey && rows.has(pk)) {
  throw new Error(`UNIQUE constraint failed: ${table}.${schema.primaryKey.join(', ')}`);
 }
 for (const col of schema.uniqueColumns ?? []) {
  const val = candidate[col];
  if (val === null || val === undefined) continue;
  for (const [k, existing] of rows.entries()) {
   if (k === ignoreKey) continue;
   if (existing[col] === val) {
    throw new Error(`UNIQUE constraint failed: ${table}.${col}`);
   }
  }
 }
}

class InMemoryD1Statement implements D1PreparedStatement {
 constructor(
  private db: InMemoryD1Database,
  private sql: string,
  private bindings: unknown[] = []
 ) {}

 bind(...values: unknown[]): D1PreparedStatement {
  return new InMemoryD1Statement(this.db, this.sql, values);
 }

 async first<T = unknown>(colName?: string): Promise<T | null> {
  const res = await this.all<Row>();
  if (res.results.length === 0) return null;
  const row = res.results[0];
  if (colName !== undefined) return (row[colName] as T) ?? null;
  return row as T;
 }

 async all<T = unknown>(): Promise<D1Result<T>> {
  return this.db.executeStatement<T>(this.sql, this.bindings);
 }

 async run(): Promise<D1Result<unknown>> {
  return this.db.executeStatement(this.sql, this.bindings);
 }

 get rawSql(): string {
  return this.sql;
 }

 get rawBindings(): unknown[] {
  return this.bindings;
 }
}

export class InMemoryD1Database implements D1Database {
 private tables = new Map<string, Map<string, Row>>();
 private lastRowId = 0;

 constructor() {
  for (const table of Object.keys(SCHEMAS)) {
   this.tables.set(table, new Map());
  }
 }

 prepare(query: string): D1PreparedStatement {
  return new InMemoryD1Statement(this, query);
 }

 async exec(query: string): Promise<{ count: number; duration: number }> {
  const start = Date.now();
  const statements = query
   .split(';')
   .map(s => s.replace(/--[^\n]*/g, '').trim())
   .filter(Boolean);
  for (const stmt of statements) {
   if (/^CREATE\s+(TABLE|INDEX)/i.test(stmt)) continue;
   this.executeStatement(stmt, []);
  }
  return { count: statements.length, duration: Date.now() - start };
 }

 async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
  const snapshot = new Map<string, Map<string, Row>>();
  for (const [table, rows] of this.tables.entries()) {
   const copy = new Map<string, Row>();
   for (const [k, v] of rows.entries()) copy.set(k, cloneRow(v));
   snapshot.set(table, copy);
  }
  const prevRowId = this.lastRowId;
  const results: D1Result<T>[] = [];
  try {
   for (const stmt of statements) {
    if (!(stmt instanceof InMemoryD1Statement)) {
     throw new Error('InMemoryD1Database.batch only accepts statements from this instance');
    }
    results.push(this.executeStatement<T>(stmt.rawSql, stmt.rawBindings));
   }
   return results;
  } catch (error) {
   this.tables = snapshot;
   this.lastRowId = prevRowId;
   throw error;
  }
 }

 executeStatement<T = unknown>(rawSql: string, bindings: unknown[]): D1Result<T> {
  const sql = rawSql.replace(/--[^\n]*/g, ' ').replace(/\s+/g, ' ').trim().replace(/;$/, '');
  const start = Date.now();

  if (/^SELECT\b/i.test(sql)) {
   return this.execSelect<T>(sql, bindings, start);
  }
  if (/^INSERT\b/i.test(sql)) {
   return this.execInsert<T>(sql, bindings, start);
  }
  if (/^UPDATE\b/i.test(sql)) {
   return this.execUpdate<T>(sql, bindings, start);
  }
  if (/^DELETE\b/i.test(sql)) {
   return this.execDelete<T>(sql, bindings, start);
  }
  throw new Error(`Unsupported SQL in InMemoryD1Database: ${sql}`);
 }

 private getTable(name: string): Map<string, Row> {
  const normalized = stripIdentifier(name).toLowerCase();
  const table = this.tables.get(normalized);
  if (!table) throw new Error(`no such table: ${normalized}`);
  return table;
 }

 private execSelect<T>(sql: string, bindings: unknown[], start: number): D1Result<T> {
  const match = sql.match(
   /^SELECT\s+(.+?)\s+FROM\s+([A-Za-z0-9_."'`]+)(?:\s+WHERE\s+(.+?))?(?:\s+ORDER\s+BY\s+(.+?))?(?:\s+LIMIT\s+(.+))?$/i
  );
  if (!match) throw new Error(`Unsupported SELECT syntax: ${sql}`);
  const [, selectExpr, tableName, whereClause, orderClause, limitExpr] = match;
  const table = this.getTable(tableName);
  const { match: whereMatch, consumed } = buildWhereMatcher(whereClause, bindings);
  let rows = [...table.values()].filter(whereMatch).map(cloneRow);

  if (orderClause) {
   const specs = splitTopLevel(orderClause).map(s => {
    const parts = s.trim().split(/\s+/);
    return { col: stripIdentifier(parts[0]), desc: /^DESC$/i.test(parts[1] ?? '') };
   });
   rows.sort((a, b) => {
    for (const spec of specs) {
     const av = a[spec.col];
     const bv = b[spec.col];
     if (av === bv) continue;
     if (av === null || av === undefined) return spec.desc ? 1 : -1;
     if (bv === null || bv === undefined) return spec.desc ? -1 : 1;
     const cmp = (av as number | string) < (bv as number | string) ? -1 : 1;
     return spec.desc ? -cmp : cmp;
    }
    return 0;
   });
  }

  let limitOffset = consumed;
  if (limitExpr) {
   const limitVal =
    limitExpr.trim() === '?' ? Number(bindings[limitOffset++]) : Number(limitExpr.trim());
   if (Number.isFinite(limitVal) && limitVal >= 0) {
    rows = rows.slice(0, Math.floor(limitVal));
   }
  }

  const trimmedSelect = selectExpr.trim();
  const countMatch = trimmedSelect.match(/^COUNT\(\s*\*\s*\)(?:\s+AS\s+([A-Za-z0-9_]+))?$/i);
  if (countMatch) {
   const alias = countMatch[1] ?? 'count';
   return {
    results: [{ [alias]: rows.length } as T],
    success: true,
    meta: { duration: Date.now() - start }
   };
  }

  if (trimmedSelect === '*') {
   return { results: rows as T[], success: true, meta: { duration: Date.now() - start } };
  }

  const cols = splitTopLevel(trimmedSelect).map(expr => {
   const aliasMatch = expr.match(/^(.+?)\s+AS\s+([A-Za-z0-9_]+)$/i);
   if (aliasMatch) {
    return { src: stripIdentifier(aliasMatch[1]), out: stripIdentifier(aliasMatch[2]) };
   }
   const name = stripIdentifier(expr);
   return { src: name, out: name };
  });

  const projected = rows.map(row => {
   const out: Row = {};
   for (const c of cols) out[c.out] = row[c.src] ?? null;
   return out as T;
  });

  return { results: projected, success: true, meta: { duration: Date.now() - start } };
 }

 private execInsert<T>(sql: string, bindings: unknown[], start: number): D1Result<T> {
  const condSelectMatch = sql.match(
   /^INSERT\s+INTO\s+([A-Za-z0-9_."'`]+)\s*\(([^)]+)\)\s*SELECT\s+(.+?)\s+WHERE\s*\(\s*SELECT\s+COUNT\(\*\)\s+FROM\s+([A-Za-z0-9_."'`]+)\s*\)\s*<\s*\?$/i
  );
  if (condSelectMatch) {
   const [, targetName, colsRaw, valsRaw, countTableName] = condSelectMatch;
   const normalizedTarget = stripIdentifier(targetName).toLowerCase();
   const normalizedCountTable = stripIdentifier(countTableName).toLowerCase();
   const targetTable = this.getTable(normalizedTarget);
   const countTable = this.getTable(normalizedCountTable);
   const cols = splitTopLevel(colsRaw).map(stripIdentifier);
   const vals = splitTopLevel(valsRaw);
   if (cols.length !== vals.length) {
    throw new Error(`Column count mismatch in INSERT SELECT: ${sql}`);
   }
   let idx = 0;
   const reader: BoundReader = { next: () => bindings[idx++] };
   const row: Row = {};
   for (let i = 0; i < cols.length; i++) {
    row[cols[i]] = parseValueToken(vals[i], reader);
   }
   const maxCount = Number(reader.next());
   if (countTable.size >= maxCount) {
    return { results: [], success: true, meta: { changes: 0, duration: Date.now() - start } };
   }
   const key = rowKey(normalizedTarget, row);
   assertUnique(normalizedTarget, targetTable, row);
   targetTable.set(key, row);
   this.lastRowId++;
   return { results: [], success: true, meta: { changes: 1, last_row_id: this.lastRowId, duration: Date.now() - start } };
  }
  const match = sql.match(
   /^INSERT(?:\s+OR\s+(REPLACE|IGNORE))?\s+INTO\s+([A-Za-z0-9_."'`]+)\s*\(([^)]+)\)\s*VALUES\s*\((.+?)\)(?:\s+ON\s+CONFLICT\s*\(([^)]+)\)\s*DO\s+UPDATE\s+SET\s+(.+))?$/i
  );
  if (!match) throw new Error(`Unsupported INSERT syntax: ${sql}`);
  const [, mode, tableName, colsRaw, valsRaw, , updateSetRaw] = match;
  const normalizedTable = stripIdentifier(tableName).toLowerCase();
  const table = this.getTable(normalizedTable);
  const cols = splitTopLevel(colsRaw).map(stripIdentifier);
  const vals = splitTopLevel(valsRaw);
  if (cols.length !== vals.length) {
   throw new Error(`Column count mismatch in INSERT: ${sql}`);
  }
  let idx = 0;
  const reader: BoundReader = { next: () => bindings[idx++] };
  const row: Row = {};
  for (let i = 0; i < cols.length; i++) {
   row[cols[i]] = parseValueToken(vals[i], reader);
  }
  const key = rowKey(normalizedTable, row);
  const existing = table.get(key);

  if (existing && updateSetRaw) {
   const updated = cloneRow(existing);
   for (const assignment of splitTopLevel(updateSetRaw)) {
    const eqIdx = assignment.indexOf('=');
    const col = stripIdentifier(assignment.slice(0, eqIdx));
    const expr = assignment.slice(eqIdx + 1).trim();
    const excludedMatch = expr.match(/^excluded\.([A-Za-z0-9_."'`]+)$/i);
    if (excludedMatch) {
     updated[col] = row[stripIdentifier(excludedMatch[1])];
    } else if (/^COALESCE\(/i.test(expr)) {
     const inner = expr.slice(expr.indexOf('(') + 1, expr.lastIndexOf(')'));
     const args = splitTopLevel(inner);
     let resolved: unknown = null;
     for (const a of args) {
      const ex = a.match(/^excluded\.([A-Za-z0-9_."'`]+)$/i);
      const val = ex
       ? row[stripIdentifier(ex[1])]
       : a in updated
         ? updated[a]
         : parseValueToken(a, reader);
      if (val !== null && val !== undefined) {
       resolved = val;
       break;
      }
     }
     updated[col] = resolved;
    } else {
     updated[col] = parseValueToken(expr, reader);
    }
   }
   assertUnique(normalizedTable, table, updated, key);
   table.set(key, updated);
   this.lastRowId++;
   return { results: [], success: true, meta: { changes: 1, last_row_id: this.lastRowId, duration: Date.now() - start } };
  }

  if (mode?.toUpperCase() === 'IGNORE' && existing) {
   return { results: [], success: true, meta: { changes: 0, duration: Date.now() - start } };
  }

  if (mode?.toUpperCase() === 'REPLACE') {
   // Remove any row conflicting on PK or unique columns.
   table.delete(key);
   for (const col of SCHEMAS[normalizedTable].uniqueColumns ?? []) {
    const val = row[col];
    if (val === null || val === undefined) continue;
    for (const [k, r] of table.entries()) {
     if (r[col] === val) table.delete(k);
    }
   }
  } else {
   assertUnique(normalizedTable, table, row);
  }

  table.set(key, row);
  this.lastRowId++;
  return { results: [], success: true, meta: { changes: 1, last_row_id: this.lastRowId, duration: Date.now() - start } };
 }

 private execUpdate<T>(sql: string, bindings: unknown[], start: number): D1Result<T> {
  const match = sql.match(/^UPDATE\s+([A-Za-z0-9_."'`]+)\s+SET\s+(.+?)(?:\s+WHERE\s+(.+))?$/i);
  if (!match) throw new Error(`Unsupported UPDATE syntax: ${sql}`);
  const [, tableName, setRaw, whereClause] = match;
  const normalizedTable = stripIdentifier(tableName).toLowerCase();
  const table = this.getTable(normalizedTable);
  const assignments = splitTopLevel(setRaw).map(part => {
   const eqIdx = part.indexOf('=');
   return { col: stripIdentifier(part.slice(0, eqIdx)), expr: part.slice(eqIdx + 1).trim() };
  });
  let setPlaceholderCount = 0;
  for (const a of assignments) setPlaceholderCount += (a.expr.match(/\?/g) ?? []).length;
  const setBindings = bindings.slice(0, setPlaceholderCount);
  const whereBindings = bindings.slice(setPlaceholderCount);
  const { match: whereMatch } = buildWhereMatcher(whereClause, whereBindings);

  let changes = 0;
  for (const [key, row] of [...table.entries()]) {
   if (!whereMatch(row)) continue;
   let idx = 0;
   const reader: BoundReader = { next: () => setBindings[idx++] };
   const updated = cloneRow(row);
   for (const a of assignments) {
    const plusMatch = a.expr.match(/^([A-Za-z0-9_."'`]+)\s*\+\s*(\?|\d+)$/);
    if (plusMatch) {
     const srcCol = stripIdentifier(plusMatch[1]);
     const inc = Number(parseValueToken(plusMatch[2], reader));
     updated[a.col] = Number(row[srcCol] ?? 0) + inc;
    } else {
     updated[a.col] = parseValueToken(a.expr, reader);
    }
   }
   assertUnique(normalizedTable, table, updated, key);
   const newKey = rowKey(normalizedTable, updated);
   if (newKey !== key) table.delete(key);
   table.set(newKey, updated);
   changes++;
  }
  return { results: [], success: true, meta: { changes, duration: Date.now() - start } };
 }

 private execDelete<T>(sql: string, bindings: unknown[], start: number): D1Result<T> {
  const match = sql.match(/^DELETE\s+FROM\s+([A-Za-z0-9_."'`]+)(?:\s+WHERE\s+(.+))?$/i);
  if (!match) throw new Error(`Unsupported DELETE syntax: ${sql}`);
  const [, tableName, whereClause] = match;
  const table = this.getTable(tableName);
  const { match: whereMatch } = buildWhereMatcher(whereClause, bindings);
  let changes = 0;
  for (const [key, row] of [...table.entries()]) {
   if (whereMatch(row)) {
    table.delete(key);
    changes++;
   }
  }
  return { results: [], success: true, meta: { changes, duration: Date.now() - start } };
 }
}
