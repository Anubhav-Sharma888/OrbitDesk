#!/usr/bin/env node
// Zero-dependency documentation validation gate for WorkEnvoy.
// Checks:
//  (a) No broken relative local file links in core documentation files.
//  (b) No UTF-8 mojibake sequences or replacement characters.
//  (c) DESIGN.md references Haven v4.0 (and not stale Haven v3.0).
//  (d) Every RPC command handled in handleApiRpc (in src/edge/routes/rpc-routes.ts
//      and/or src/edge/worker.ts) is documented in docs/rpc-reference.md.

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, '..');

const DOC_FILES = [
  'README.md',
  'DESIGN.md',
  'ARCHITECTURE.md',
  'SECURITY.md',
  'CHANGELOG.md',
  'CONTRIBUTING.md',
  'docs/rpc-reference.md',
];

// Detect common Windows-1252-decoded-as-UTF-8 mojibake sequences and U+FFFD.
// Written with Unicode escapes so this script stays clean ASCII.
const MOJIBAKE_PATTERNS = [
  { label: 'mojibake em-dash/quote/ellipsis (\u00e2\u20ac...)', re: /\u00e2\u20ac[\u0080-\u00bf\u2013-\u2026\u2122\u0152\u0153\u0160\u0161\u0178\u017d\u017e\u0192\u02c6\u02dc]/ },
  { label: 'mojibake middot/nbsp/symbol (\u00c2...)', re: /\u00c2[\u00a0-\u00bf]/ },
  { label: 'mojibake Latin-1 accent (\u00c3...)', re: /\u00c3[\u0080-\u00bf]/ },
  { label: 'mojibake arrow/check/symbol (\u00e2\u2020 / \u00e2\u0153 / \u00e2\u0161)', re: /\u00e2[\u2020\u0153\u0161]/ },
  { label: 'mojibake 4-byte emoji (\u00f0\u0178...)', re: /\u00f0\u0178/ },
  { label: 'UTF-8 replacement character (U+FFFD)', re: /\uFFFD/ },
];

const errors = [];

function addError(check, message) {
  errors.push(`[${check}] ${message}`);
}

function stripFencedCodeAndInlineCode(markdown) {
  const lines = markdown.split(/\r?\n/);
  const out = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (const line of lines) {
    const trimmed = line.trimStart();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
        out.push('');
        continue;
      }
      if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
        out.push('');
        continue;
      }
    }
    if (inFence) {
      out.push('');
    } else {
      // Mask inline code spans (`...`) with spaces to preserve line numbers.
      out.push(line.replace(/`[^`]*`/g, m => ' '.repeat(m.length)));
    }
  }
  return out;
}

function isSkippableTarget(rawTarget) {
  const target = rawTarget.trim();
  if (!target) return true;
  if (target.startsWith('#')) return true;
  if (/^(https?:|mailto:|tel:|data:|javascript:|workenvoy:|file:)/i.test(target)) return true;
  // Skip absolute site paths served at runtime (e.g. /setup, /api/rpc, /mcp)
  if (target.startsWith('/')) return true;
  return false;
}

function checkRelativeLinks(relPath, content) {
  const docDir = dirname(join(repoRoot, relPath));
  const cleanedLines = stripFencedCodeAndInlineCode(content);

  // Markdown links & images: [label](target) or ![alt](target "title")
  const mdLinkRe = /!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\s*\)/g;
  // HTML img/a src/href attributes: src="path" or href="path"
  const htmlAttrRe = /\b(?:src|href)\s*=\s*["']([^"']+)["']/gi;

  for (let i = 0; i < cleanedLines.length; i++) {
    const line = cleanedLines[i];
    const lineNo = i + 1;
    const targets = [];

    let m;
    while ((m = mdLinkRe.exec(line)) !== null) {
      targets.push(m[1]);
    }
    while ((m = htmlAttrRe.exec(line)) !== null) {
      targets.push(m[1]);
    }

    for (const raw of targets) {
      if (isSkippableTarget(raw)) continue;
      const withoutQueryOrHash = raw.split('#')[0].split('?')[0];
      if (!withoutQueryOrHash) continue;
      let decoded;
      try {
        decoded = decodeURIComponent(withoutQueryOrHash);
      } catch {
        decoded = withoutQueryOrHash;
      }
      const resolved = resolve(docDir, decoded);
      if (!existsSync(resolved)) {
        addError('links', `${relPath}:${lineNo}: broken relative link "${raw}" (resolved to ${resolved})`);
      }
    }
  }
}

function checkMojibake(relPath, content) {
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const { label, re } of MOJIBAKE_PATTERNS) {
      const m = re.exec(line);
      if (m) {
        const snippet = line.slice(Math.max(0, m.index - 12), Math.min(line.length, m.index + 24)).trim();
        addError('mojibake', `${relPath}:${i + 1}: detected ${label} near "${snippet}"`);
      }
    }
  }
}

function checkDesignVersion(content) {
  if (!/Haven v4\.0/.test(content)) {
    addError('design-version', 'DESIGN.md must reference "Haven v4.0".');
  }
  if (/Haven v3\.0/i.test(content)) {
    addError('design-version', 'DESIGN.md still contains stale "Haven v3.0" reference.');
  }
}

function stripTsComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

function extractFunctionBody(src, fnName) {
  const fnRe = new RegExp(`\\bfunction\\s+${fnName}\\s*\\(`);
  const match = fnRe.exec(src);
  if (!match) return null;

  // Find opening brace of the function body (after parameter list and optional return type).
  let parenDepth = 0;
  let i = match.index + match[0].length - 1;
  for (; i < src.length; i++) {
    const ch = src[i];
    if (ch === '(') parenDepth++;
    else if (ch === ')') {
      parenDepth--;
      if (parenDepth === 0) {
        i++;
        break;
      }
    }
  }

  // Locate the opening '{' of the function body (skipping inline object return types).
  let bodyStart = -1;
  let angleDepth = 0;
  let braceInReturnType = 0;
  for (; i < src.length; i++) {
    const ch = src[i];
    if (ch === '<') angleDepth++;
    else if (ch === '>' && angleDepth > 0) angleDepth--;
    else if (ch === '{') {
      if (angleDepth > 0) {
        braceInReturnType++;
      } else {
        bodyStart = i;
        break;
      }
    } else if (ch === '}' && braceInReturnType > 0) {
      braceInReturnType--;
    }
  }
  if (bodyStart === -1) return null;

  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let escaped = false;

  for (let j = bodyStart; j < src.length; j++) {
    const ch = src[j];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inSingle) {
      if (ch === '\\') escaped = true;
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inTemplate) {
      if (ch === '\\') escaped = true;
      else if (ch === '`') inTemplate = false;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === '`') inTemplate = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return src.slice(bodyStart, j + 1);
      }
    }
  }
  return src.slice(bodyStart);
}

function collectRpcCommandsFromSource(snippet, outSet) {
  const clean = stripTsComments(snippet);
  // Matches `case 'foo.bar':` or `case "foo.bar":`
  const caseRe = /\bcase\s+['"]([a-z][a-zA-Z0-9]*(?:\.[a-zA-Z0-9]+)+)['"]\s*:/g;
  // Matches `command.type === 'foo.bar'` or `cmd.type === "foo.bar"`
  const eqRe = /\b(?:command|cmd)\.type\s*===\s*['"]([a-z][a-zA-Z0-9]*(?:\.[a-zA-Z0-9]+)+)['"]/g;

  let m;
  while ((m = caseRe.exec(clean)) !== null) {
    outSet.add(m[1]);
  }
  while ((m = eqRe.exec(clean)) !== null) {
    outSet.add(m[1]);
  }
}

function checkRpcCoverage(rpcDocContent) {
  const candidates = ['src/edge/routes/rpc-routes.ts', 'src/edge/worker.ts'];
  const discovered = new Set();
  const scannedSources = [];

  for (const rel of candidates) {
    const abs = join(repoRoot, rel);
    if (!existsSync(abs) || !statSync(abs).isFile()) continue;
    const raw = readFileSync(abs, 'utf8');
    const fnBody = extractFunctionBody(raw, 'handleApiRpc');
    if (fnBody) {
      collectRpcCommandsFromSource(fnBody, discovered);
      scannedSources.push(`${rel}#handleApiRpc`);
    }
    // If rpc-routes.ts exists and splits switch/dispatch into a helper function, scan it too.
    if (rel === 'src/edge/routes/rpc-routes.ts') {
      collectRpcCommandsFromSource(raw, discovered);
      if (!fnBody) scannedSources.push(rel);
    }
  }

  if (discovered.size === 0) {
    addError(
      'rpc-coverage',
      'Could not discover any RPC commands in handleApiRpc (checked src/edge/routes/rpc-routes.ts and src/edge/worker.ts).'
    );
    return { count: 0, sources: scannedSources };
  }

  for (const cmd of [...discovered].sort()) {
    const escaped = cmd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const documentedRe = new RegExp(`\`${escaped}\``);
    if (!documentedRe.test(rpcDocContent)) {
      addError('rpc-coverage', `RPC command "${cmd}" handled in handleApiRpc is missing from docs/rpc-reference.md.`);
    }
  }

  return { count: discovered.size, sources: scannedSources };
}

// Execute all checks
const contents = new Map();
for (const relPath of DOC_FILES) {
  const abs = join(repoRoot, relPath);
  if (!existsSync(abs)) {
    addError('missing-doc', `Required documentation file is missing: ${relPath}`);
    continue;
  }
  const text = readFileSync(abs, 'utf8');
  contents.set(relPath, text);
  checkRelativeLinks(relPath, text);
  checkMojibake(relPath, text);
}

if (contents.has('DESIGN.md')) {
  checkDesignVersion(contents.get('DESIGN.md'));
}

let rpcSummary = { count: 0, sources: [] };
if (contents.has('docs/rpc-reference.md')) {
  rpcSummary = checkRpcCoverage(contents.get('docs/rpc-reference.md'));
}

// (e) Release metadata consistency across package.json, README.md, CHANGELOG.md, and MCP tool definitions.
function checkReleaseMetadata(readmeContent, changelogContent) {
  const pkgPath = join(repoRoot, 'package.json');
  if (!existsSync(pkgPath)) {
    addError('release-meta', 'package.json not found.');
    return { version: 'unknown', mcpToolCount: 0 };
  }
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const version = String(pkg.version ?? '').trim();

  // 1. README.md release badge matches package.json version
  if (readmeContent) {
    const badgeMatch = /badge\/release-v([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)-/.exec(readmeContent);
    if (!badgeMatch) {
      addError('release-meta', 'README.md is missing a release badge matching badge/release-v<semver>-.');
    } else if (badgeMatch[1] !== version) {
      addError('release-meta', `README.md release badge is v${badgeMatch[1]}, expected v${version} from package.json.`);
    }
  }

  // 2. README.md MCP tool count matches actual name: '...' definitions across src/mcp/remote/tools-*.ts
  const remoteDir = join(repoRoot, 'src/mcp/remote');
  let mcpToolCount = 0;
  if (existsSync(remoteDir)) {
    const toolFiles = readdirSync(remoteDir)
      .filter(f => /^tools-[a-z0-9-]+\.ts$/i.test(f))
      .sort();
    const seen = new Set();
    for (const file of toolFiles) {
      const raw = readFileSync(join(remoteDir, file), 'utf8');
      for (const m of raw.matchAll(/^\s*name:\s*'([a-z][a-z0-9_]*)'/gm)) {
        seen.add(m[1]);
      }
    }
    mcpToolCount = seen.size;
  }
  if (mcpToolCount === 0) {
    addError('release-meta', 'Could not discover any MCP tool definitions in src/mcp/remote/tools-*.ts.');
  } else if (readmeContent) {
    const mcpBadgeMatch = /badge\/MCP-(\d+)%20live%20tools/.exec(readmeContent);
    if (!mcpBadgeMatch) {
      addError('release-meta', 'README.md is missing the MCP live tools badge (badge/MCP-<N>%20live%20tools).');
    } else if (Number.parseInt(mcpBadgeMatch[1], 10) !== mcpToolCount) {
      addError(
        'release-meta',
        `README.md MCP badge reports ${mcpBadgeMatch[1]} live tools, but src/mcp/remote/tools-*.ts defines ${mcpToolCount}.`
      );
    }
  }

  // 3. CHANGELOG.md contains a ## [<version>] heading without (In Progress)
  if (changelogContent) {
    const escapedVer = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const headingRe = new RegExp(`^## \\[${escapedVer}\\].*$`, 'm');
    const headingMatch = headingRe.exec(changelogContent);
    if (!headingMatch) {
      addError('release-meta', `CHANGELOG.md is missing a "## [${version}]" section.`);
    } else if (/\(in progress\)/i.test(headingMatch[0])) {
      addError('release-meta', `CHANGELOG.md "## [${version}]" heading must not be marked "(In Progress)".`);
    }
  }

  return { version, mcpToolCount };
}

const metaSummary = checkReleaseMetadata(contents.get('README.md') ?? '', contents.get('CHANGELOG.md') ?? '');

if (errors.length > 0) {
  process.stderr.write(`Documentation check FAILED with ${errors.length} issue(s):\n`);
  for (const err of errors) {
    process.stderr.write(`  - ${err}\n`);
  }
  process.exit(1);
}

process.stdout.write(
  `Documentation check PASSED (${DOC_FILES.length} docs verified, 0 broken links, 0 mojibake, Haven v4.0 confirmed, v${metaSummary.version}, ${metaSummary.mcpToolCount} MCP tools, ${rpcSummary.count} handleApiRpc commands documented from ${rpcSummary.sources.join(', ')}).\n`
);
