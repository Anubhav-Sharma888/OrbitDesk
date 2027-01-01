import { describe, expect, it } from 'vitest';
import { GOOGLE_SCOPES, scopesFor } from '../../src/accounts/oauth.js';
import { outboundUrlAllowed } from '../../src/app/runtime.js';
import {
 appendSheetRowAsync,
 completeGoogleTaskAsync,
 createDocAsync,
 createGoogleTaskAsync,
 edgeOutboundUrlAllowed,
 getDocTextAsync,
 getDriveFileMetadataAsync,
 getSheetValuesAsync,
 getSlidesTextAsync,
 listTaskListsAsync,
 listTasksAsync,
 searchContactsAsync,
 searchDriveFilesAsync
} from '../../src/edge/google-async.js';
import { AppError, type Capability } from '../../src/shared/contracts.js';

const fixtureToken = ['fixture', 'ws', 'bearer', 'token', '551'].join('-');

const EXPECTED_SCOPES: Record<Capability, string> = {
 'mail.read': 'https://www.googleapis.com/auth/gmail.readonly',
 'mail.send': 'https://www.googleapis.com/auth/gmail.compose',
 'calendar.list': 'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
 'calendar.read': 'https://www.googleapis.com/auth/calendar.events.readonly',
 'calendar.write': 'https://www.googleapis.com/auth/calendar.events',
 'classroom.read': 'https://www.googleapis.com/auth/classroom.coursework.me.readonly',
 'tasks.read': 'https://www.googleapis.com/auth/tasks.readonly',
 'tasks.write': 'https://www.googleapis.com/auth/tasks',
 'drive.read': 'https://www.googleapis.com/auth/drive.readonly',
 'docs.read': 'https://www.googleapis.com/auth/documents.readonly',
 'docs.write': 'https://www.googleapis.com/auth/documents',
 'sheets.read': 'https://www.googleapis.com/auth/spreadsheets.readonly',
 'sheets.write': 'https://www.googleapis.com/auth/spreadsheets',
 'contacts.read': 'https://www.googleapis.com/auth/contacts.readonly',
 'slides.read': 'https://www.googleapis.com/auth/presentations.readonly'
};

describe('Workspace capabilities, scopes, and host allowlists', () => {
 it('maps all 15 capabilities to exact least-privilege Google OAuth scopes and preserves classroom companion', () => {
  expect(GOOGLE_SCOPES).toEqual(EXPECTED_SCOPES);
  const allCaps = Object.keys(EXPECTED_SCOPES) as Capability[];
  const scopes = scopesFor(allCaps);
  for (const cap of allCaps) {
   expect(scopes).toContain(EXPECTED_SCOPES[cap]);
  }
  expect(scopes).toContain('https://www.googleapis.com/auth/classroom.courses.readonly');
  expect(scopes).toContain('openid');
  expect(scopes).toContain('https://www.googleapis.com/auth/userinfo.email');
 });

 it('allows all 5 new portless HTTPS hosts in both runtime and edge allowlists and rejects unsafe variants', () => {
  const newHosts = [
   'tasks.googleapis.com',
   'docs.googleapis.com',
   'sheets.googleapis.com',
   'slides.googleapis.com',
   'people.googleapis.com'
  ];
  for (const host of newHosts) {
   expect(outboundUrlAllowed(`https://${host}/v1/test`)).toBe(true);
   expect(edgeOutboundUrlAllowed(`https://${host}/v1/test`)).toBe(true);

   expect(outboundUrlAllowed(`http://${host}/v1/test`)).toBe(false);
   expect(edgeOutboundUrlAllowed(`http://${host}/v1/test`)).toBe(false);

   expect(outboundUrlAllowed(`https://${host}:443/v1/test`)).toBe(false);
   expect(edgeOutboundUrlAllowed(`https://${host}:443/v1/test`)).toBe(false);

   expect(outboundUrlAllowed(`https://${host}.evil.test/v1/test`)).toBe(false);
   expect(edgeOutboundUrlAllowed(`https://${host}.evil.test/v1/test`)).toBe(false);
  }
  // Drive v3 stays on www.googleapis.com
  expect(outboundUrlAllowed('https://www.googleapis.com/drive/v3/files')).toBe(true);
  expect(edgeOutboundUrlAllowed('https://www.googleapis.com/drive/v3/files')).toBe(true);
 });
});

describe('Google Tasks async helpers', () => {
 it('lists tasklists, lists tasks, creates a task, and completes a task with manual redirects', async () => {
  const seen: { url: string; method: string; body?: string; redirect?: string }[] = [];
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
   const url = String(input);
   const method = init?.method ?? 'GET';
   seen.push({ url, method, body: init?.body ? String(init.body) : undefined, redirect: init?.redirect });
   if (url.includes('/users/@me/lists')) {
    return new Response(JSON.stringify({ items: [{ id: 'list-1', title: 'Study' }] }), { status: 200 });
   }
   if (method === 'GET') {
    return new Response(
     JSON.stringify({ items: [{ id: 't1', title: 'Read ch 4', status: 'needsAction' }] }),
     { status: 200 }
    );
   }
   if (method === 'POST') {
    return new Response(
     JSON.stringify({ id: 't2', title: 'Submit lab', status: 'needsAction', notes: 'PDF' }),
     { status: 200 }
    );
   }
   return new Response(
    JSON.stringify({ id: 't2', title: 'Submit lab', status: 'completed' }),
    { status: 200 }
   );
  }) as typeof fetch;

  const lists = await listTaskListsAsync({ accessToken: fixtureToken, fetchImpl: mockFetch });
  expect(lists).toEqual([{ id: 'list-1', title: 'Study' }]);

  const tasks = await listTasksAsync({ accessToken: fixtureToken, tasklistId: 'list-1', fetchImpl: mockFetch });
  expect(tasks[0]).toMatchObject({ id: 't1', status: 'needsAction' });

  const created = await createGoogleTaskAsync({
   accessToken: fixtureToken,
   tasklistId: '@default',
   title: 'Submit lab',
   notes: 'PDF',
   fetchImpl: mockFetch
  });
  expect(created.id).toBe('t2');

  const done = await completeGoogleTaskAsync({
   accessToken: fixtureToken,
   tasklistId: 'list-1',
   taskId: 't2',
   fetchImpl: mockFetch
  });
  expect(done.status).toBe('completed');
  expect(seen.every(s => s.redirect === 'manual')).toBe(true);
  expect(JSON.parse(seen[3].body!)).toEqual({ status: 'completed' });

  await expect(
   completeGoogleTaskAsync({ accessToken: fixtureToken, taskId: '../evil', fetchImpl: mockFetch })
  ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
 });
});

describe('Google Drive read-only helpers', () => {
 it('searches files and fetches metadata using GET only with MIME validation', async () => {
  const seen: { url: string; method: string }[] = [];
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
   const url = String(input);
   seen.push({ url, method: init?.method ?? 'GET' });
   if (url.includes('/files/file-1')) {
    return new Response(
     JSON.stringify({
      id: 'file-1',
      name: 'Syllabus.pdf',
      mimeType: 'application/pdf',
      modifiedTime: '2026-12-01T00:00:00Z',
      webViewLink: 'https://drive.google.com/file/d/file-1/view',
      size: '4096'
     }),
     { status: 200 }
    );
   }
   return new Response(
    JSON.stringify({
     files: [{ id: 'file-1', name: 'Syllabus.pdf', mimeType: 'application/pdf' }]
    }),
    { status: 200 }
   );
  }) as typeof fetch;

  const files = await searchDriveFilesAsync({
   accessToken: fixtureToken,
   q: "name contains 'Syllabus'",
   mimeType: 'application/pdf',
   orderBy: 'modifiedTime desc',
   fetchImpl: mockFetch
  });
  expect(files).toHaveLength(1);
  expect(seen[0].url).toContain('trashed+%3D+false');
  expect(seen[0].url).toContain('fields=files');

  const meta = await getDriveFileMetadataAsync({
   accessToken: fixtureToken,
   fileId: 'file-1',
   fetchImpl: mockFetch
  });
  expect(meta.name).toBe('Syllabus.pdf');
  expect(seen.every(s => s.method === 'GET')).toBe(true);

  await expect(
   searchDriveFilesAsync({
    accessToken: fixtureToken,
    mimeType: "application/pdf' or '1'='1",
    fetchImpl: mockFetch
   })
  ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

  // Plain-text query wraps safely as name contains '...'.
  let lastUrl = '';
  const plainMock = (async (input: string | URL | Request) => {
   lastUrl = String(input);
   return new Response(JSON.stringify({ files: [] }), { status: 200 });
  }) as typeof fetch;
  await searchDriveFilesAsync({
   accessToken: fixtureToken,
   q: "O'Reilly syllabus",
   fetchImpl: plainMock
  });
  expect(new URL(lastUrl).searchParams.get('q')).toContain("name contains 'O\\'Reilly syllabus'");

  await expect(
   searchDriveFilesAsync({
    accessToken: fixtureToken,
    q: "(unbalanced",
    fetchImpl: plainMock
   })
  ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
 });
});

describe('Google Docs helpers', () => {
 it('flattens headings and tables cleanly and respects truncation bounds', async () => {
  const mockFetch = (async () =>
   new Response(
    JSON.stringify({
     documentId: 'doc-1',
     title: 'Course Notes',
     body: {
      content: [
       {
        paragraph: {
         paragraphStyle: { namedStyleType: 'HEADING_1' },
         elements: [{ textRun: { content: 'Week 5\n' } }]
        }
       },
       {
        paragraph: {
         elements: [{ textRun: { content: 'Review graph algorithms.\n' } }]
        }
       },
       {
        table: {
         tableRows: [
          {
           tableCells: [
            { content: [{ paragraph: { elements: [{ textRun: { content: 'Topic\n' } }] } }] },
            { content: [{ paragraph: { elements: [{ textRun: { content: 'Due\n' } }] } }] }
           ]
          },
          {
           tableCells: [
            { content: [{ paragraph: { elements: [{ textRun: { content: 'Dijkstra\n' } }] } }] },
            { content: [{ paragraph: { elements: [{ textRun: { content: 'Friday\n' } }] } }] }
           ]
          }
         ]
        }
       }
      ]
     }
    }),
    { status: 200 }
   )) as typeof fetch;

  const doc = await getDocTextAsync({ accessToken: fixtureToken, documentId: 'doc-1', fetchImpl: mockFetch });
  expect(doc.title).toBe('Course Notes');
  expect(doc.text).toBe('# Week 5\nReview graph algorithms.\nTopic | Due\nDijkstra | Friday');
  expect(doc.truncated).toBe(false);
 });

 it('creates a document and populates initial body text via batchUpdate', async () => {
  const seen: { url: string; method: string; body: unknown }[] = [];
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
   const url = String(input);
   seen.push({ url, method: init?.method ?? 'GET', body: JSON.parse(String(init?.body ?? '{}')) });
   if (url.endsWith(':batchUpdate')) {
    return new Response(JSON.stringify({ documentId: 'doc-new' }), { status: 200 });
   }
   return new Response(JSON.stringify({ documentId: 'doc-new', title: 'Draft Memo' }), { status: 200 });
  }) as typeof fetch;

  const created = await createDocAsync({
   accessToken: fixtureToken,
   title: 'Draft Memo',
   bodyText: 'Hello team!',
   fetchImpl: mockFetch
  });
  expect(created.documentId).toBe('doc-new');
  expect(created.documentUrl).toBe('https://docs.google.com/document/d/doc-new/edit');
  expect(seen).toHaveLength(2);
  expect(seen[1].url).toContain('doc-new:batchUpdate');
 });
});

describe('Google Sheets helpers and internal storage protection', () => {
 it('reads bounded sheet values and appends rows with valueInputOption=RAW', async () => {
  const seen: { url: string; method: string; body?: string }[] = [];
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
   const url = String(input);
   const method = init?.method ?? 'GET';
   seen.push({ url, method, body: init?.body ? String(init.body) : undefined });
   if (method === 'GET') {
    return new Response(
     JSON.stringify({
      range: 'Sheet1!A1:C3',
      values: [
       ['A1', 'B1', 'C1'],
       ['A2', 'B2', 'C2'],
       ['A3', 'B3', 'C3']
      ]
     }),
     { status: 200 }
    );
   }
   return new Response(
    JSON.stringify({ updates: { updatedRange: 'Sheet1!A4:B4', updatedRows: 1 } }),
    { status: 200 }
   );
  }) as typeof fetch;

  const read = await getSheetValuesAsync({
   accessToken: fixtureToken,
   spreadsheetId: 'sheet-user-1',
   range: 'Sheet1!A1:C3',
   maxRows: 2,
   maxCols: 2,
   fetchImpl: mockFetch
  });
  expect(read.truncated).toBe(true);
  expect(read.values).toEqual([
   ['A1', 'B1'],
   ['A2', 'B2']
  ]);

  const appended = await appendSheetRowAsync({
   accessToken: fixtureToken,
   spreadsheetId: 'sheet-user-1',
   range: 'Sheet1!A:B',
   values: ['=1+1', 'safe'],
   forbiddenSpreadsheetIds: ['workenvoy-internal-db'],
   fetchImpl: mockFetch
  });
  expect(appended.updatedRows).toBe(1);
  expect(seen[1].url).toContain('valueInputOption=RAW');
  expect(seen[1].url).toContain('insertDataOption=INSERT_ROWS');
 });

 it('blocks appending to WorkEnvoy internal storage spreadsheet with FORBIDDEN_SPREADSHEET before network call', async () => {
  let called = 0;
  const mockFetch = (async () => {
   called++;
   return new Response('{}', { status: 200 });
  }) as typeof fetch;

  await expect(
   appendSheetRowAsync({
    accessToken: fixtureToken,
    spreadsheetId: 'workenvoy-internal-db',
    range: 'Records!A:E',
    values: ['tamper'],
    forbiddenSpreadsheetIds: ['workenvoy-internal-db'],
    fetchImpl: mockFetch
   })
  ).rejects.toMatchObject({ code: 'FORBIDDEN_SPREADSHEET' });
  expect(called).toBe(0);
 });
});

describe('Google Contacts and Slides read-only helpers', () => {
 it('uses searchContacts for non-empty query and connections fallback when empty (GET only)', async () => {
  const seen: { url: string; method: string }[] = [];
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
   const url = String(input);
   seen.push({ url, method: init?.method ?? 'GET' });
   const person = {
    resourceName: 'people/c1',
    names: [{ displayName: 'Dr. Sharma' }],
    emailAddresses: [{ value: 'sharma@bmu.edu' }],
    phoneNumbers: [{ value: '+91-555-0100' }],
    organizations: [{ name: 'BMU', title: 'Professor' }]
   };
   if (url.includes(':searchContacts')) {
    return new Response(JSON.stringify({ results: [{ person }] }), { status: 200 });
   }
   return new Response(JSON.stringify({ connections: [person] }), { status: 200 });
  }) as typeof fetch;

  const found = await searchContactsAsync({
   accessToken: fixtureToken,
   query: 'Sharma',
   fetchImpl: mockFetch
  });
  expect(found).toEqual([
   {
    resourceName: 'people/c1',
    name: 'Dr. Sharma',
    emails: ['sharma@bmu.edu'],
    phones: ['+91-555-0100'],
    organizations: ['BMU — Professor']
   }
  ]);

  const listed = await searchContactsAsync({ accessToken: fixtureToken, query: '   ', fetchImpl: mockFetch });
  expect(listed).toHaveLength(1);
  expect(seen[0].url).toContain('people:searchContacts');
  expect(seen[1].url).toContain('people/me/connections');
  expect(seen.every(s => s.method === 'GET')).toBe(true);
 });

 it('extracts Slides text, tables, and speaker notes read-only', async () => {
  let method = '';
  const mockFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
   method = init?.method ?? 'GET';
   return new Response(
    JSON.stringify({
     presentationId: 'pres-1',
     title: 'Capstone Deck',
     slides: [
      {
       objectId: 's1',
       pageElements: [
        { shape: { text: { textElements: [{ textRun: { content: 'WorkEnvoy Pitch\n' } }] } } },
        {
         table: {
          tableRows: [
           {
            tableCells: [
             { text: { textElements: [{ textRun: { content: 'Metric\n' } }] } },
             { text: { textElements: [{ textRun: { content: 'Latency\n' } }] } }
            ]
           }
          ]
         }
        }
       ],
       slideProperties: {
        notesPage: {
         notesProperties: { speakerNotesObjectId: 'notes-1' },
         pageElements: [
          {
           objectId: 'notes-1',
           shape: { text: { textElements: [{ textRun: { content: 'Mention zero cost.\n' } }] } }
          }
         ]
        }
       }
      }
     ]
    }),
    { status: 200 }
   );
  }) as typeof fetch;

  const deck = await getSlidesTextAsync({
   accessToken: fixtureToken,
   presentationId: 'pres-1',
   fetchImpl: mockFetch
  });
  expect(method).toBe('GET');
  expect(deck.title).toBe('Capstone Deck');
  expect(deck.slides).toEqual([
   {
    index: 1,
    objectId: 's1',
    text: 'WorkEnvoy Pitch\nMetric | Latency',
    speakerNotes: 'Mention zero cost.'
   }
  ]);
  expect(deck.text).toContain('[Notes] Mention zero cost.');
 });

 it('never leaks bearer tokens in upstream error responses', async () => {
  const mockFetch = (async () =>
   new Response(JSON.stringify({ error: { message: `Invalid token ${fixtureToken}` } }), {
    status: 500
   })) as typeof fetch;

  try {
   await listTaskListsAsync({ accessToken: fixtureToken, fetchImpl: mockFetch });
   throw new Error('Expected AppError');
  } catch (error) {
   expect(error).toBeInstanceOf(AppError);
   const appErr = error as AppError;
   expect(appErr.code).toBe('PROVIDER_UNAVAILABLE');
   expect(appErr.message).not.toContain(fixtureToken);
  }
 });
});
