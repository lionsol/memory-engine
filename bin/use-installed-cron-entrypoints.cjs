#!/usr/bin/env node
// Preview by default; --apply patches existing jobs through the Gateway API.
// Never edit the cron database or change schedules, delivery, or timeout policy.
'use strict';
const { execFileSync } = require('node:child_process');
const { existsSync } = require('node:fs');
const { homedir } = require('node:os');
const { join } = require('node:path');
const assert = require('node:assert/strict');

const args = process.argv.slice(2);
if (args.some(arg => arg !== '--apply') || args.length > 1) {
  throw new Error('Usage: use-installed-cron-entrypoints.cjs [--apply]');
}
const base = join(homedir(), '.openclaw');
const oldRoot = join(base, 'workspace/plugins/memory-engine');
const installed = join(base, 'extensions/memory-engine');
const node = join(homedir(), '.local/node24/bin/node');
const cli = join(homedir(), '.local/lib/node_modules/openclaw/openclaw.mjs');
const scripts = new Set([
  'nightly-maintenance-command.cjs', 'memory-stats.js', 'memory-weekly-stats.js',
]);
function cron(...argv) {
  return JSON.parse(execFileSync(node, [cli, 'cron', ...argv], {
    encoding: 'utf8', timeout: 60000, maxBuffer: 4 * 1024 * 1024,
  }));
}
function jobs() { return cron('list', '--all', '--json').jobs; }
function relevant(job) {
  return JSON.stringify(job.payload?.argv || []).includes(oldRoot + '/');
}
const before = jobs();
const plan = before.filter(relevant).map(job => {
  assert.equal(job.payload.kind, 'command');
  const shell = job.payload.argv;
  assert.deepEqual(shell.slice(0, 2), ['sh', '-lc']);
  assert.equal(shell.length, 3);
  const match = /^node (.+\/bin\/([^ /]+))( --dry-run)?$/.exec(shell[2]);
  assert.ok(match && scripts.has(match[2]), 'Unexpected old-copy job: ' + job.name);
  assert.equal(match[1], join(oldRoot, 'bin', match[2]));
  assert.equal(Boolean(match[3]), match[2] === 'nightly-maintenance-command.cjs');
  const script = join(installed, 'bin', match[2]);
  assert.ok(existsSync(script), 'Missing installed script: ' + script);
  return { job, payload: { ...job.payload,
    argv: [node, script, ...(match[3] ? ['--dry-run'] : [])],
    cwd: job.payload.cwd === oldRoot ? installed : job.payload.cwd,
  } };
});
console.log(JSON.stringify({ mode: args.length ? 'apply' : 'preview',
  changes: plan.map(({ job, payload }) => ({
    id: job.id, name: job.name, before: job.payload, after: payload,
  })) }, null, 2));
if (args.length) {
  for (const { job, payload } of plan) {
    const command = ['edit', job.id, '--command-argv', JSON.stringify(payload.argv)];
    if (payload.cwd !== undefined) command.push('--command-cwd', payload.cwd);
    cron(...command);
    const actual = jobs().find(candidate => candidate.id === job.id);
    assert.deepEqual(actual.payload, payload);
    for (const field of ['schedule', 'enabled', 'delivery', 'sessionTarget']) {
      assert.deepEqual(actual[field], job[field], 'Changed unrelated field: ' + field);
    }
  }
  assert.equal(jobs().filter(relevant).length, 0, 'Old-copy jobs remain');
  console.log(JSON.stringify({ verified: true, changed: plan.length }));
}
