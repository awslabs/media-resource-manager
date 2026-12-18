// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Runs scripts/check-hosted-template.sh in bash with a stub `curl` on the
 * PATH. The script is copied into a fixture checkout with its own README.md
 * and scripts/deploy-pipeline.yaml; the stub serves the "hosted" file from
 * the stub folder and logs the URL. Covers: MATCH and MISMATCH with both
 * SHA-256 values and Last-Modified, README buttons that point to different
 * templates, and a failed download.
 */

const SCRIPT = path.join(__dirname, '..', 'scripts', 'check-hosted-template.sh');
const URL_A = 'https://example-bucket.s3.us-east-1.amazonaws.com/a/deploy-pipeline.yaml';
const URL_B = 'https://example-bucket.s3.us-east-1.amazonaws.com/b/deploy-pipeline.yaml';

const CURL_STUB = `#!/bin/bash
out=; headers=
while [ $# -gt 1 ]; do
  case "$1" in
    -o) out=$2; shift ;;
    -D) headers=$2; shift ;;
  esac
  shift
done
echo "curl $1" >> "$STUB_DIR/calls.log"
[ -f "$STUB_DIR/fail" ] && { echo "curl: (22) The requested URL returned error: 403" >&2; exit 22; }
printf 'HTTP/1.1 200 OK\\r\\nLast-Modified: Thu, 11 Jun 2026 15:04:05 GMT\\r\\n\\r\\n' > "$headers"
cp "$STUB_DIR/hosted.yaml" "$out"
`;

const button = (url: string) =>
  `[![Launch Stack](https://s3.amazonaws.com/cloudformation-examples/cloudformation-launch-stack.png)](https://console.aws.amazon.com/cloudformation/home?region=us-east-1#/stacks/create/review?templateURL=${url}&stackName=MRM-DeployPipeline)`;

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

interface Opts { hosted: string; local: string; urls?: string[]; fail?: boolean }

function run(opts: Opts) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mrm-check-hosted-'));
  try {
    const stub = path.join(dir, 'stub');
    const root = path.join(dir, 'repo');
    fs.mkdirSync(stub);
    fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
    fs.copyFileSync(SCRIPT, path.join(root, 'scripts', 'check-hosted-template.sh'));
    fs.writeFileSync(path.join(root, 'scripts', 'deploy-pipeline.yaml'), opts.local);
    const urls = opts.urls ?? [URL_A, URL_A];
    fs.writeFileSync(path.join(root, 'README.md'), urls.map(u => `# MRM\n\n${button(u)}\n`).join('\nText\n'));
    fs.writeFileSync(path.join(stub, 'curl'), CURL_STUB, { mode: 0o755 });
    fs.writeFileSync(path.join(stub, 'hosted.yaml'), opts.hosted);
    fs.writeFileSync(path.join(stub, 'calls.log'), '');
    if (opts.fail) fs.writeFileSync(path.join(stub, 'fail'), '');
    const r = spawnSync('bash', [path.join(root, 'scripts', 'check-hosted-template.sh')], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${stub}:${process.env.PATH}`, STUB_DIR: stub },
    });
    return { status: r.status, out: r.stdout + r.stderr, calls: fs.readFileSync(path.join(stub, 'calls.log'), 'utf8') };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('check-hosted-template.sh', () => {
  test('prints MATCH and exits 0 when the hosted file is the same', () => {
    const r = run({ hosted: 'Parameters: {}\n', local: 'Parameters: {}\n' });
    expect(r.status).toBe(0);
    expect(r.out).toMatch(/^MATCH$/m);
    expect(r.out).toContain(`SHA-256 ${sha('Parameters: {}\n')}, Last-Modified Thu, 11 Jun 2026 15:04:05 GMT`);
    expect(r.calls).toBe(`curl ${URL_A}\n`);
  });

  test('prints MISMATCH with both SHA-256 values and exits 1 when they differ', () => {
    const r = run({ hosted: 'old\n', local: 'new\n' });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/^MISMATCH/m);
    expect(r.out).toContain(sha('old\n'));
    expect(r.out).toContain(sha('new\n'));
  });

  test('stops without downloading when the README buttons point to different templates', () => {
    const r = run({ hosted: 'x\n', local: 'x\n', urls: [URL_A, URL_B] });
    expect(r.status).toBe(2);
    expect(r.out).toContain('point to different templates');
    expect(r.out).toContain(URL_A);
    expect(r.out).toContain(URL_B);
    expect(r.calls).toBe('');
  });

  test('exits 2 when the download fails', () => {
    const r = run({ hosted: 'x\n', local: 'x\n', fail: true });
    expect(r.status).toBe(2);
    expect(r.out).toContain(`Couldn't download ${URL_A}`);
    expect(r.out).not.toMatch(/MATCH/);
  });
});
