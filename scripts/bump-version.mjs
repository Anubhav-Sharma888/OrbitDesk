#!/usr/bin/env node
// Atomically bumps WorkEnvoy release version across:
//   - package.json ("version")
//   - src/edge/worker.ts (EDGE_VERSION)
//   - src/mcp/remote.ts (REMOTE_SERVER_INFO.version)
//   - android/app/build.gradle (versionName, versionCode)
//   - docs/deploy-cloudflare-free.md (/api/health "version")
//   - README.md (release badge, release tag links, current version callouts)
//
// Usage:
//   node scripts/bump-version.mjs <semver> [versionCode] [--dry-run]

import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const VERSION_CODE_RE = /^[1-9]\d*$/;

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, '..');

function fail(msg) {
  process.stderr.write(`Error: ${msg}\n`);
  process.exit(1);
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseArgs(argv) {
  let dryRun = false;
  const positional = [];
  for (const arg of argv) {
    if (arg === '--dry-run' || arg === '-n') {
      dryRun = true;
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        'Usage: node scripts/bump-version.mjs <semver> [versionCode] [--dry-run]\n'
      );
      process.exit(0);
    } else if (arg.startsWith('-')) {
      fail(`Unknown flag: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  if (positional.length < 1 || positional.length > 2) {
    fail('Usage: node scripts/bump-version.mjs <semver> [versionCode] [--dry-run]');
  }
  const semver = positional[0];
  if (!SEMVER_RE.test(semver)) {
    fail(`Invalid semver "${semver}". Expected format like 3.0.0 or 3.0.0-beta.1.`);
  }
  let explicitVersionCode = null;
  if (positional[1] !== undefined) {
    if (!VERSION_CODE_RE.test(positional[1])) {
      fail(`Invalid versionCode "${positional[1]}". Expected a positive integer.`);
    }
    explicitVersionCode = Number.parseInt(positional[1], 10);
  }
  return { semver, explicitVersionCode, dryRun };
}

function planUpdates({ semver, explicitVersionCode }) {
  const packagePath = join(repoRoot, 'package.json');
  const workerPath = join(repoRoot, 'src/edge/worker.ts');
  const remoteMcpPath = join(repoRoot, 'src/mcp/remote.ts');
  const gradlePath = join(repoRoot, 'android/app/build.gradle');
  const deployDocPath = join(repoRoot, 'docs/deploy-cloudflare-free.md');
  const readmePath = join(repoRoot, 'README.md');

  const pkgRaw = readFileSync(packagePath, 'utf8');
  const workerRaw = readFileSync(workerPath, 'utf8');
  const remoteMcpRaw = readFileSync(remoteMcpPath, 'utf8');
  const gradleRaw = readFileSync(gradlePath, 'utf8');
  const deployDocRaw = readFileSync(deployDocPath, 'utf8');
  const readmeRaw = readFileSync(readmePath, 'utf8');

  // 1. package.json
  const pkgVersionMatch = /^(\s*"version"\s*:\s*")([^"]+)(")/m.exec(pkgRaw);
  if (!pkgVersionMatch) {
    fail('Could not find "version" field in package.json.');
  }
  const oldPkgVersion = pkgVersionMatch[2];
  const pkgNext = pkgRaw.replace(
    /^(\s*"version"\s*:\s*")([^"]+)(")/m,
    `$1${semver}$3`
  );

  // 2. src/edge/worker.ts
  const workerMatch = /^(const EDGE_VERSION\s*=\s*')([^']+)(';)/m.exec(workerRaw);
  if (!workerMatch) {
    fail('Could not find EDGE_VERSION constant in src/edge/worker.ts.');
  }
  const oldWorkerVersion = workerMatch[2];
  const workerNext = workerRaw.replace(
    /^(const EDGE_VERSION\s*=\s*')([^']+)(';)/m,
    `$1${semver}$3`
  );

  // 3. src/mcp/remote.ts
  const remoteMcpRe = /(export const REMOTE_SERVER_INFO\s*=\s*\{\s*name:\s*'orbitdesk-remote-mcp',\s*version:\s*')([^']+)('(?:\s*\}))/;
  const remoteMcpMatch = remoteMcpRe.exec(remoteMcpRaw);
  if (!remoteMcpMatch) {
    fail('Could not find REMOTE_SERVER_INFO.version in src/mcp/remote.ts.');
  }
  const oldRemoteMcpVersion = remoteMcpMatch[2];
  const remoteMcpNext = remoteMcpRaw.replace(remoteMcpRe, `$1${semver}$3`);

  // 4. android/app/build.gradle
  const codeMatch = /^(\s*versionCode\s+)(\d+)/m.exec(gradleRaw);
  const nameMatch = /^(\s*versionName\s+")([^"]+)(")/m.exec(gradleRaw);
  if (!codeMatch) {
    fail('Could not find versionCode in android/app/build.gradle.');
  }
  if (!nameMatch) {
    fail('Could not find versionName in android/app/build.gradle.');
  }
  const oldCode = Number.parseInt(codeMatch[2], 10);
  const oldGradleName = nameMatch[2];
  const nextCode = explicitVersionCode !== null ? explicitVersionCode : oldCode + 1;
  const gradleNext = gradleRaw
    .replace(/^(\s*versionCode\s+)(\d+)/m, `$1${nextCode}`)
    .replace(/^(\s*versionName\s+")([^"]+)(")/m, `$1${semver}$3`);

  // 5. docs/deploy-cloudflare-free.md
  const deployVersionRe = /("version"\s*:\s*")([^"]+)(")/;
  const deployVersionMatch = deployVersionRe.exec(deployDocRaw);
  if (!deployVersionMatch) {
    fail('Could not find health "version" example in docs/deploy-cloudflare-free.md.');
  }
  const oldDeployVersion = deployVersionMatch[2];
  const deployDocNext = deployDocRaw.replace(deployVersionRe, `$1${semver}$3`);

  // 6. README.md — update release badges, tag links, and explicit current-version strings.
  // Never touch historical tags such as v1.0.0-gate5-verified.
  const oldPkgEsc = escapeRegExp(oldPkgVersion);
  const oldGradleEsc = escapeRegExp(oldGradleName);
  const versionAlternatives = Array.from(new Set([oldPkgEsc, oldGradleEsc])).join('|');
  let readmeNext = readmeRaw;
  let readmeHits = 0;

  const readmePatterns = [
    [new RegExp(`(badge/release-v)(?:${versionAlternatives})(?=-)`, 'g'), `$1${semver}`],
    [new RegExp(`(/releases/tag/v)(?:${versionAlternatives})(?=[)\\s"'])`, 'g'), `$1${semver}`],
    [new RegExp(`(\\*\\*\`v)(?:${versionAlternatives})(\`\\*\\*)`, 'g'), `$1${semver}$2`],
    [new RegExp(`(\\[\`v)(?:${versionAlternatives})(\`\\])`, 'g'), `$1${semver}$2`],
    [new RegExp(`(versionName\\s+")(?:${versionAlternatives})(")`, 'g'), `$1${semver}$2`],
    [/(versionCode\s+)\d+\b/g, `$1${nextCode}`],
  ];

  for (const [re, replacement] of readmePatterns) {
    const matches = readmeNext.match(re);
    if (matches) readmeHits += matches.length;
    readmeNext = readmeNext.replace(re, replacement);
  }
  if (readmeHits === 0) {
    fail('Could not find any matching version badges or callouts in README.md.');
  }

  return [
    {
      file: 'package.json',
      path: packagePath,
      original: pkgRaw,
      next: pkgNext,
      summary: `${oldPkgVersion} -> ${semver}`,
    },
    {
      file: 'src/edge/worker.ts',
      path: workerPath,
      original: workerRaw,
      next: workerNext,
      summary: `EDGE_VERSION ${oldWorkerVersion} -> ${semver}`,
    },
    {
      file: 'src/mcp/remote.ts',
      path: remoteMcpPath,
      original: remoteMcpRaw,
      next: remoteMcpNext,
      summary: `REMOTE_SERVER_INFO.version ${oldRemoteMcpVersion} -> ${semver}`,
    },
    {
      file: 'android/app/build.gradle',
      path: gradlePath,
      original: gradleRaw,
      next: gradleNext,
      summary: `versionName ${oldGradleName} -> ${semver}, versionCode ${oldCode} -> ${nextCode}`,
    },
    {
      file: 'docs/deploy-cloudflare-free.md',
      path: deployDocPath,
      original: deployDocRaw,
      next: deployDocNext,
      summary: `health example "version" ${oldDeployVersion} -> ${semver}`,
    },
    {
      file: 'README.md',
      path: readmePath,
      original: readmeRaw,
      next: readmeNext,
      summary: `${readmeHits} badge/reference update(s) -> v${semver} (versionCode ${nextCode})`,
    },
  ];
}

function writeAtomicWithRollback(updates) {
  const written = [];
  try {
    for (const u of updates) {
      if (u.next === u.original) continue;
      const tmpPath = `${u.path}.bump-${process.pid}.tmp`;
      writeFileSync(tmpPath, u.next, 'utf8');
      renameSync(tmpPath, u.path);
      written.push(u);
    }
  } catch (err) {
    for (const u of written.reverse()) {
      try {
        const rollbackTmp = `${u.path}.rollback-${process.pid}.tmp`;
        writeFileSync(rollbackTmp, u.original, 'utf8');
        renameSync(rollbackTmp, u.path);
      } catch {
        // best-effort rollback
      }
    }
    for (const u of updates) {
      try {
        unlinkSync(`${u.path}.bump-${process.pid}.tmp`);
      } catch {
        // ignore missing tmp file
      }
    }
    throw err;
  }
}

const args = parseArgs(process.argv.slice(2));
const updates = planUpdates(args);

if (args.dryRun) {
  process.stdout.write(`[dry-run] Planned version bump to ${args.semver}:\n`);
  for (const u of updates) {
    process.stdout.write(`  - ${u.file}: ${u.summary}\n`);
  }
  process.exit(0);
}

writeAtomicWithRollback(updates);
process.stdout.write(`Updated WorkEnvoy version to ${args.semver}:\n`);
for (const u of updates) {
  process.stdout.write(`  - ${u.file}: ${u.summary}\n`);
}
