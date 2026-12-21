// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from 'child_process';
import * as path from 'path';

// lambda/volume-manager is an ES module, so its tests run on Node's own test
// runner, with the AWS SDKs faked by a module hook (see test/node/).
describe('lambda/volume-manager Add Volume', () => {
  it('passes its Node unit tests (device name check and cleanup after a failed attach)', () => {
    const result = spawnSync(process.execPath, ['--test', path.join(__dirname, 'node', 'volume-manager-add-volume.test.mjs')], {
      encoding: 'utf8',
    });
    if (result.status !== 0) {
      throw new Error(`${result.stdout}\n${result.stderr}`);
    }
    expect(result.stdout).toMatch(/# fail 0/);
  });
});
