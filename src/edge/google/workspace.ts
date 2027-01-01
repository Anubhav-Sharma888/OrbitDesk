import { AppError } from '../../shared/contracts.js';
import { asObject, googleGetJson, googleWriteJson, safeResourceId } from './http.js';

// ----- Google Tasks -----

export interface GoogleTaskListView {
 id: string;
 title: string;
 updated?: string;
}

export interface GoogleTaskView {
 id: string;
 title: string;
 notes?: string;
 status: 'needsAction' | 'completed';
 due?: string;
 updated?: string;
 webViewLink?: string;
}

function parseGoogleTask(raw: unknown): GoogleTaskView {
 const item = asObject(raw);
 if (typeof item.id !== 'string' || !item.id) {
  throw new AppError('INVALID_PROVIDER_RESPONSE', 'Google Tasks returned an invalid task');
 }
 return {
  id: item.id,
  title: typeof item.title === 'string' ? item.title : '(Untitled task)',
  ...(typeof item.notes === 'string' ? { notes: item.notes } : {}),
  status: item.status === 'completed' ? 'completed' : 'needsAction',
  ...(typeof item.due === 'string' ? { due: item.due } : {}),
  ...(typeof item.updated === 'string' ? { updated: item.updated } : {}),
  ...(typeof item.webViewLink === 'string' ? { webViewLink: item.webViewLink } : {})
 };
}

export async function listTaskListsAsync(options: {
 accessToken: string;
 maxResults?: number;
 fetchImpl?: typeof fetch;
}): Promise<GoogleTaskListView[]> {
 const maxResults = Math.max(1, Math.min(Math.floor(options.maxResults ?? 50), 100));
 const data = await googleGetJson(
  `https://tasks.googleapis.com/tasks/v1/users/@me/lists?maxResults=${maxResults}`,
  options.accessToken,
  'tasks.googleapis.com',
  options.fetchImpl
 );
 const items = Array.isArray(data.items) ? data.items : [];
 return items.map(raw => {
  const item = asObject(raw);
  if (typeof item.id !== 'string' || !item.id) {
   throw new AppError('INVALID_PROVIDER_RESPONSE', 'Google Tasks returned an invalid task list');
  }
  return {
   id: item.id,
   title: typeof item.title === 'string' ? item.title : item.id,
   ...(typeof item.updated === 'string' ? { updated: item.updated } : {})
  };
 });
}

export async function listTasksAsync(options: {
 accessToken: string;
 tasklistId?: string;
 showCompleted?: boolean;
 maxResults?: number;
 fetchImpl?: typeof fetch;
}): Promise<GoogleTaskView[]> {
 const listId = safeResourceId(options.tasklistId ?? '@default', 'tasklist', true);
 const maxResults = Math.max(1, Math.min(Math.floor(options.maxResults ?? 50), 100));
 const showCompleted = options.showCompleted === true;
 const params = new URLSearchParams({
  maxResults: String(maxResults),
  showCompleted: String(showCompleted),
  showHidden: String(showCompleted)
 });
 const data = await googleGetJson(
  `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(listId)}/tasks?${params.toString()}`,
  options.accessToken,
  'tasks.googleapis.com',
  options.fetchImpl
 );
 const items = Array.isArray(data.items) ? data.items : [];
 return items.map(parseGoogleTask);
}

export async function createGoogleTaskAsync(options: {
 accessToken: string;
 tasklistId?: string;
 title: string;
 notes?: string;
 due?: string;
 fetchImpl?: typeof fetch;
}): Promise<GoogleTaskView> {
 const listId = safeResourceId(options.tasklistId ?? '@default', 'tasklist', true);
 const title = options.title.trim();
 if (!title || title.length > 1024) {
  throw new AppError('INVALID_INPUT', 'Task title must be between 1 and 1024 characters');
 }
 const body: Record<string, unknown> = { title };
 if (options.notes !== undefined) body.notes = options.notes.slice(0, 8192);
 if (options.due !== undefined && options.due.trim()) body.due = options.due.trim();
 const data = await googleWriteJson(
  `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(listId)}/tasks`,
  'POST',
  options.accessToken,
  'tasks.googleapis.com',
  body,
  options.fetchImpl
 );
 return parseGoogleTask(data);
}

export async function completeGoogleTaskAsync(options: {
 accessToken: string;
 tasklistId?: string;
 taskId: string;
 fetchImpl?: typeof fetch;
}): Promise<GoogleTaskView> {
 const listId = safeResourceId(options.tasklistId ?? '@default', 'tasklist', true);
 const taskId = safeResourceId(options.taskId, 'task');
 const data = await googleWriteJson(
  `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(listId)}/tasks/${encodeURIComponent(taskId)}`,
  'PATCH',
  options.accessToken,
  'tasks.googleapis.com',
  { status: 'completed' },
  options.fetchImpl
 );
 return parseGoogleTask(data);
}

// ----- Google Drive (strictly read-only metadata/search) -----

export interface DriveFileMetadata {
 id: string;
 name: string;
 mimeType: string;
 modifiedTime?: string;
 webViewLink?: string;
 size?: string;
}

const DRIVE_FIELDS = 'id,name,mimeType,modifiedTime,webViewLink,size';

function parseDriveFile(raw: unknown): DriveFileMetadata {
 const item = asObject(raw);
 if (typeof item.id !== 'string' || !item.id || typeof item.name !== 'string') {
  throw new AppError('INVALID_PROVIDER_RESPONSE', 'Google Drive returned invalid file metadata');
 }
 return {
  id: item.id,
  name: item.name,
  mimeType: typeof item.mimeType === 'string' ? item.mimeType : 'application/octet-stream',
  ...(typeof item.modifiedTime === 'string' ? { modifiedTime: item.modifiedTime } : {}),
  ...(typeof item.webViewLink === 'string' ? { webViewLink: item.webViewLink } : {}),
  ...(typeof item.size === 'string' ? { size: item.size } : {})
 };
}

export async function searchDriveFilesAsync(options: {
 accessToken: string;
 q?: string;
 mimeType?: string;
 pageSize?: number;
 orderBy?: string;
 fetchImpl?: typeof fetch;
}): Promise<DriveFileMetadata[]> {
 const pageSize = Math.max(1, Math.min(Math.floor(options.pageSize ?? 20), 100));
 const clauses: string[] = ['trashed = false'];
 if (options.mimeType && options.mimeType.trim()) {
  const mime = options.mimeType.trim();
  if (!/^[-A-Za-z0-9.+/_]{1,200}$/.test(mime)) {
   throw new AppError('INVALID_INPUT', 'Invalid MIME type filter');
  }
  clauses.push(`mimeType = '${mime}'`);
 }
 if (options.q && options.q.trim()) {
  const rawQ = options.q.trim().slice(0, 1000);
  if (/[\r\n\0]/.test(rawQ)) throw new AppError('INVALID_INPUT', 'Invalid Drive search query');
  // Check balanced parentheses before embedding.
  let depth = 0;
  for (const ch of rawQ) {
   if (ch === '(') depth++;
   else if (ch === ')') {
    depth--;
    if (depth < 0) throw new AppError('INVALID_INPUT', 'Invalid Drive search query parentheses');
   }
  }
  if (depth !== 0) throw new AppError('INVALID_INPUT', 'Invalid Drive search query parentheses');
  const hasDriveOperator = /\b(?:contains|in|and|or|not)\b|[=<>]/i.test(rawQ);
  if (hasDriveOperator) {
   clauses.push(`(${rawQ})`);
  } else {
   const escaped = rawQ.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
   clauses.push(`name contains '${escaped}'`);
  }
 }
 const params = new URLSearchParams({
  q: clauses.join(' and '),
  pageSize: String(pageSize),
  fields: `files(${DRIVE_FIELDS})`
 });
 if (options.orderBy && options.orderBy.trim()) {
  const order = options.orderBy.trim();
  if (!/^[A-Za-z0-9_, ]{1,120}$/.test(order)) {
   throw new AppError('INVALID_INPUT', 'Invalid Drive orderBy clause');
  }
  params.set('orderBy', order);
 }
 const data = await googleGetJson(
  `https://www.googleapis.com/drive/v3/files?${params.toString()}`,
  options.accessToken,
  'www.googleapis.com',
  options.fetchImpl
 );
 const files = Array.isArray(data.files) ? data.files : [];
 return files.map(parseDriveFile);
}

export async function getDriveFileMetadataAsync(options: {
 accessToken: string;
 fileId: string;
 fetchImpl?: typeof fetch;
}): Promise<DriveFileMetadata> {
 const fileId = safeResourceId(options.fileId, 'Drive file');
 const data = await googleGetJson(
  `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=${DRIVE_FIELDS}`,
  options.accessToken,
  'www.googleapis.com',
  options.fetchImpl
 );
 return parseDriveFile(data);
}

// ----- Google Docs -----

export interface GoogleDocContent {
 documentId: string;
 title: string;
 text: string;
 truncated: boolean;
}

function extractParagraphText(paragraph: Record<string, unknown>): string {
 const elements = Array.isArray(paragraph.elements) ? paragraph.elements : [];
 const parts: string[] = [];
 for (const el of elements) {
  if (!el || typeof el !== 'object') continue;
  const run = (el as Record<string, unknown>).textRun;
  if (run && typeof run === 'object' && typeof (run as Record<string, unknown>).content === 'string') {
   parts.push((run as Record<string, unknown>).content as string);
  }
 }
 const joined = parts.join('').replace(/\n+$/, '');
 const style = paragraph.paragraphStyle as Record<string, unknown> | undefined;
 const named = typeof style?.namedStyleType === 'string' ? style.namedStyleType : '';
 const headingMatch = named.match(/^HEADING_([1-6])$/);
 if (headingMatch && joined.trim()) {
  return `${'#'.repeat(Number(headingMatch[1]))} ${joined.trim()}`;
 }
 return joined;
}

function flattenDocElements(content: unknown, maxChars: number): { text: string; truncated: boolean } {
 const lines: string[] = [];
 let length = 0;
 let truncated = false;

 const pushLine = (line: string): void => {
  if (truncated) return;
  const addition = lines.length > 0 ? `\n${line}` : line;
  if (length + addition.length > maxChars) {
   const remaining = maxChars - length;
   if (remaining > 0) lines.push(addition.slice(0, remaining).replace(/^\n/, ''));
   truncated = true;
   return;
  }
  lines.push(line);
  length += addition.length;
 };

 const visitList = (list: unknown): void => {
  if (!Array.isArray(list)) return;
  for (const item of list) {
   if (truncated || !item || typeof item !== 'object') break;
   const el = item as Record<string, unknown>;
   if (el.paragraph && typeof el.paragraph === 'object') {
    const line = extractParagraphText(el.paragraph as Record<string, unknown>);
    if (line.trim()) pushLine(line);
   } else if (el.table && typeof el.table === 'object') {
    const rows = Array.isArray((el.table as Record<string, unknown>).tableRows)
     ? ((el.table as Record<string, unknown>).tableRows as unknown[])
     : [];
    for (const rawRow of rows) {
     if (truncated || !rawRow || typeof rawRow !== 'object') break;
     const cells = Array.isArray((rawRow as Record<string, unknown>).tableCells)
      ? ((rawRow as Record<string, unknown>).tableCells as unknown[])
      : [];
     const cellTexts: string[] = [];
     for (const rawCell of cells) {
      if (!rawCell || typeof rawCell !== 'object') continue;
      const inner = flattenDocElements((rawCell as Record<string, unknown>).content, Math.max(0, maxChars - length));
      cellTexts.push(inner.text.replace(/\n+/g, ' ').trim());
     }
     if (cellTexts.some(Boolean)) pushLine(cellTexts.join(' | '));
    }
   }
  }
 };

 visitList(content);
 return { text: lines.join('\n'), truncated };
}

export async function getDocTextAsync(options: {
 accessToken: string;
 documentId: string;
 maxChars?: number;
 fetchImpl?: typeof fetch;
}): Promise<GoogleDocContent> {
 const documentId = safeResourceId(options.documentId, 'document');
 const maxChars = Math.max(100, Math.min(Math.floor(options.maxChars ?? 32000), 100000));
 const data = await googleGetJson(
  `https://docs.googleapis.com/v1/documents/${encodeURIComponent(documentId)}`,
  options.accessToken,
  'docs.googleapis.com',
  options.fetchImpl
 );
 const body = data.body && typeof data.body === 'object' ? (data.body as Record<string, unknown>) : {};
 const flattened = flattenDocElements(body.content, maxChars);
 return {
  documentId: typeof data.documentId === 'string' ? data.documentId : documentId,
  title: typeof data.title === 'string' ? data.title : '(Untitled document)',
  text: flattened.text,
  truncated: flattened.truncated
 };
}

export async function createDocAsync(options: {
 accessToken: string;
 title: string;
 bodyText?: string;
 fetchImpl?: typeof fetch;
}): Promise<{ documentId: string; title: string; documentUrl: string }> {
 const title = options.title.trim();
 if (!title || title.length > 500) {
  throw new AppError('INVALID_INPUT', 'Document title must be between 1 and 500 characters');
 }
 const created = await googleWriteJson(
  'https://docs.googleapis.com/v1/documents',
  'POST',
  options.accessToken,
  'docs.googleapis.com',
  { title },
  options.fetchImpl
 );
 const documentId = typeof created.documentId === 'string' ? created.documentId : '';
 if (!documentId) {
  throw new AppError('INVALID_PROVIDER_RESPONSE', 'Google Docs did not return a document ID');
 }
 if (options.bodyText && options.bodyText.length > 0) {
  await googleWriteJson(
   `https://docs.googleapis.com/v1/documents/${encodeURIComponent(documentId)}:batchUpdate`,
   'POST',
   options.accessToken,
   'docs.googleapis.com',
   {
    requests: [
     {
      insertText: {
       location: { index: 1 },
       text: options.bodyText.slice(0, 100000)
      }
     }
    ]
   },
   options.fetchImpl
  );
 }
 return {
  documentId,
  title: typeof created.title === 'string' ? created.title : title,
  documentUrl: `https://docs.google.com/document/d/${encodeURIComponent(documentId)}/edit`
 };
}

// ----- Google Sheets -----

export interface SheetValuesResult {
 spreadsheetId: string;
 range: string;
 values: string[][];
 truncated: boolean;
}

function validateSheetRange(range: string): string {
 const trimmed = String(range ?? '').trim();
 if (!trimmed || trimmed.length > 200 || /[\r\n\0]/.test(trimmed)) {
  throw new AppError('INVALID_INPUT', 'Provide a valid A1 sheet range');
 }
 return trimmed;
}

export async function getSheetValuesAsync(options: {
 accessToken: string;
 spreadsheetId: string;
 range: string;
 maxRows?: number;
 maxCols?: number;
 fetchImpl?: typeof fetch;
}): Promise<SheetValuesResult> {
 const spreadsheetId = safeResourceId(options.spreadsheetId, 'spreadsheet');
 const range = validateSheetRange(options.range);
 const maxRows = Math.max(1, Math.min(Math.floor(options.maxRows ?? 200), 1000));
 const maxCols = Math.max(1, Math.min(Math.floor(options.maxCols ?? 50), 200));
 const data = await googleGetJson(
  `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}`,
  options.accessToken,
  'sheets.googleapis.com',
  options.fetchImpl
 );
 const rawRows = Array.isArray(data.values) ? data.values : [];
 let truncated = rawRows.length > maxRows;
 const values = rawRows.slice(0, maxRows).map(rawRow => {
  if (!Array.isArray(rawRow)) return [];
  if (rawRow.length > maxCols) truncated = true;
  return rawRow.slice(0, maxCols).map(cell => (cell === null || cell === undefined ? '' : String(cell)));
 });
 return {
  spreadsheetId,
  range: typeof data.range === 'string' ? data.range : range,
  values,
  truncated
 };
}

export async function appendSheetRowAsync(options: {
 accessToken: string;
 spreadsheetId: string;
 range: string;
 values: (string | number | boolean | null)[];
 forbiddenSpreadsheetIds?: string[];
 fetchImpl?: typeof fetch;
}): Promise<{ spreadsheetId: string; updatedRange?: string; updatedRows: number }> {
 const spreadsheetId = safeResourceId(options.spreadsheetId, 'spreadsheet');
 const forbidden = (options.forbiddenSpreadsheetIds ?? [])
  .map(id => String(id ?? '').trim())
  .filter(Boolean);
 if (forbidden.includes(spreadsheetId)) {
  throw new AppError(
   'FORBIDDEN_SPREADSHEET',
   'Modifying WorkEnvoy internal storage spreadsheet is not allowed'
  );
 }
 const range = validateSheetRange(options.range);
 if (!Array.isArray(options.values) || options.values.length === 0 || options.values.length > 200) {
  throw new AppError('INVALID_INPUT', 'Provide between 1 and 200 cell values to append');
 }
 // Use valueInputOption=RAW so untrusted strings can never be evaluated as formulas.
 const params = new URLSearchParams({
  valueInputOption: 'RAW',
  insertDataOption: 'INSERT_ROWS'
 });
 const data = await googleWriteJson(
  `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}:append?${params.toString()}`,
  'POST',
  options.accessToken,
  'sheets.googleapis.com',
  { values: [options.values] },
  options.fetchImpl
 );
 const updates = data.updates && typeof data.updates === 'object' ? (data.updates as Record<string, unknown>) : {};
 return {
  spreadsheetId,
  ...(typeof updates.updatedRange === 'string' ? { updatedRange: updates.updatedRange } : {}),
  updatedRows: typeof updates.updatedRows === 'number' ? updates.updatedRows : 1
 };
}

// ----- Google Contacts (strictly read-only People API) -----

export interface ContactSummary {
 resourceName: string;
 name: string;
 emails: string[];
 phones: string[];
 organizations: string[];
}

function parsePerson(raw: unknown): ContactSummary {
 const person = asObject(raw);
 const names = Array.isArray(person.names) ? person.names : [];
 const primaryName = names
  .map(n => (n && typeof n === 'object' ? (n as Record<string, unknown>) : null))
  .find(n => typeof n?.displayName === 'string' && n.displayName);
 const emails = (Array.isArray(person.emailAddresses) ? person.emailAddresses : [])
  .map(e => (e && typeof e === 'object' ? (e as Record<string, unknown>).value : null))
  .filter((v): v is string => typeof v === 'string' && v.length > 0);
 const phones = (Array.isArray(person.phoneNumbers) ? person.phoneNumbers : [])
  .map(p => (p && typeof p === 'object' ? (p as Record<string, unknown>).value : null))
  .filter((v): v is string => typeof v === 'string' && v.length > 0);
 const organizations = (Array.isArray(person.organizations) ? person.organizations : [])
  .map(o => {
   if (!o || typeof o !== 'object') return '';
   const org = o as Record<string, unknown>;
   const orgName = typeof org.name === 'string' ? org.name : '';
   const title = typeof org.title === 'string' ? org.title : '';
   return [orgName, title].filter(Boolean).join(' — ');
  })
  .filter(Boolean);
 return {
  resourceName: typeof person.resourceName === 'string' ? person.resourceName : '',
  name: typeof primaryName?.displayName === 'string' ? primaryName.displayName : emails[0] ?? '(Unnamed)',
  emails,
  phones,
  organizations
 };
}

export async function searchContactsAsync(options: {
 accessToken: string;
 query?: string;
 pageSize?: number;
 fetchImpl?: typeof fetch;
}): Promise<ContactSummary[]> {
 const pageSize = Math.max(1, Math.min(Math.floor(options.pageSize ?? 20), 50));
 const query = (options.query ?? '').trim();
 if (query) {
  const params = new URLSearchParams({
   query: query.slice(0, 200),
   readMask: 'names,emailAddresses,phoneNumbers,organizations',
   pageSize: String(pageSize)
  });
  const data = await googleGetJson(
   `https://people.googleapis.com/v1/people:searchContacts?${params.toString()}`,
   options.accessToken,
   'people.googleapis.com',
   options.fetchImpl
  );
  const results = Array.isArray(data.results) ? data.results : [];
  return results
   .map(r => (r && typeof r === 'object' ? (r as Record<string, unknown>).person : null))
   .filter(Boolean)
   .map(parsePerson);
 }
 const params = new URLSearchParams({
  personFields: 'names,emailAddresses,phoneNumbers,organizations',
  pageSize: String(pageSize)
 });
 const data = await googleGetJson(
  `https://people.googleapis.com/v1/people/me/connections?${params.toString()}`,
  options.accessToken,
  'people.googleapis.com',
  options.fetchImpl
 );
 const connections = Array.isArray(data.connections) ? data.connections : [];
 return connections.map(parsePerson);
}

// ----- Google Slides (strictly read-only) -----

export interface SlideTextEntry {
 index: number;
 objectId: string;
 text: string;
 speakerNotes?: string;
}

export interface GoogleSlidesContent {
 presentationId: string;
 title: string;
 slides: SlideTextEntry[];
 text: string;
 truncated: boolean;
}

function extractTextFromShape(textObj: unknown): string {
 if (!textObj || typeof textObj !== 'object') return '';
 const elements = Array.isArray((textObj as Record<string, unknown>).textElements)
  ? ((textObj as Record<string, unknown>).textElements as unknown[])
  : [];
 const parts: string[] = [];
 for (const el of elements) {
  if (!el || typeof el !== 'object') continue;
  const run = (el as Record<string, unknown>).textRun;
  if (run && typeof run === 'object' && typeof (run as Record<string, unknown>).content === 'string') {
   parts.push((run as Record<string, unknown>).content as string);
  }
 }
 return parts.join('').replace(/\n+$/, '').trim();
}

function extractSlideElementsText(pageElements: unknown): string[] {
 if (!Array.isArray(pageElements)) return [];
 const lines: string[] = [];
 for (const raw of pageElements) {
  if (!raw || typeof raw !== 'object') continue;
  const el = raw as Record<string, unknown>;
  if (el.shape && typeof el.shape === 'object') {
   const txt = extractTextFromShape((el.shape as Record<string, unknown>).text);
   if (txt) lines.push(txt);
  } else if (el.table && typeof el.table === 'object') {
   const rows = Array.isArray((el.table as Record<string, unknown>).tableRows)
    ? ((el.table as Record<string, unknown>).tableRows as unknown[])
    : [];
   for (const rawRow of rows) {
    if (!rawRow || typeof rawRow !== 'object') continue;
    const cells = Array.isArray((rawRow as Record<string, unknown>).tableCells)
     ? ((rawRow as Record<string, unknown>).tableCells as unknown[])
     : [];
    const cellTexts = cells
     .map(c => (c && typeof c === 'object' ? extractTextFromShape((c as Record<string, unknown>).text) : ''))
     .filter(Boolean);
    if (cellTexts.length > 0) lines.push(cellTexts.join(' | '));
   }
  }
 }
 return lines;
}

export async function getSlidesTextAsync(options: {
 accessToken: string;
 presentationId: string;
 maxChars?: number;
 fetchImpl?: typeof fetch;
}): Promise<GoogleSlidesContent> {
 const presentationId = safeResourceId(options.presentationId, 'presentation');
 const maxChars = Math.max(100, Math.min(Math.floor(options.maxChars ?? 32000), 100000));
 const data = await googleGetJson(
  `https://slides.googleapis.com/v1/presentations/${encodeURIComponent(presentationId)}`,
  options.accessToken,
  'slides.googleapis.com',
  options.fetchImpl
 );
 const rawSlides = Array.isArray(data.slides) ? data.slides : [];
 const slides: SlideTextEntry[] = [];
 const combinedLines: string[] = [];
 let totalChars = 0;
 let truncated = false;

 for (let i = 0; i < rawSlides.length; i++) {
  if (truncated) break;
  const raw = rawSlides[i];
  if (!raw || typeof raw !== 'object') continue;
  const slide = raw as Record<string, unknown>;
  const objectId = typeof slide.objectId === 'string' ? slide.objectId : `slide-${i + 1}`;
  const slideText = extractSlideElementsText(slide.pageElements).join('\n');

  let speakerNotes = '';
  const notesPage =
   slide.slideProperties && typeof slide.slideProperties === 'object'
    ? ((slide.slideProperties as Record<string, unknown>).notesPage as Record<string, unknown> | undefined)
    : undefined;
  if (notesPage) {
   const notesId =
    notesPage.notesProperties && typeof notesPage.notesProperties === 'object'
     ? (notesPage.notesProperties as Record<string, unknown>).speakerNotesObjectId
     : undefined;
   const notesElements = Array.isArray(notesPage.pageElements) ? notesPage.pageElements : [];
   if (typeof notesId === 'string' && notesId) {
    const matched = notesElements.find(
     e => e && typeof e === 'object' && (e as Record<string, unknown>).objectId === notesId
    );
    if (matched && typeof matched === 'object') {
     speakerNotes = extractTextFromShape(
      ((matched as Record<string, unknown>).shape as Record<string, unknown> | undefined)?.text
     );
    }
   } else {
    speakerNotes = extractSlideElementsText(notesElements).join('\n');
   }
  }

  slides.push({
   index: i + 1,
   objectId,
   text: slideText,
   ...(speakerNotes ? { speakerNotes } : {})
  });

  const block = `--- Slide ${i + 1} ---\n${slideText}${speakerNotes ? `\n[Notes] ${speakerNotes}` : ''}`;
  if (totalChars + block.length > maxChars) {
   const remaining = maxChars - totalChars;
   if (remaining > 0) combinedLines.push(block.slice(0, remaining));
   truncated = true;
  } else {
   combinedLines.push(block);
   totalChars += block.length + 1;
  }
 }

 return {
  presentationId: typeof data.presentationId === 'string' ? data.presentationId : presentationId,
  title: typeof data.title === 'string' ? data.title : '(Untitled presentation)',
  slides,
  text: combinedLines.join('\n\n'),
  truncated
 };
}
