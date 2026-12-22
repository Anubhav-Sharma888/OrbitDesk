import { describe, expect, it } from 'vitest';
import {
 MAX_MULTIMODAL_BYTES,
 MAX_RAW_ATTACHMENT_BYTES,
 MAX_TEXT_ATTACHMENT_CHARS,
 decodeAttachmentPayload,
 extractAttachmentManifest
} from '../../src/edge/attachments.js';
import { base64UrlEncode } from '../../src/edge/d1-store.js';
import {
 callGeminiAsync,
 callUniversalAiSingleKeyAsync,
 createGmailDraftAsync,
 deleteGmailDraftAsync,
 getGmailDraftAsync,
 listGmailMessagesLiveAsync,
 readGmailAttachmentAsync,
 readGmailMessageLiveAsync
} from '../../src/edge/google-async.js';
import { AppError } from '../../src/shared/contracts.js';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');
const fixtureToken = ['fixture', 'gmail', 'live', 'token', '202'].join('-');
const fixtureAiKey = ['fixture', 'ai', 'key', '202'].join('-');

function toBase64UrlUtf8(input: string): string {
 return base64UrlEncode(textEncoder.encode(input));
}

function crc32(bytes: Uint8Array): number {
 let crc = 0xffffffff;
 for (let i = 0; i < bytes.length; i++) {
  crc ^= bytes[i];
  for (let bit = 0; bit < 8; bit++) {
   const mask = -(crc & 1);
   crc = (crc >>> 1) ^ (0xedb88320 & mask);
  }
 }
 return (crc ^ 0xffffffff) >>> 0;
}

async function deflateRaw(bytes: Uint8Array): Promise<Uint8Array> {
 const cs = new CompressionStream('deflate-raw');
 const stream = new ReadableStream<Uint8Array>({
  start(controller) {
   controller.enqueue(bytes);
   controller.close();
  }
 });
 const reader = stream.pipeThrough(cs as unknown as TransformStream<Uint8Array, Uint8Array>).getReader();
 const chunks: Uint8Array[] = [];
 let total = 0;
 while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  chunks.push(value);
  total += value.byteLength;
 }
 const out = new Uint8Array(total);
 let offset = 0;
 for (const chunk of chunks) {
  out.set(chunk, offset);
  offset += chunk.byteLength;
 }
 return out;
}

async function buildZip(
 entries: { name: string; content: Uint8Array; compress?: boolean; declaredUncompressedSize?: number }[]
): Promise<Uint8Array> {
 const localParts: Uint8Array[] = [];
 const centralParts: Uint8Array[] = [];
 let offset = 0;

 for (const entry of entries) {
  const nameBytes = textEncoder.encode(entry.name);
  const method = entry.compress ? 8 : 0;
  const compressed = entry.compress ? await deflateRaw(entry.content) : entry.content;
  const crc = crc32(entry.content);
  const uncompressedSize = entry.declaredUncompressedSize ?? entry.content.byteLength;

  const localHeader = new Uint8Array(30 + nameBytes.byteLength);
  const lv = new DataView(localHeader.buffer);
  lv.setUint32(0, 0x04034b50, true);
  lv.setUint16(4, 20, true);
  lv.setUint16(6, 0, true);
  lv.setUint16(8, method, true);
  lv.setUint16(10, 0, true);
  lv.setUint16(12, 0, true);
  lv.setUint32(14, crc, true);
  lv.setUint32(18, compressed.byteLength, true);
  lv.setUint32(22, uncompressedSize, true);
  lv.setUint16(26, nameBytes.byteLength, true);
  lv.setUint16(28, 0, true);
  localHeader.set(nameBytes, 30);

  localParts.push(localHeader, compressed);

  const centralHeader = new Uint8Array(46 + nameBytes.byteLength);
  const cv = new DataView(centralHeader.buffer);
  cv.setUint32(0, 0x02014b50, true);
  cv.setUint16(4, 20, true);
  cv.setUint16(6, 20, true);
  cv.setUint16(8, 0, true);
  cv.setUint16(10, method, true);
  cv.setUint16(12, 0, true);
  cv.setUint16(14, 0, true);
  cv.setUint32(16, crc, true);
  cv.setUint32(20, compressed.byteLength, true);
  cv.setUint32(24, uncompressedSize, true);
  cv.setUint16(28, nameBytes.byteLength, true);
  cv.setUint16(30, 0, true);
  cv.setUint16(32, 0, true);
  cv.setUint16(34, 0, true);
  cv.setUint16(36, 0, true);
  cv.setUint32(38, 0, true);
  cv.setUint32(42, offset, true);
  centralHeader.set(nameBytes, 46);
  centralParts.push(centralHeader);

  offset += localHeader.byteLength + compressed.byteLength;
 }

 const cdSize = centralParts.reduce((acc, p) => acc + p.byteLength, 0);
 const eocd = new Uint8Array(22);
 const ev = new DataView(eocd.buffer);
 ev.setUint32(0, 0x06054b50, true);
 ev.setUint16(4, 0, true);
 ev.setUint16(6, 0, true);
 ev.setUint16(8, entries.length, true);
 ev.setUint16(10, entries.length, true);
 ev.setUint32(12, cdSize, true);
 ev.setUint32(16, offset, true);
 ev.setUint16(20, 0, true);

 const totalSize = offset + cdSize + eocd.byteLength;
 const out = new Uint8Array(totalSize);
 let pos = 0;
 for (const p of [...localParts, ...centralParts, eocd]) {
  out.set(p, pos);
  pos += p.byteLength;
 }
 return out;
}

describe('attachment manifest & safe decoder', () => {
 it('extractsManifestWithoutDownloadingBytes', () => {
  const payload: Record<string, unknown> = {
   mimeType: 'multipart/mixed',
   parts: [
    {
     mimeType: 'multipart/alternative',
     parts: [
      { mimeType: 'text/plain', filename: '', body: { size: 12, data: toBase64UrlUtf8('Hello world!') } },
      { mimeType: 'text/html', filename: '', body: { size: 22, data: toBase64UrlUtf8('<p>Hello world!</p>') } }
     ]
    },
    {
     mimeType: 'application/pdf',
     filename: 'syllabus.pdf',
     body: { attachmentId: 'att-pdf-1', size: 42000 }
    },
    {
     mimeType: 'multipart/related',
     parts: [
      {
       mimeType: 'image/png',
       filename: 'diagram.png',
       body: { attachmentId: 'att-img-2', size: 12345 }
      },
      {
       mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
       filename: 'rubric.docx',
       body: { attachmentId: 'att-docx-3', size: 8800 }
      }
     ]
    }
   ]
  };

  expect(extractAttachmentManifest(payload)).toEqual([
   { attachmentId: 'att-pdf-1', filename: 'syllabus.pdf', mimeType: 'application/pdf', size: 42000 },
   { attachmentId: 'att-img-2', filename: 'diagram.png', mimeType: 'image/png', size: 12345 },
   {
    attachmentId: 'att-docx-3',
    filename: 'rubric.docx',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    size: 8800
   }
  ]);
 });

 it('decodesUtf8TextAndTruncatesAt24Kb', async () => {
  const cases = [
   { mimeType: 'text/plain', filename: 'notes.txt', sample: 'Plain text note' },
   { mimeType: 'application/json', filename: 'data.json', sample: '{"assignment":"HW1"}' },
   { mimeType: 'text/csv', filename: 'scores.csv', sample: 'name,score\nAda,99' },
   { mimeType: 'text/calendar', filename: 'invite.ics', sample: 'BEGIN:VCALENDAR\r\nSUMMARY:Review\r\nEND:VCALENDAR' }
  ];

  for (const c of cases) {
   const res = await decodeAttachmentPayload({
    base64UrlData: toBase64UrlUtf8(c.sample),
    mimeType: c.mimeType,
    filename: c.filename,
    multimodalSupported: false
   });
   expect(res).toEqual({
    kind: 'text',
    filename: c.filename,
    mimeType: c.mimeType,
    size: textEncoder.encode(c.sample).byteLength,
    text: c.sample,
    truncated: false
   });
  }

  const bigText = 'A'.repeat(MAX_TEXT_ATTACHMENT_CHARS + 500);
  const bigRes = await decodeAttachmentPayload({
   base64UrlData: toBase64UrlUtf8(bigText),
   mimeType: 'text/plain',
   filename: 'long.md',
   multimodalSupported: false
  });
  expect(bigRes.kind).toBe('text');
  if (bigRes.kind === 'text') {
   expect(bigRes.truncated).toBe(true);
   expect(bigRes.text.length).toBe(MAX_TEXT_ATTACHMENT_CHARS);
  }
 });

 it('enforcesSizeLimitsAndGuardsCorruptDocx', async () => {
  const oversized = new Uint8Array(MAX_RAW_ATTACHMENT_BYTES + 1);
  await expect(
   decodeAttachmentPayload({
    base64UrlData: base64UrlEncode(oversized),
    mimeType: 'text/plain',
    filename: 'huge.txt',
    multimodalSupported: true
   })
  ).rejects.toMatchObject({ code: 'ATTACHMENT_TOO_LARGE' });

  const docXml =
   '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
   '<w:document><w:body>' +
   '<w:p><w:r><w:t>Syllabus &amp; Rubric</w:t></w:r></w:p>' +
   '<w:p><w:r><w:t>Submit before &lt;Friday&gt; &quot;noon&quot; &#39;sharp&#39;</w:t></w:r></w:p>' +
   '</w:body></w:document>';

  for (const compress of [false, true]) {
   const zipBytes = await buildZip([
    { name: '[Content_Types].xml', content: textEncoder.encode('<Types/>'), compress },
    { name: 'word/document.xml', content: textEncoder.encode(docXml), compress }
   ]);
   const res = await decodeAttachmentPayload({
    base64UrlData: base64UrlEncode(zipBytes),
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    filename: 'rubric.docx',
    multimodalSupported: false
   });
   expect(res.kind).toBe('text');
   if (res.kind === 'text') {
    expect(res.truncated).toBe(false);
    expect(res.text).toContain('Syllabus & Rubric');
    expect(res.text).toContain('Submit before <Friday> "noon" \'sharp\'');
   }
  }

  // Corrupt ZIP bytes
  await expect(
   decodeAttachmentPayload({
    base64UrlData: base64UrlEncode(textEncoder.encode('not-a-zip-archive')),
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    filename: 'broken.docx',
    multimodalSupported: false
   })
  ).rejects.toMatchObject({ code: 'INVALID_ATTACHMENT' });

  // Declared uncompressed size > 2 MB
  const declaredBombZip = await buildZip([
   {
    name: 'word/document.xml',
    content: textEncoder.encode('<w:p><w:t>tiny</w:t></w:p>'),
    compress: true,
    declaredUncompressedSize: MAX_RAW_ATTACHMENT_BYTES + 10
   }
  ]);
  await expect(
   decodeAttachmentPayload({
    base64UrlData: base64UrlEncode(declaredBombZip),
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    filename: 'bomb.docx',
    multimodalSupported: false
   })
  ).rejects.toMatchObject({ code: 'ATTACHMENT_TOO_LARGE' });

  // Streaming deflate output > 2 MB even when declared size lies
  const actualBombBytes = new Uint8Array(MAX_RAW_ATTACHMENT_BYTES + 1024).fill(0x41);
  const lyingBombZip = await buildZip([
   {
    name: 'word/document.xml',
    content: actualBombBytes,
    compress: true,
    declaredUncompressedSize: 100
   }
  ]);
  expect(lyingBombZip.byteLength).toBeLessThan(MAX_RAW_ATTACHMENT_BYTES);
  await expect(
   decodeAttachmentPayload({
    base64UrlData: base64UrlEncode(lyingBombZip),
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    filename: 'lying-bomb.docx',
    multimodalSupported: false
   })
  ).rejects.toMatchObject({ code: 'ATTACHMENT_TOO_LARGE' });
 });

 it('returnsMultimodalForSmallPdfOrImageOnlyWhenSupported', async () => {
  const smallPdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]);
  const smallPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const pdfOk = await decodeAttachmentPayload({
   base64UrlData: base64UrlEncode(smallPdf),
   mimeType: 'application/pdf',
   filename: 'paper.pdf',
   multimodalSupported: true
  });
  expect(pdfOk.kind).toBe('multimodal');
  if (pdfOk.kind === 'multimodal') {
   expect(pdfOk.attachment.mimeType).toBe('application/pdf');
   expect(pdfOk.attachment.filename).toBe('paper.pdf');
   expect(pdfOk.attachment.base64Data).toBe(btoa(String.fromCharCode(...smallPdf)));
  }

  const pngUnsupported = await decodeAttachmentPayload({
   base64UrlData: base64UrlEncode(smallPng),
   mimeType: 'image/png',
   filename: 'shot.png',
   multimodalSupported: false
  });
  expect(pngUnsupported.kind).toBe('metadata_only');
  if (pngUnsupported.kind === 'metadata_only') {
   expect(pngUnsupported.reason.toLowerCase()).toContain('multimodal');
  }

  const largePdf = new Uint8Array(MAX_MULTIMODAL_BYTES + 1).fill(0x25);
  const pdfTooBig = await decodeAttachmentPayload({
   base64UrlData: base64UrlEncode(largePdf),
   mimeType: 'application/pdf',
   filename: 'huge.pdf',
   multimodalSupported: true
  });
  expect(pdfTooBig.kind).toBe('metadata_only');
  if (pdfTooBig.kind === 'metadata_only') {
   expect(pdfTooBig.reason).toContain('1.5 MB');
  }
 });

 it('rejectsMisnamedTextExtensionWhenMimeIsBinary', async () => {
  const binaryLike = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0xff]);
  const misnamed = await decodeAttachmentPayload({
   base64UrlData: base64UrlEncode(binaryLike),
   mimeType: 'application/x-msdownload',
   filename: 'payload.txt',
   multimodalSupported: false
  });
  expect(misnamed.kind).toBe('metadata_only');

  const octetText = await decodeAttachmentPayload({
   base64UrlData: toBase64UrlUtf8('Safe octet-stream note'),
   mimeType: 'application/octet-stream',
   filename: 'note.txt',
   multimodalSupported: false
  });
  expect(octetText.kind).toBe('text');
  if (octetText.kind === 'text') {
   expect(octetText.text).toBe('Safe octet-stream note');
  }
 });
});

describe('live Gmail helpers, attachment fetch & real Gmail Drafts', () => {
 it('listsAndReadsFullGmailMessagesLive', async () => {
  const longHtml = `<p>${'X'.repeat(17000)}</p><script>alert(1)</script>`;
  const mockFetch: typeof fetch = async input => {
   const url = String(input);
   if (url.includes('/messages?')) {
    return new Response(JSON.stringify({ messages: [{ id: 'msg-older' }, { id: 'msg-newer' }] }), { status: 200 });
   }
   if (url.includes('/messages/msg-older')) {
    return new Response(
     JSON.stringify({
      id: 'msg-older',
      threadId: 'thr-1',
      snippet: 'Older snippet',
      internalDate: '1700000000000',
      payload: {
       headers: [
        { name: 'From', value: 'prof@uni.edu' },
        { name: 'Subject', value: 'Old notice' },
        { name: 'Date', value: 'Tue, 14 Nov 2023 22:13:20 +0000' }
       ],
       mimeType: 'text/plain',
       body: { data: toBase64UrlUtf8('Old body') }
      }
     }),
     { status: 200 }
    );
   }
   if (url.includes('/attachments/att-csv')) {
    return new Response(JSON.stringify({ size: 10, data: toBase64UrlUtf8('a,b\n1,2') }), { status: 200 });
   }
   if (url.includes('/messages/msg-newer')) {
    return new Response(
     JSON.stringify({
      id: 'msg-newer',
      threadId: 'thr-2',
      snippet: 'Newer snippet',
      internalDate: '1710000000000',
      payload: {
       headers: [
        { name: 'From', value: 'ta@uni.edu' },
        { name: 'To', value: 'me@uni.edu' },
        { name: 'Cc', value: 'team@uni.edu' },
        { name: 'Subject', value: 'Lab update' },
        { name: 'Date', value: 'Sat, 09 Mar 2024 16:00:00 +0000' },
        { name: 'Message-ID', value: '<rfc-1@uni.edu>' },
        { name: 'References', value: '<rfc-0@uni.edu>' }
       ],
       mimeType: 'multipart/mixed',
       parts: [
        { mimeType: 'text/html', body: { data: toBase64UrlUtf8(longHtml) } },
        { mimeType: 'text/csv', filename: 'grades.csv', body: { attachmentId: 'att-csv', size: 120 } }
       ]
      }
     }),
     { status: 200 }
    );
   }
   return new Response('not found', { status: 404 });
  };

  const list = await listGmailMessagesLiveAsync({
   accessToken: fixtureToken,
   connectionId: 'conn-1',
   accountEmail: 'me@uni.edu',
   q: 'Lab',
   limit: 5,
   fetchImpl: mockFetch
  });
  expect(list.map(m => m.messageId)).toEqual(['msg-newer', 'msg-older']);
  expect(list[0].attachments).toEqual([
   { attachmentId: 'att-csv', filename: 'grades.csv', mimeType: 'text/csv', size: 120 }
  ]);
  expect(list[0].accountEmail).toBe('me@uni.edu');

  const full = await readGmailMessageLiveAsync({
   accessToken: fixtureToken,
   connectionId: 'conn-1',
   accountEmail: 'me@uni.edu',
   messageId: 'msg-newer',
   fetchImpl: mockFetch
  });
  expect(full.to).toBe('me@uni.edu');
  expect(full.cc).toBe('team@uni.edu');
  expect(full.from).toBe('ta@uni.edu');
  expect(full.subject).toBe('Lab update');
  expect(full.date).toBe('Sat, 09 Mar 2024 16:00:00 +0000');
  expect(full.rfcMessageId).toBe('<rfc-1@uni.edu>');
  expect(full.references).toBe('<rfc-0@uni.edu>');
  expect(full.body.length).toBeLessThanOrEqual(16000);
  expect(full.body).not.toContain('<p>');
  expect(full.body).not.toContain('alert(1)');

  const att = await readGmailAttachmentAsync({
   accessToken: fixtureToken,
   messageId: 'msg-newer',
   attachmentId: 'att-csv',
   mimeType: 'text/csv',
   filename: 'grades.csv',
   multimodalSupported: false,
   fetchImpl: mockFetch
  });
  expect(att).toEqual({
   kind: 'text',
   filename: 'grades.csv',
   mimeType: 'text/csv',
   size: 7,
   text: 'a,b\n1,2',
   truncated: false
  });
 });

 it('createsReadsAndDeletesGmailDraftNeverCallsSend', async () => {
  const requests: { url: string; method: string; body?: string }[] = [];
  const decodeRawFromRequest = (rawBody: string | undefined): string => {
   const parsed = JSON.parse(rawBody ?? '{}') as { message?: { raw?: string; threadId?: string } };
   const raw = parsed.message?.raw ?? '';
   const normalized = raw.replace(/-/g, '+').replace(/_/g, '/');
   const pad = (4 - (normalized.length % 4)) % 4;
   const bin = atob(normalized + '='.repeat(pad));
   const bytes = Uint8Array.from(bin, ch => ch.charCodeAt(0));
   return textDecoder.decode(bytes);
  };

  const mockFetch: typeof fetch = async (input, init) => {
   const url = String(input);
   const method = init?.method ?? 'GET';
   requests.push({ url, method, body: init?.body ? String(init.body) : undefined });

   if (url.endsWith('/drafts') && method === 'POST') {
    const parsed = JSON.parse(String(init?.body ?? '{}')) as { message?: { threadId?: string } };
    const id = parsed.message?.threadId ? 'r-draft-reply' : 'r-draft-new';
    return new Response(
     JSON.stringify({
      id,
      message: { id: 'm-1', ...(parsed.message?.threadId ? { threadId: parsed.message.threadId } : {}) }
     }),
     { status: 200 }
    );
   }
   if (url.includes('/drafts/r-draft-missing') && method === 'GET') {
    return new Response('{}', { status: 404 });
   }
   if (url.includes('/drafts/r-draft-reply') && method === 'GET') {
    return new Response(
     JSON.stringify({
      id: 'r-draft-reply',
      message: {
       payload: {
        headers: [
         { name: 'To', value: 'prof@uni.edu, ta@uni.edu' },
         { name: 'Subject', value: 'Re: Lab 3' }
        ],
        mimeType: 'text/plain',
        body: { data: toBase64UrlUtf8('Thanks for the update!') }
       }
      }
     }),
     { status: 200 }
    );
   }
   if (url.includes('/drafts/r-draft-reply') && method === 'DELETE') {
    return new Response(null, { status: 204 });
   }
   return new Response('unexpected', { status: 500 });
  };

  const reply = await createGmailDraftAsync({
   accessToken: fixtureToken,
   to: ['prof@uni.edu', 'ta@uni.edu'],
   subject: 'Lab 3',
   body: 'Thanks for the update!',
   threadId: 'thr-99',
   inReplyTo: '<orig@uni.edu>',
   references: '<root@uni.edu> <orig@uni.edu>',
   fetchImpl: mockFetch
  });
  expect(reply.gmailDraftId).toBe('r-draft-reply');
  expect(reply.threadId).toBe('thr-99');
  expect(reply.gmailDraftUrl).toBe('https://mail.google.com/mail/u/0/#drafts?compose=r-draft-reply');

  const replyMime = decodeRawFromRequest(requests[0].body);
  expect(replyMime).toContain('In-Reply-To: <orig@uni.edu>');
  expect(replyMime).toContain('References: <root@uni.edu> <orig@uni.edu>');
  const replySubjB64 = replyMime.match(/Subject: =\?UTF-8\?B\?([^?]+)\?=/)?.[1] ?? '';
  expect(atob(replySubjB64)).toBe('Re: Lab 3');

  const compose = await createGmailDraftAsync({
   accessToken: fixtureToken,
   to: ['advisor@uni.edu'],
   subject: 'Office hours question',
   body: 'Can we meet Thursday?',
   fetchImpl: mockFetch
  });
  expect(compose.gmailDraftId).toBe('r-draft-new');
  expect(compose.threadId).toBeUndefined();
  expect(compose.gmailDraftUrl).toBe('https://mail.google.com/mail/u/0/#drafts?compose=r-draft-new');

  const composeMime = decodeRawFromRequest(requests[1].body);
  const composeSubjB64 = composeMime.match(/Subject: =\?UTF-8\?B\?([^?]+)\?=/)?.[1] ?? '';
  expect(atob(composeSubjB64)).toBe('Office hours question');
  expect(JSON.parse(requests[1].body ?? '{}').message.threadId).toBeUndefined();

  const fetched = await getGmailDraftAsync({
   accessToken: fixtureToken,
   gmailDraftId: 'r-draft-reply',
   fetchImpl: mockFetch
  });
  expect(fetched).toEqual({
   gmailDraftId: 'r-draft-reply',
   to: ['prof@uni.edu', 'ta@uni.edu'],
   subject: 'Re: Lab 3',
   body: 'Thanks for the update!'
  });

  const missing = await getGmailDraftAsync({
   accessToken: fixtureToken,
   gmailDraftId: 'r-draft-missing',
   fetchImpl: mockFetch
  });
  expect(missing).toBeNull();

  const deleted = await deleteGmailDraftAsync({
   accessToken: fixtureToken,
   gmailDraftId: 'r-draft-reply',
   fetchImpl: mockFetch
  });
  expect(deleted).toBe(true);

  expect(requests.some(r => r.url.includes('/messages/send'))).toBe(false);
 });

 it('encodesMultimodalAttachmentsForGeminiAnthropicAndOpenAi', async () => {
  const samplePdf = { mimeType: 'application/pdf', filename: 'paper.pdf', base64Data: 'JVBERi0xLjQ=' };
  const samplePng = { mimeType: 'image/png', filename: 'chart.png', base64Data: 'iVBORw0KGgo=' };

  let geminiBody: Record<string, unknown> | null = null;
  await callGeminiAsync({
   apiKey: fixtureAiKey,
   model: 'gemini-2.5-flash',
   messages: [{ role: 'user', content: 'Summarize these', attachments: [samplePdf, samplePng] }],
   fetchImpl: async (_url, init) => {
    geminiBody = JSON.parse(String(init?.body ?? '{}'));
    return new Response(
     JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] }),
     { status: 200 }
    );
   }
  });
  expect((geminiBody as unknown as { contents: { parts: unknown[] }[] }).contents[0].parts).toEqual([
   { text: 'Summarize these' },
   { inlineData: { mimeType: 'application/pdf', data: 'JVBERi0xLjQ=' } },
   { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } }
  ]);

  let anthropicBody: Record<string, unknown> | null = null;
  await callUniversalAiSingleKeyAsync({
   provider: 'anthropic',
   apiKey: fixtureAiKey,
   model: 'claude-sonnet-4-5',
   messages: [{ role: 'user', content: 'Analyze both', attachments: [samplePdf, samplePng] }],
   fetchImpl: async (_url, init) => {
    anthropicBody = JSON.parse(String(init?.body ?? '{}'));
    return new Response(
     JSON.stringify({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }),
     { status: 200 }
    );
   }
  });
  expect((anthropicBody as unknown as { messages: { content: unknown[] }[] }).messages[0].content).toEqual([
   { type: 'text', text: 'Analyze both' },
   {
    type: 'document',
    source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0xLjQ=' }
   },
   {
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' }
   }
  ]);

  let openaiBody: Record<string, unknown> | null = null;
  await callUniversalAiSingleKeyAsync({
   provider: 'openai',
   apiKey: fixtureAiKey,
   model: 'gpt-4o-mini',
   messages: [{ role: 'user', content: 'Describe chart and pdf', attachments: [samplePdf, samplePng] }],
   fetchImpl: async (_url, init) => {
    openaiBody = JSON.parse(String(init?.body ?? '{}'));
    return new Response(
     JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }),
     { status: 200 }
    );
   }
  });
  const oaiParts = (openaiBody as unknown as { messages: { content: Record<string, unknown>[] }[] }).messages[0].content;
  expect(oaiParts[0]).toEqual({ type: 'text', text: 'Describe chart and pdf' });
  expect(oaiParts[1].type).toBe('text');
  expect(String(oaiParts[1].text)).toContain('paper.pdf');
  expect(oaiParts[2]).toEqual({
   type: 'image_url',
   image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' }
  });
 });

 it('rejectsOversizedAttachmentResponseBeforeJsonParse', async () => {
  const maxEncodedBytes = Math.ceil((MAX_RAW_ATTACHMENT_BYTES * 4) / 3) + 65536;

  // 1) Oversized Content-Length rejects immediately and cancels body without reading chunks.
  let pulledOnContentLength = false;
  let cancelledOnContentLength = false;
  await expect(
   readGmailAttachmentAsync({
    accessToken: fixtureToken,
    messageId: 'msg-big',
    attachmentId: 'att-cl',
    mimeType: 'application/pdf',
    filename: 'huge.pdf',
    multimodalSupported: true,
    fetchImpl: async () => {
     const body = new ReadableStream<Uint8Array>(
      {
       pull() {
        pulledOnContentLength = true;
       },
       cancel() {
        cancelledOnContentLength = true;
       }
      },
      new CountQueuingStrategy({ highWaterMark: 0 })
     );
     return new Response(body, {
      status: 200,
      headers: { 'Content-Length': String(maxEncodedBytes + 1024) }
     });
    }
   })
  ).rejects.toMatchObject({ code: 'ATTACHMENT_TOO_LARGE' });
  expect(pulledOnContentLength).toBe(false);
  expect(cancelledOnContentLength).toBe(true);

  // 2) Oversized streamed body without Content-Length aborts mid-stream before buffering all chunks.
  const chunkSize = 512 * 1024;
  let chunksPulled = 0;
  let cancelledOnStream = false;
  await expect(
   readGmailAttachmentAsync({
    accessToken: fixtureToken,
    messageId: 'msg-big',
    attachmentId: 'att-stream',
    mimeType: 'application/pdf',
    filename: 'stream-huge.pdf',
    multimodalSupported: true,
    fetchImpl: async () => {
     const body = new ReadableStream<Uint8Array>({
      pull(controller) {
       chunksPulled++;
       if (chunksPulled > 20) {
        controller.close();
        return;
       }
       controller.enqueue(new Uint8Array(chunkSize).fill(0x41));
      },
      cancel() {
       cancelledOnStream = true;
      }
     });
     return new Response(body, { status: 200 });
    }
   })
  ).rejects.toMatchObject({ code: 'ATTACHMENT_TOO_LARGE' });
  expect(cancelledOnStream).toBe(true);
  expect(chunksPulled).toBeLessThan(10);

  // 3) Null-body fallback checks length before JSON.parse.
  let jsonParseCalled = false;
  const fakeResponse = {
   status: 200,
   headers: new Headers(),
   body: null,
   text: async () => 'A'.repeat(maxEncodedBytes + 10),
   json: async () => {
    jsonParseCalled = true;
    return {};
   }
  } as unknown as Response;
  await expect(
   readGmailAttachmentAsync({
    accessToken: fixtureToken,
    messageId: 'msg-big',
    attachmentId: 'att-null-body',
    mimeType: 'text/plain',
    filename: 'huge.txt',
    multimodalSupported: false,
    fetchImpl: async () => fakeResponse
   })
  ).rejects.toMatchObject({ code: 'ATTACHMENT_TOO_LARGE' });
  expect(jsonParseCalled).toBe(false);

  // 4) Preserves HTTP status error mapping (429 / 401 / 403 / 404 / 500).
  const statusCases: [number, string][] = [
   [429, 'PROVIDER_RATE_LIMITED'],
   [401, 'REAUTH_REQUIRED'],
   [403, 'REAUTH_REQUIRED'],
   [404, 'NOT_FOUND'],
   [500, 'PROVIDER_UNAVAILABLE']
  ];
  for (const [status, expectedCode] of statusCases) {
   await expect(
    readGmailAttachmentAsync({
     accessToken: fixtureToken,
     messageId: 'msg-err',
     attachmentId: 'att-err',
     mimeType: 'text/plain',
     filename: 'err.txt',
     multimodalSupported: false,
     fetchImpl: async () => new Response('err', { status, headers: status === 429 ? { 'Retry-After': '12' } : {} })
    })
   ).rejects.toMatchObject({ code: expectedCode });
  }
 });
});
