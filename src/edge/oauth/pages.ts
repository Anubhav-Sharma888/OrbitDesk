import type { Capability } from '../../shared/contracts.js';

/**
 * Incremental OAuth default capabilities for `/oauth/login`.
 * Leaves outbound send (`mail.send`) and extended Workspace scopes (`drive.read`,
 * `docs.*`, `sheets.*`, `tasks.*`, `contacts.read`, `slides.read`) unchecked until
 * the user explicitly opts in.
 */
export const MINIMAL_LOGIN_CAPABILITIES: readonly Capability[] = [
  'mail.read',
  'calendar.list',
  'calendar.read',
  'classroom.read',
];

export const OPTIONAL_LOGIN_CAPABILITIES: readonly Capability[] = [
  'mail.send',
  'calendar.write',
  'tasks.read',
  'tasks.write',
  'drive.read',
  'docs.read',
  'docs.write',
  'sheets.read',
  'sheets.write',
  'contacts.read',
  'slides.read',
];

export const WORKSPACE_CLIENT_ID_PLACEHOLDER = 'YOUR_GOOGLE_OAUTH_CLIENT_ID.apps.googleusercontent.com';
export const WORKSPACE_ADMIN_APP_ACCESS_URL =
  'https://admin.google.com/ac/owl/list?tab=configuredApps';

export interface AdminPolicyDiagnostic {
  errorCode: 'admin_policy_enforced';
  domain: string;
  isEduDomain: boolean;
  summary: string;
  clientIdPlaceholder: string;
  adminConsoleUrl: string;
  steps: string[];
  htmlSnippet: string;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeDomainInput(raw?: string): string {
  if (typeof raw !== 'string') return '';
  let candidate = raw.trim().toLowerCase();
  if (!candidate) return '';
  if (candidate.includes('@')) {
    candidate = candidate.slice(candidate.lastIndexOf('@') + 1);
  }
  candidate = candidate.replace(/^https?:\/\//, '').split(/[/?#:\s]/)[0] ?? '';
  candidate = candidate.replace(/\.+$/, '');
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(candidate) || candidate.length > 253) {
    return '';
  }
  return candidate;
}

function isEducationDomain(domain: string): boolean {
  if (!domain) return false;
  return (
    domain.endsWith('.edu') ||
    domain.includes('.edu.') ||
    domain.includes('.ac.') ||
    domain.endsWith('.k12.us')
  );
}

/**
 * Generates structured remediation guidance and a Haven v3.0 zero-gradient HTML
 * snippet for Google Workspace / `.edu` `admin_policy_enforced` OAuth blocks.
 * Always uses a Client ID placeholder—never includes or accepts a client secret.
 */
export function renderAdminPolicyDiagnostic(domain?: string): AdminPolicyDiagnostic {
  const cleanDomain = sanitizeDomainInput(domain);
  const displayDomain = cleanDomain || 'your organization domain';
  const isEduDomain = isEducationDomain(cleanDomain);
  const orgLabel = isEduDomain ? 'school or university' : 'Google Workspace organization';

  const summary = `Google blocked OAuth sign-in for ${displayDomain} with admin_policy_enforced because your ${orgLabel} restricts unverified or unlisted third-party apps.`;

  const steps: string[] = [
    `Sign in to the Google Workspace Admin Console for ${displayDomain} using a super-admin account (${WORKSPACE_ADMIN_APP_ACCESS_URL}).`,
    'Navigate to Security → Access and data control → API controls → Manage Third-Party App Access.',
    'Click Configure new app → OAuth App Name or Client ID.',
    `Paste your OAuth Client ID placeholder value (${WORKSPACE_CLIENT_ID_PLACEHOLDER}) — never enter your Client Secret here.`,
    'Select the app, assign the target organizational unit (or whole domain), and choose Trusted: Can access all Google services (or Limited to only the Workspace scopes you enabled).',
    'Save the policy, wait 1–5 minutes for propagation, and retry signing in to OrbitDesk (or use a personal @gmail.com account instead).',
  ];

  const stepsHtml = steps.map(step => `    <li>${escapeHtml(step)}</li>`).join('\n');

  const htmlSnippet = `<section class="admin-policy-diagnostic" role="status" aria-label="Workspace admin policy guidance" style="background:#FFFFFF;border:1px solid #DCE5E2;border-radius:12px;padding:18px;color:#142624;font-family:'DM Sans',system-ui,sans-serif;line-height:1.5;">
  <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:10px;">
    <strong style="font-family:'Plus Jakarta Sans','DM Sans',system-ui,sans-serif;font-size:15px;color:#142624;">Workspace Admin Approval Required</strong>
    <span style="font-family:'JetBrains Mono',ui-monospace,monospace;font-size:11px;color:#99303A;background:#FCECED;border:1px solid rgba(198,75,85,0.30);border-radius:999px;padding:2px 8px;">admin_policy_enforced</span>
  </div>
  <p style="margin:0 0 12px;font-size:13px;color:#4C6360;">${escapeHtml(summary)}</p>
  <div style="background:#E9EFED;border:1px solid #DCE5E2;border-radius:8px;padding:8px 12px;margin-bottom:12px;font-family:'JetBrains Mono',ui-monospace,monospace;font-size:12px;color:#142624;word-break:break-all;">Client ID placeholder: ${escapeHtml(WORKSPACE_CLIENT_ID_PLACEHOLDER)}</div>
  <ol style="margin:0 0 12px;padding-left:20px;font-size:13px;color:#4C6360;">
${stepsHtml}
  </ol>
  <p style="margin:0;font-size:12px;color:#4C6360;">Tip: OrbitDesk never asks you to share your OAuth Client Secret with an administrator. Only the public Client ID is needed to allowlist the app.</p>
</section>`;

  return {
    errorCode: 'admin_policy_enforced',
    domain: displayDomain,
    isEduDomain,
    summary,
    clientIdPlaceholder: WORKSPACE_CLIENT_ID_PLACEHOLDER,
    adminConsoleUrl: WORKSPACE_ADMIN_APP_ACCESS_URL,
    steps,
    htmlSnippet,
  };
}
