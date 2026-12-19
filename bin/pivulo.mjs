#!/usr/bin/env node
// Pivulo CLI: start database restore tests and wait for the result, from a terminal or CI.
// No dependencies. Node 18 or newer. Docs: https://www.pivulo.dev/docs/cli
import { appendFileSync, readFileSync } from 'node:fs';
import { runMcp } from './mcp.mjs';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const DEFAULT_API_URL = 'https://www.pivulo.dev/api/v1';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EXIT = { ok: 0, failed: 1, error: 2, usage: 3 };
const STAGE_LABEL = {
  queued: 'Waiting for a worker',
  starting: 'Starting',
  downloading: 'Downloading the backup',
  restoring: 'Restoring in an isolated sandbox',
  checking: 'Running checks',
};

const HELP = `Pivulo CLI ${VERSION}: prove your database backups restore.

Usage:
  pivulo databases                     List your databases
  pivulo test <database> [--wait]      Start a restore test (database name or ID)
  pivulo run <test-id>                 Show a test and its checks
  pivulo mcp                           Run as an MCP server for AI assistants (stdio)

Options:
  --wait                Wait for the result and exit with its status
  --timeout <time>      Longest wait, such as 90s, 30m or 2h (default 30m; a number alone means minutes)
  --recovery-target <time>  Point-in-time test of a pgBackRest or WAL-G backup, such as 2026-12-17T07:32:36Z
  --json                Print JSON instead of text
  --api-key <key>       API key (default: the PIVULO_API_KEY environment variable)
  --api-url <url>       API address (default: PIVULO_API_URL or ${DEFAULT_API_URL})
  -h, --help            Show this help
  -v, --version         Show the version

Exit codes: 0 passed, 1 failed, 2 error or timeout, 3 wrong key, name or option.
Create an API key in Pivulo under Settings > API keys. Docs: https://www.pivulo.dev/docs/cli`;

class CliError extends Error {
  constructor(message, code = EXIT.error) {
    super(message);
    this.code = code;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (line) => process.stderr.write(`${line}\n`);

function parseArgs(argv) {
  const opts = {
    wait: false,
    json: false,
    help: false,
    version: false,
    timeout: '30m',
    recoveryTarget: '',
    apiKey: process.env.PIVULO_API_KEY ?? '',
    apiUrl: process.env.PIVULO_API_URL || DEFAULT_API_URL,
  };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i];
    let inline;
    if (arg.startsWith('--') && arg.includes('=')) {
      inline = arg.slice(arg.indexOf('=') + 1);
      arg = arg.slice(0, arg.indexOf('='));
    }
    const value = () => {
      const v = inline ?? argv[++i];
      if (v === undefined || v === '') throw new CliError(`${arg} needs a value.`, EXIT.usage);
      return v;
    };
    if (arg === '--wait') opts.wait = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--timeout') opts.timeout = value();
    else if (arg === '--recovery-target') opts.recoveryTarget = value();
    else if (arg === '--api-key') opts.apiKey = value();
    else if (arg === '--api-url') opts.apiUrl = value();
    else if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '-v' || arg === '--version') opts.version = true;
    else if (arg.startsWith('-')) throw new CliError(`Unknown option ${arg}. Run "pivulo help".`, EXIT.usage);
    else positional.push(arg);
  }
  return { opts, positional };
}

function parseDuration(text) {
  const m = /^(\d+)\s*(s|m|h)?$/i.exec(String(text).trim());
  if (!m) throw new CliError('--timeout must look like 90s, 30m or 2h.', EXIT.usage);
  const ms = Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[(m[2] ?? 'm').toLowerCase()];
  if (ms < 10_000 || ms > 6 * 3_600_000) throw new CliError('--timeout must be between 10s and 6h.', EXIT.usage);
  return ms;
}

const TARGET_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;

function parseTarget(text) {
  const ms = TARGET_RE.test(text) ? Date.parse(text) : NaN;
  if (Number.isNaN(ms)) throw new CliError('--recovery-target must be an ISO 8601 time with a time zone, such as 2026-12-17T07:32:36Z.', EXIT.usage);
  if (ms > Date.now()) throw new CliError('--recovery-target cannot be in the future.', EXIT.usage);
  return text;
}

function formatDuration(ms) {
  if (ms === null || ms === undefined) return '-';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

function ago(iso) {
  if (!iso) return '-';
  const minutes = Math.floor((Date.now() - Date.parse(iso)) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
}

function errorCode(status, code) {
  if (status === 400 || status === 401 || status === 404) return EXIT.usage;
  if (status === 403 && code !== 'plan_limit') return EXIT.usage;
  return EXIT.error;
}

async function api(opts, method, path, payload) {
  const url = `${opts.apiUrl.replace(/\/+$/, '')}${path}`;
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${opts.apiKey}`,
          Accept: 'application/json',
          'User-Agent': `pivulo-cli/${VERSION} node/${process.versions.node}`,
          ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      if (attempt < 4) {
        await sleep(2_000 * attempt);
        continue;
      }
      throw new CliError(`Could not reach ${url}: ${err instanceof Error ? err.message : String(err)}`, EXIT.error);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 4) {
      const retryAfter = Number(res.headers.get('retry-after'));
      await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 60) * 1000 : 2_000 * attempt);
      continue;
    }
    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (!body || typeof body !== 'object') {
      throw new CliError(`The server did not answer with JSON (HTTP ${res.status}). A proxy or firewall between you and Pivulo may be blocking the request.`, EXIT.error);
    }
    if (!res.ok) {
      const message = body.error?.message ?? `HTTP ${res.status} from ${url}`;
      throw new CliError(message, errorCode(res.status, body.error?.code));
    }
    return body;
  }
}

async function resolveDatabase(opts, ref) {
  if (UUID.test(ref)) return { id: ref, name: null };
  const { databases } = await api(opts, 'GET', '/databases');
  const exact = databases.filter((d) => d.name === ref);
  const matches = exact.length > 0 ? exact : databases.filter((d) => d.name.toLowerCase() === ref.toLowerCase());
  if (matches.length === 0) throw new CliError(`No database named "${ref}". Run "pivulo databases" to see the names.`, EXIT.usage);
  if (matches.length > 1) throw new CliError(`Several databases are named "${ref}". Use the ID instead: ${matches.map((d) => d.id).join(', ')}`, EXIT.usage);
  return matches[0];
}

const exitFor = (status) => (status === 'passed' ? EXIT.ok : status === 'failed' ? EXIT.failed : EXIT.error);

function githubReport(run, status = run.status) {
  const output = process.env.GITHUB_OUTPUT;
  if (output) appendFileSync(output, `status=${status}\nrun-id=${run.id}\nreport-url=${run.report_url}\nverify-url=${run.verify_url ?? ''}\n`);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary && run.done) {
    const s = run.checks_summary ?? { total: 0, passed: 0 };
    const links = `[Test report](${run.report_url})${run.verify_url ? ` · [Verify signed result](${run.verify_url})` : ''}`;
    appendFileSync(summary, `### Pivulo restore test: ${run.status.toUpperCase()}\n\n- Database: ${run.database?.name ?? run.database?.id}\n- Checks: ${s.passed} of ${s.total} passed\n- Duration: ${formatDuration(run.duration_ms)}\n- ${links}\n\n`);
  }
}

function printRun(run) {
  const name = run.database?.name ?? run.database?.id ?? 'database';
  if (!run.done) {
    console.log(`${run.status}  ${name}  (test ${run.id})`);
  } else {
    const s = run.checks_summary ?? { total: 0, passed: 0 };
    console.log(`${run.status.toUpperCase()}  ${name}  (${formatDuration(run.duration_ms)}, ${s.passed} of ${s.total} checks passed)`);
    for (const c of run.checks ?? []) if (!c.passed && c.severity !== 'info') console.log(`  FAIL ${c.name}: ${c.detail}`);
    if (run.error) console.log(`  Error: ${run.error}`);
  }
  if (run.recovery_target) console.log(`Recovery target: ${run.recovery_target}`);
  console.log(`Report: ${run.report_url}`);
  if (run.verify_url) console.log(`Verify: ${run.verify_url}`);
}

async function cmdDatabases(opts) {
  const body = await api(opts, 'GET', '/databases');
  if (opts.json) {
    console.log(JSON.stringify(body, null, 2));
    return EXIT.ok;
  }
  if (body.databases.length === 0) {
    console.log('No databases yet. Add one in Pivulo first.');
    return EXIT.ok;
  }
  const rows = [['NAME', 'ENGINE', 'LAST RESULT', 'LAST TESTED', 'ID']].concat(
    body.databases.map((d) => [d.name, `${d.engine} ${d.engine_version}`, d.last_status ?? 'not tested', ago(d.last_tested_at), d.id]),
  );
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  for (const r of rows) console.log(r.map((cell, i) => (i === r.length - 1 ? cell : cell.padEnd(widths[i]))).join('  '));
  return EXIT.ok;
}

async function cmdTest(opts, ref) {
  if (!ref) throw new CliError('Name the database to test: pivulo test "<name or ID>"', EXIT.usage);
  const timeoutMs = opts.wait ? parseDuration(opts.timeout) : 0;
  const target = opts.recoveryTarget ? parseTarget(opts.recoveryTarget) : null;
  const db = await resolveDatabase(opts, ref);
  const started = await api(opts, 'POST', `/databases/${db.id}/runs`, target ? { recovery_target: target } : undefined);
  let run = started.run;
  const name = run.database?.name ?? ref;
  if (!opts.json) log(started.created ? `Started ${target ? `point-in-time test (to ${target})` : 'test'} ${run.id} for "${name}".` : `A test for "${name}" was already ${run.status}; following test ${run.id}.`);

  if (!opts.wait) {
    githubReport(run);
    if (opts.json) console.log(JSON.stringify(started, null, 2));
    else console.log(`Report: ${run.report_url}`);
    return EXIT.ok;
  }

  const begin = Date.now();
  const deadline = begin + timeoutMs;
  let lastStage = '';
  if (!opts.json) log(`Waiting for the result (up to ${formatDuration(timeoutMs)})...`);
  while (!run.done) {
    const stage = run.status === 'running' ? run.stage ?? 'starting' : run.status;
    if (!opts.json && stage !== lastStage) {
      log(`  ${STAGE_LABEL[stage] ?? stage}...`);
      lastStage = stage;
    }
    if (Date.now() >= deadline) {
      githubReport(run, 'timeout');
      throw new CliError(`Timed out after ${formatDuration(timeoutMs)}. The test is still ${run.status} and keeps running: ${run.report_url}`, EXIT.error);
    }
    const age = Date.now() - begin;
    const pause = age < 60_000 ? 5_000 : age < 300_000 ? 10_000 : 20_000;
    await sleep(Math.min(pause, Math.max(1_000, deadline - Date.now())));
    run = (await api(opts, 'GET', `/runs/${run.id}`)).run;
  }
  if (!run.checks) run = (await api(opts, 'GET', `/runs/${run.id}`)).run;
  githubReport(run);
  if (opts.json) console.log(JSON.stringify({ run }, null, 2));
  else printRun(run);
  return exitFor(run.status);
}

async function cmdRun(opts, id) {
  if (!id || !UUID.test(id)) throw new CliError('Give a test ID: pivulo run <test-id>', EXIT.usage);
  const { run } = await api(opts, 'GET', `/runs/${id}`);
  if (opts.json) console.log(JSON.stringify({ run }, null, 2));
  else printRun(run);
  return run.done ? exitFor(run.status) : EXIT.ok;
}

async function main() {
  const { opts, positional } = parseArgs(process.argv.slice(2));
  const [command, arg] = positional;
  if (opts.version) {
    console.log(VERSION);
    return EXIT.ok;
  }
  if (opts.help || command === 'help') {
    console.log(HELP);
    return EXIT.ok;
  }
  if (!command) {
    console.log(HELP);
    return EXIT.usage;
  }
  if (command === 'mcp') return runMcp({ opts, api, resolveDatabase, version: VERSION, CliError, UUID });
  if (!opts.apiKey) throw new CliError('Set PIVULO_API_KEY (or pass --api-key). Create a key in Pivulo under Settings > API keys.', EXIT.usage);
  if (!opts.apiKey.startsWith('pvk_')) throw new CliError('The API key should start with pvk_. Create one in Pivulo under Settings > API keys.', EXIT.usage);
  if (command === 'databases') return cmdDatabases(opts);
  if (command === 'test') return cmdTest(opts, arg);
  if (command === 'run') return cmdRun(opts, arg);
  throw new CliError(`Unknown command "${command}". Run "pivulo help".`, EXIT.usage);
}

process.on('SIGINT', () => {
  log('\nStopped. A test that already started keeps running in Pivulo.');
  process.exit(130);
});

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    if (err instanceof CliError) {
      log(`pivulo: ${err.message}`);
      process.exitCode = err.code;
    } else {
      log(`pivulo: unexpected error: ${err instanceof Error ? err.stack : String(err)}`);
      process.exitCode = EXIT.error;
    }
  },
);
