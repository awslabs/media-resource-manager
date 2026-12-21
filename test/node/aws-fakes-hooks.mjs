// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Module resolve hook: load aws-fakes.mjs in place of the AWS packages that
// lambda/volume-manager/index.mjs imports.

const FAKED = new Set([
  '@aws/durable-execution-sdk-js',
  '@aws-sdk/client-ec2',
  '@aws-sdk/client-ssm',
  '@aws-sdk/client-dynamodb',
  '@aws-sdk/lib-dynamodb',
]);

export async function resolve(specifier, context, nextResolve) {
  if (FAKED.has(specifier)) {
    return { url: new URL('./aws-fakes.mjs', import.meta.url).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
