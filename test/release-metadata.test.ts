// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { execFileSync, spawnSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * scripts/release-metadata.js runs on a fixture git repository with a v1.0.0
 * tag, and scripts/release.sh runs in bash with a stub `npm` and `git` on the
 * PATH and a stub release-metadata.js. Covers: pipelineTemplateChanged and
 * pipelineTemplateSha256 when scripts/deploy-pipeline.yaml changed since the
 * previous tag and when it didn't, and the upload step release.sh prints.
 */

const ROOT = path.join(__dirname, '..');
const HUB_PATHS = [
  'lambda/generate-regional-hub-template',
  'lambda/dcv-session-manager',
  'lambda/dcv-readiness-check-windows',
  'lambda/dcv-readiness-check-linux',
  'lambda/dcv-readiness-check-macos',
  'lambda/dcv-session-cleanup',
  'lambda/configure-ontap-cifs',
  'lambda/broker-client-rotation',
  'ssm-documents',
  'user-data',
];

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const entry = (version: string, extra: object = {}) =>
  ({ version, sessionsDisconnect: false, adminAction: false, notes: 'No action needed; redeploy.', ...extra });

function withDir<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function write(root: string, rel: string, content: string, mode?: number) {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content, mode ? { mode } : undefined);
}

/** Runs release-metadata.js for 1.0.1 after a v1.0.0 tag; returns the 1.0.1 entry. */
function metadata(templateAtTag: string, templateAtHead: string) {
  return withDir('mrm-release-metadata-test-', dir => {
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: dir, stdio: 'pipe' });
    for (const rel of ['scripts/release-metadata.js', 'lib/regional-hub-version.ts', 'tsconfig.json']) {
      write(dir, rel, fs.readFileSync(path.join(ROOT, rel), 'utf8'));
    }
    for (const p of HUB_PATHS) write(dir, `${p}/index.js`, `// ${p}\n`);
    write(dir, 'scripts/deploy-pipeline.yaml', templateAtTag);
    write(dir, 'releases.json', JSON.stringify({ schemaVersion: 1, releases: [entry('1.0.0')] }));
    git('init', '-q');
    git('add', '.');
    git('commit', '-q', '-m', 'v1.0.0');
    git('tag', 'v1.0.0');
    write(dir, 'scripts/deploy-pipeline.yaml', templateAtHead);
    write(dir, 'releases.json', JSON.stringify({ schemaVersion: 1, releases: [entry('1.0.1'), entry('1.0.0')] }));
    git('add', '.');
    git('commit', '-q', '-m', 'release prep');
    const r = spawnSync('node', ['scripts/release-metadata.js', '1.0.1'], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, NODE_PATH: path.join(ROOT, 'node_modules') },
    });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    return JSON.parse(fs.readFileSync(path.join(dir, 'releases.json'), 'utf8')).releases[0];
  });
}

const STUB = `#!/bin/bash
echo "$(basename "$0") $*" >> "$STUB_DIR/calls.log"
`;

/** Runs release.sh 1.0.1 with the given releases.json entry fields. */
function release(fields: object) {
  return withDir('mrm-release-sh-test-', dir => {
    const stub = path.join(dir, 'stub');
    const root = path.join(dir, 'repo');
    write(stub, 'npm', STUB, 0o755);
    write(stub, 'git', STUB, 0o755);
    write(stub, 'calls.log', '');
    write(root, 'scripts/release.sh', fs.readFileSync(path.join(ROOT, 'scripts', 'release.sh'), 'utf8'), 0o755);
    write(root, 'scripts/release-metadata.js', 'process.exit(0);\n');
    write(root, 'package.json', JSON.stringify({ version: '1.0.0' }));
    write(root, 'releases.json', JSON.stringify({ schemaVersion: 1, releases: [entry('1.0.1', fields)] }));
    const r = spawnSync('bash', [path.join(root, 'scripts', 'release.sh'), '1.0.1'], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${stub}:${process.env.PATH}`, STUB_DIR: stub },
    });
    return { status: r.status, out: r.stdout + r.stderr, calls: fs.readFileSync(path.join(stub, 'calls.log'), 'utf8') };
  });
}

describe('release-metadata.js pipeline template fields', () => {
  test('records a change since the previous tag and the SHA-256 of the new file', () => {
    const r = metadata('Parameters: {}\n', 'Parameters: { A: 1 }\n');
    expect(r.pipelineTemplateChanged).toBe(true);
    expect(r.pipelineTemplateSha256).toBe(sha('Parameters: { A: 1 }\n'));
  });

  test('records no change and the SHA-256 when the file is the same', () => {
    const r = metadata('Parameters: {}\n', 'Parameters: {}\n');
    expect(r.pipelineTemplateChanged).toBe(false);
    expect(r.pipelineTemplateSha256).toBe(sha('Parameters: {}\n'));
  });
});

describe('release.sh hosted template step', () => {
  const SHA = 'a'.repeat(64);

  test('prints the upload step with the SHA-256 when the template changed', () => {
    const r = release({ pipelineTemplateChanged: true, pipelineTemplateSha256: SHA });
    expect(r.status).toBe(0);
    expect(r.out).toContain(`Upload scripts/deploy-pipeline.yaml (sha256 ${SHA}) to the hosted`);
    expect(r.out).toContain('then run scripts/check-hosted-template.sh');
    expect(r.out).toContain('git push origin main --tags');
    expect(r.calls).toMatch(/^git commit -m release: v1\.0\.1$/m);
    expect(r.calls).toMatch(/^git tag v1\.0\.1$/m);
  });

  test('asks only for the check when the template is unchanged', () => {
    const r = release({ pipelineTemplateChanged: false, pipelineTemplateSha256: SHA });
    expect(r.status).toBe(0);
    expect(r.out).toContain('scripts/deploy-pipeline.yaml is unchanged since the previous release.');
    expect(r.out).toContain('Run scripts/check-hosted-template.sh');
    expect(r.out).not.toContain('Upload scripts/deploy-pipeline.yaml');
  });
});
