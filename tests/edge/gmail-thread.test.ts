// WorkEnvoy v4.8.0 — Full Gmail thread reading (gmail_read_thread_live) tests.

import { describe, expect, it } from 'vitest';
import { readGmailThreadLiveAsync } from '../../src/edge/google-async.js';
import { getCalmStepLabel } from '../../src/edge/agent/step-labels.js';
import { EDGE_AGENT_SYSTEM_PROMPT } from '../../src/edge/agent/prompt.js';
import { REMOTE_TOOLS } from '../../src/mcp/remote.js';

function b64url(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64url');
}

function makeThreadMsg(idx: number, bodyText: string, includeAttachment = false) {
  return {
    id: `msg_${idx}`,
    threadId: 'thread_abc',
    internalDate: String(Date.parse('2027-01-01T00:00:00.000Z') + idx * 60_000),
    snippet: `Snippet ${idx}`,
    payload: {
      headers: [
        { name: 'From', value: idx % 2 === 0 ? 'prof@bmu.edu.in' : 'student@bmu.edu.in' },
        { name: 'To', value: 'recipient@bmu.edu.in' },
        { name: 'Subject', value: 'Circuits Lab 5 Schedule' },
        { name: 'Date', value: new Date(Date.parse('2027-01-01T00:00:00.000Z') + idx * 60_000).toUTCString() },
        { name: 'Message-ID', value: `<m${idx}@bmu.edu.in>` },
      ],
      mimeType: 'multipart/mixed',
      parts: [
        { mimeType: 'text/plain', body: { data: b64url(bodyText) } },
        ...(includeAttachment
          ? [{ filename: 'lab5.pdf', mimeType: 'application/pdf', body: { attachmentId: `att_${idx}`, size: 4096 } }]
          : []),
      ],
    },
  };
}

describe('readGmailThreadLiveAsync & gmail_read_thread_live', () => {
  it('returns the last maxMessages in chronological order, records truncatedCount, caps body sizes, and includes attachments', async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      expect(url).toContain('/threads/thread_abc?format=full');
      return new Response(
        JSON.stringify({
          id: 'thread_abc',
          messages: [
            makeThreadMsg(6, 'Msg 6 ' + 'z'.repeat(4000), true),
            makeThreadMsg(1, 'Msg 1 oldest'),
            makeThreadMsg(3, 'Msg 3 middle'),
            makeThreadMsg(2, 'Msg 2 early'),
            makeThreadMsg(5, 'Msg 5 recent'),
            makeThreadMsg(4, 'Msg 4 newer'),
            makeThreadMsg(7, 'Msg 7 latest'),
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };

    const thread = await readGmailThreadLiveAsync({
      accessToken: 'tok_test',
      connectionId: 'conn_edu',
      accountEmail: 'student@bmu.edu.in',
      threadId: 'thread_abc',
      maxMessages: 5,
      fetchImpl: mockFetch,
    });

    expect(thread.threadId).toBe('thread_abc');
    expect(thread.messageCount).toBe(7);
    expect(thread.truncatedCount).toBe(2);
    expect(thread.messages.map(m => m.messageId)).toEqual(['msg_3', 'msg_4', 'msg_5', 'msg_6', 'msg_7']);
    const msg6 = thread.messages.find(m => m.messageId === 'msg_6')!;
    expect(msg6.body.length).toBeLessThanOrEqual(3500);
    expect(msg6.bodyTruncated).toBe(true);
    expect(msg6.attachments).toHaveLength(1);
    expect(msg6.attachments[0].filename).toBe('lab5.pdf');
    const totalChars = thread.messages.reduce((sum, m) => sum + m.body.length, 0);
    expect(totalChars).toBeLessThanOrEqual(12_000);
  });

  it('rejects mismatched thread IDs returned by Google', async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ id: 'thread_wrong', messages: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    await expect(
      readGmailThreadLiveAsync({
        accessToken: 'tok_test',
        connectionId: 'conn_edu',
        accountEmail: 'student@bmu.edu.in',
        threadId: 'thread_expected',
        fetchImpl: mockFetch,
      })
    ).rejects.toThrow(/different thread/i);
  });

  it('registers gmail_read_thread_live alongside Outlook tools (48 total) with zero send tools, calm step label, and grounded briefing prompt', () => {
    expect(REMOTE_TOOLS.length).toBe(48);
    expect(REMOTE_TOOLS.some(t => t.name === 'gmail_read_thread_live' && t.scope === 'orbitdesk:read')).toBe(true);
    expect(REMOTE_TOOLS.some(t => /send/i.test(t.name))).toBe(false);
    expect(getCalmStepLabel('gmail_read_thread_live')).toBe('Reading email thread...');
    expect(EDGE_AGENT_SYSTEM_PROMPT).toContain('gmail_read_thread_live');
    expect(EDGE_AGENT_SYSTEM_PROMPT).toContain('BRIEFING & CITATION FORMAT');
    expect(EDGE_AGENT_SYSTEM_PROMPT).toContain('Action Required');
  });
});
