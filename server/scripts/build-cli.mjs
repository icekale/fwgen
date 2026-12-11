#!/usr/bin/env node
// Submits a build request to a fwgen (or ASU-compatible) server and follows it to completion.
//
//   node scripts/build-cli.mjs <request.json | inline JSON> [--url http://127.0.0.1:8787] [--token TOKEN]
//
// Exits 0 when the build succeeds, 1 when it fails.
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  if (i < 0) return fallback;
  const [, value] = args.splice(i, 2);
  return value;
};
const base = opt('--url', 'http://127.0.0.1:8787').replace(/\/+$/, '');
const token = opt('--token', '');
if (args.length !== 1) {
  console.error('usage: build-cli.mjs <request.json | inline JSON> [--url URL] [--token TOKEN]');
  process.exit(2);
}
const { readFile } = await import('node:fs/promises');
const body = args[0].trim().startsWith('{') ? args[0] : await readFile(args[0], 'utf8');
const headers = { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) };

const started = Date.now();
const elapsed = () => `${((Date.now() - started) / 1000).toFixed(0)}s`.padStart(5);

let res = await fetch(`${base}/api/v1/build`, { method: 'POST', headers, body });
let job = await res.json();
let last = '';
while (job.status === 202) {
  const state = `${job.imagebuilder_status}${job.queue_position ? ` (position ${job.queue_position})` : ''}`;
  if (state !== last) console.log(`[${elapsed()}] ${state}`);
  last = state;
  await new Promise((r) => setTimeout(r, 2000));
  res = await fetch(`${base}/api/v1/build/${job.request_hash}`, { headers });
  job = await res.json();
}

if (job.status !== 200) {
  console.log(`[${elapsed()}] FAILED (${job.status}): ${job.detail}`);
  if (job.stderr) console.log(job.stderr.split('\n').slice(-12).join('\n'));
  process.exit(1);
}
console.log(`[${elapsed()}] done  ${job.version_number} ${job.target} ${job.id}  hash=${job.request_hash}`);
for (const image of job.images) {
  const size = image.size ? `${(image.size / 1048576).toFixed(1)} MB` : '';
  console.log(`  ${image.name}  ${size}\n    ${base}/store/${job.bin_dir}/${image.name}`);
}
console.log(`  ${Object.keys(job.manifest ?? {}).length} packages installed`);
