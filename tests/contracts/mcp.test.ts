import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import {
  appsFromCapabilities,
  capabilitiesFromApps,
  createDemoContext,
  createExportContext,
  handleMcpMessage,
  TOOLS,
} from '../../src/mcp/server.js';

describe('OrbitDesk MCP server', () => {
  it('maps selective per-app access levels to exact capabilities and back', () => {
    const caps = capabilitiesFromApps({ gmail: 'read_send', calendar: 'read_write', classroom: 'read' });
    expect(caps).toEqual(['mail.read', 'mail.send', 'calendar.list', 'calendar.read', 'calendar.write', 'classroom.read']);
    expect(appsFromCapabilities(caps)).toEqual({ gmail: 'read_send', calendar: 'read_write', classroom: 'read' });

    const eduCaps = capabilitiesFromApps({ gmail: 'read', calendar: 'off', classroom: 'read' });
    expect(eduCaps).toEqual(['mail.read', 'classroom.read']);
    expect(appsFromCapabilities(eduCaps)).toEqual({ gmail: 'read', calendar: 'off', classroom: 'read' });
  });

  it('negotiates MCP initialize, lists tools without any send-email tool, and reads resources', () => {
    const ctx = createDemoContext();
    const init = handleMcpMessage(ctx, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
    });
    expect(init?.result).toMatchObject({ protocolVersion: '2025-03-26', serverInfo: { name: 'orbitdesk-mcp' } });
    // Notification returns null
    expect(handleMcpMessage(ctx, { jsonrpc: '2.0', method: 'notifications/initialized' })).toBeNull();

    const list = handleMcpMessage(ctx, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const toolNames = ((list?.result as { tools: { name: string }[] }).tools).map(t => t.name);
    expect(toolNames).toContain('orbitdesk_list_accounts');
    expect(toolNames).toContain('orbitdesk_plan_connection');
    expect(toolNames).toContain('orbitdesk_list_sources');
    expect(toolNames.every(n => n.startsWith('orbitdesk_'))).toBe(true);
    // Safety invariant: MCP never exposes a direct email-send tool.
    expect(toolNames.some(n => /send/i.test(n))).toBe(false);

    const res = handleMcpMessage(ctx, {
      jsonrpc: '2.0',
      id: 3,
      method: 'resources/read',
      params: { uri: 'orbitdesk://workspace/accounts' },
    });
    const text = ((res?.result as { contents: { text: string }[] }).contents[0].text);
    const parsed = JSON.parse(text);
    expect(parsed.mode).toBe('demo');
    expect(parsed.accounts.some((a: { apps: { classroom: string } }) => a.apps.classroom === 'read')).toBe(true);
  });

  it('plans selective permissions for education Classroom and work accounts honestly', () => {
    const ctx = createDemoContext();
    const call = handleMcpMessage(ctx, {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'orbitdesk_plan_connection',
        arguments: { email: 'anubhav.26ece@bmu.edu.in', accountType: 'education', workflow: 'agent' },
      },
    });
    const payload = JSON.parse((call?.result as { content: { text: string }[] }).content[0].text);
    expect(payload.isSecondary).toBe(true);
    expect(payload.capabilities).toEqual(['mail.read', 'classroom.read']);
    expect(payload.googleScopes).toContain('https://www.googleapis.com/auth/classroom.coursework.me.readonly');
    expect(payload.googleScopes).toContain('https://www.googleapis.com/auth/classroom.courses.readonly');
    expect(payload.setupNotes.some((n: string) => /admin_policy_enforced/i.test(n))).toBe(true);
    expect(payload.setupNotes.some((n: string) => /Incognito/i.test(n))).toBe(true);
  });

  it('fails closed on mutations in read-only export snapshot mode', () => {
    const dir = mkdtempSync(join(tmpdir(), 'orbitdesk-mcp-test-'));
    try {
      const exportPath = join(dir, 'export.json');
      writeFileSync(
        exportPath,
        JSON.stringify({
          format: 'orbitdesk-export',
          version: 1,
          records: [
            {
              kind: 'tasks',
              id: 't1',
              version: 1,
              updatedAt: '2026-12-18T12:00:00.000Z',
              data: {
                id: 't1',
                version: 1,
                title: 'BMU Signals Quiz',
                notes: 'Exported classroom item',
                status: 'open',
                kind: 'classroom',
                officialDue: { kind: 'date', date: '2026-12-22' },
                sourceRefs: [],
                confidence: 'clear',
                category: 'exam',
                createdAt: '2026-12-18T12:00:00.000Z',
                updatedAt: '2026-12-18T12:00:00.000Z',
              },
            },
          ],
        })
      );
      const ctx = createExportContext(exportPath);
      const readRes = handleMcpMessage(ctx, {
        jsonrpc: '2.0',
        id: 20,
        method: 'tools/call',
        params: { name: 'orbitdesk_list_tasks', arguments: { status: 'open' } },
      });
      expect((readRes?.result as { content: { text: string }[] }).content[0].text).toContain('BMU Signals Quiz');

      const mutRes = handleMcpMessage(ctx, {
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: { name: 'orbitdesk_create_task', arguments: { title: 'Should be blocked' } },
      });
      expect((mutRes?.result as { isError?: boolean }).isError).toBe(true);
      expect((mutRes?.result as { content: { text: string }[] }).content[0].text).toContain('READ_ONLY_SNAPSHOT');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs the built dist/mcp/server.mjs over real stdio JSON-RPC', () => {
    execFileSync('node', ['scripts/build.mjs'], { cwd: process.cwd(), stdio: 'pipe' });
    const input = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'orbitdesk_workspace_summary', arguments: {} } }),
    ].join('\n') + '\n';
    const out = execFileSync('node', ['dist/mcp/server.mjs', '--demo'], { input, encoding: 'utf8' });
    const lines = out.trim().split('\n').map(l => JSON.parse(l));
    expect(lines).toHaveLength(2);
    expect(lines[0].result.serverInfo.name).toBe('orbitdesk-mcp');
    const summary = JSON.parse(lines[1].result.content[0].text);
    expect(summary.mode).toBe('demo');
    expect(summary.counts.accounts).toBe(2);
    expect(TOOLS.length).toBeGreaterThanOrEqual(12);
  }, 20_000);
});
