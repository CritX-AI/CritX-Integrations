// Workflow owns the private session and verifies the exact normalized capture.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const {createHash} = require('node:crypto');
const {isDeepStrictEqual} = require('node:util');
const {readInput, executable} = require('./io.cjs');

const MAX = 8 * 1024 * 1024;
const hash = /^[a-f0-9]{64}$/;
const protectedProfiles = ['critx-critic', 'critx-specialist', 'critx-discovery'];
function enabled(env) {
  return env.CRITX_NATIVE_MEMORY === 'on' && env.CRITX_HOOKS !== 'off'
    && (env.CRITX_MEMORY_MODE === undefined || env.CRITX_MEMORY_MODE === 'native')
    && ![env.PI_PROFILE, env.OMP_PROFILE, env.CLAUDE_PROFILE].some(name => protectedProfiles.includes(name));
}

function messages(event, home) {
  if (event.transcript_path === undefined) return event.messages;
  const file = event.transcript_path;
  if (typeof file !== 'string' || !path.isAbsolute(file) || !file.endsWith('.jsonl')
    || !fs.lstatSync(file).isFile()) throw Error();
  const relative = path.relative(fs.realpathSync(home), fs.realpathSync(file));
  if (relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw Error();
  const fd = fs.openSync(file, 'r');
  const rows = [];
  try {
    const source = readInput(fd, MAX);
    if (!source) throw Error();
    let start = 0;
    while (start < source.length) {
      const end = source.indexOf('\n', start);
      if (rows.length >= 10000) throw Error();
      rows.push(JSON.parse(source.slice(start, end < 0 ? undefined : end)));
      if (end < 0) break;
      start = end + 1;
    }
  } finally { fs.closeSync(fd); }
  return rows;
}

// Workflow orders object names by UTF-8 bytes, including numeric-looking
// names. JSON.stringify alone would enumerate integer keys first.
function canonical(value, depth = 0) {
  if (depth > 32) throw Error();
  const encode = item => canonical(item, depth + 1);
  if (Array.isArray(value)) return '[' + value.map(encode).join(',') + ']';
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    return '{' + keys.map(key => JSON.stringify(key) + ':' + encode(value[key])).join(',') + '}';
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw Error();
    // Workflow uses scientific notation below 1e-5 and beyond i64/u64.
    // Its normalized bytes include the positive exponent sign (1e+20).
    if (value && (Math.abs(value) < 1e-5 || value < -(2 ** 63) || value >= 2 ** 64)) {
      return value.toExponential();
    }
  }
  return JSON.stringify(value);
}

function preserve(event, home, binary) {
  if (event?.hook_event_name !== 'PreCompact') return;
  const id = event.session_id;
  if (!binary || !path.isAbsolute(home) || typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id)) throw Error();
  const entries = messages(event, home);
  if (!Array.isArray(entries) || !entries.length || entries.length > 10000 ||
      entries.some(row => !row || typeof row !== 'object' || Array.isArray(row))) throw Error();
  const input = canonical(entries);
  if (Buffer.byteLength(input) > MAX) throw Error();
  const digest = createHash('sha256').update(input).digest('hex');

  // An existing session directory always means reopen. A missing or partially
  // initialized archive must never cause a replacement initialization.
  const owner = path.join(home, 'critx-context', id);
  const fresh = fs.mkdirSync(owner, {recursive:true, mode:0o700}) !== undefined;
  const args = ['--native', '--root', path.join(owner, 'archive'), '--mission', 'claude',
    '--session', id, '--backend', 'file', '--store', 'host-session'];
  function request(argv, body) {
    const result = childProcess.spawnSync(binary, [...argv, ...args], {input:body, env:{}, timeout:12000,
      killSignal:'SIGKILL', maxBuffer:65536, stdio:['pipe', 'pipe', 'ignore']});
    if (result.error || result.status !== 0) throw Error();
    const envelope = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(result.stdout));
    if (envelope?.ok !== true || !envelope.value) throw Error();
    return envelope.value;
  }
  const opened = request(['memory', fresh ? 'init' : 'open']);
  if (opened.format !== 'critx.workflow.memory/1' || opened.mission !== 'claude' || opened.session !== id
    || opened.backend !== 'file' || opened.selected?.store !== 'host-session'
    || typeof opened.archive?.nonce !== 'string' || !hash.test(opened.archive.nonce)
    || opened.archive.scope?.subject?.id !== id) throw Error();
  const binding = path.join(owner, 'nonce');
  if (fresh) {
    fs.writeFileSync(binding, opened.archive.nonce, {flag:'wx', mode:0o600});
  } else {
    const fd = fs.openSync(binding, 'r');
    try { if (readInput(fd, 64) !== opened.archive.nonce) throw Error(); }
    finally { fs.closeSync(fd); }
  }
  const {capture} = request(['context', 'capture'], input);
  if (!hash.test(capture?.manifest) || capture.raw_sha256 !== digest || capture.messages !== entries.length
    || capture.bytes !== Buffer.byteLength(input)) throw Error();
  const {evidence} = request(['context', 'verify', capture.manifest]);
  if (evidence?.kind !== 'whole_source' || !isDeepStrictEqual(evidence.capture, capture)) throw Error();
}

if (require.main === module && enabled(process.env)) {
  try {
    const home = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
    preserve(JSON.parse(readInput(0, MAX) ?? ''), home, executable('critx-workflow'));
  } catch {
    process.exitCode = 2;
    fs.writeFileSync(2, 'critx_capture_failed: retain the original Claude transcript. Check Workflow, session binding and the 8 MiB / 10,000-record limits.\n');
  }
}
module.exports = {enabled, preserve};
