// WorkEnvoy Live Remote MCP Tool Registry (44 allowlisted tools across 4 domains; zero email-send tools).
// Zero Node-only imports (pure Web Crypto + Fetch + URL — Workers-safe).

import { CORE_REMOTE_TOOLS } from './tools-core.js';
import { buildAgentRemoteTools } from './tools-agent.js';
import { WORKSPACE_REMOTE_TOOLS } from './tools-workspace.js';
import { LIVE_REMOTE_TOOLS } from './tools-live.js';
import type { RemoteToolDef } from './shared.js';

export {
  buildSummary,
  hasScope,
  type AppPermissionSelection,
  type CalendarAccess,
  type ClassroomAccess,
  type ContactsAccess,
  type DocsAccess,
  type DriveAccess,
  type GmailAccess,
  type RemoteToolDef,
  type SheetsAccess,
  type SlidesAccess,
  type TasksAccess,
  type ToolContext,
} from './shared.js';

export const REMOTE_TOOLS: RemoteToolDef[] = [];
REMOTE_TOOLS.push(
  ...CORE_REMOTE_TOOLS,
  ...buildAgentRemoteTools(() => REMOTE_TOOLS),
  ...WORKSPACE_REMOTE_TOOLS,
  ...LIVE_REMOTE_TOOLS
);

export const REMOTE_TOOL_NAMES = REMOTE_TOOLS.map(t => t.name);
