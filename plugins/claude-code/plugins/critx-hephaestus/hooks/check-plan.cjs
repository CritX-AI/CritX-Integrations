// PostToolUse exit 2 returns stderr to the session; it does not undo the edit.
const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const maxInput = 16 * 1024 * 1024;
const inspect = 'Run critx-runners check RECORD locally and inspect the indicated binding.';

function detail(result) {
  const field = result.status === 1 ? 'violations' : 'refusals';
  for (const stream of [result.stdout, result.stderr]) {
    let answer;
    try { answer = JSON.parse(stream); } catch { continue; }
    if (answer?.exit !== undefined && answer.exit !== result.status) continue;
    const direct = answer?.error && typeof answer.error === 'object' && !Array.isArray(answer.error);
    const entries = direct ? [answer.error] : (answer?.detail ?? answer)?.[field];
    if (!Array.isArray(entries) || !entries[0] || typeof entries[0] !== 'object') continue;
    // Only logical locations, never the child's message, command or source bytes.
    const {code, key, pointer} = entries[0];
    const item = {};
    const printable = value => typeof value === 'string' && value.length > 0 && value.length <= 512 &&
      !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value);
    if (printable(code) && /^[a-zA-Z0-9_.-]{1,96}$/.test(code)) item.code = code;
    if (printable(key) && !key.startsWith('/') && !/[:\\]/.test(key) && !key.split('/').includes('..')) item.key = key;
    if (printable(pointer) && pointer.startsWith('/')) item.pointer = pointer;
    if (entries[0].where && [item.key, item.pointer].includes(entries[0].where)) item.where = entries[0].where;
    item.next = code === 'binding_mismatch' ? 'Restore the bound bytes or correct the reference.' :
      code === 'malformed_input' ? 'Correct the indicated field and check the record format against the runner version.' : inspect;
    if (direct) return JSON.stringify({exit: result.status, error: item});
    const detail = {[field]: [item]};
    if (entries.length > 1) detail.omitted = entries.length - 1;
    return JSON.stringify({exit: result.status, detail});
  }
  const reason = result.stdout.trim() || result.stderr.trim() ? 'runner detail unavailable' : 'runner returned no diagnostic';
  return `${reason} (exit ${result.status}). ${inspect}`;
}

const {readFrame, readInput, executable} = require('./io.cjs');
const findRunner = (...args) => executable('critx-runners', ...args);

function looksLikeOversizedPlan(record) {
  let fd;
  try {
    fd = fs.openSync(record, 'r');
    const head = Buffer.allocUnsafe(4096);
    const count = fs.readSync(fd, head, 0, head.length, 0);
    const text = new TextDecoder('utf-8', {fatal: true}).decode(head.subarray(0, count));
    return /"format"\s*:\s*"critx\.plan\/1"/.test(text);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function readEdit() {
  const input = readFrame(0, maxInput);
  if (input === null) return;
  const event = JSON.parse(input.text);
  if (event.error || event.is_error || event.tool_response?.is_error || event.hook_event_name !== 'PostToolUse' || !['Edit','Write','MultiEdit'].includes(event.tool_name)) return;
  return {event, size: input.size};
}

function checkPlan(event) {
  const file = event.tool_input?.file_path;
  if (typeof file !== 'string' || !file.toLowerCase().endsWith('.json')) return;
  const record = path.resolve(event.cwd || process.cwd(), file);
  // Only an eligible saved plan can trigger a blocking check; report unreadable
  // existing JSON files and oversized plans declaring critx.plan/1.
  let stat;
  try {
    stat = fs.statSync(record);
  } catch (error) {
    if (error && (error.code === 'EACCES' || error.code === 'EPERM')) {
      return `could not be examined: saved JSON file could not be read. ${inspect}`;
    }
    return;
  }
  if (!stat.isFile()) return;
  if (stat.size > maxInput) {
    if (looksLikeOversizedPlan(record)) {
      return `could not be examined: plan exceeds 16 MiB. ${inspect}`;
    }
    return;
  }
  let fd;
  try {
    fd = fs.openSync(record, 'r');
  } catch (error) {
    if (error && (error.code === 'EACCES' || error.code === 'EPERM')) {
      return `could not be examined: saved JSON file could not be read. ${inspect}`;
    }
    return;
  }
  let source;
  try {
    source = readInput(fd, maxInput);
  } catch {
    return;
  } finally {
    fs.closeSync(fd);
  }
  if (source === null) {
    if (looksLikeOversizedPlan(record)) {
      return `could not be examined: plan exceeds 16 MiB. ${inspect}`;
    }
    return;
  }
  try {
    if (JSON.parse(source)?.format !== 'critx.plan/1') return;
  } catch { return; }
  const name = process.platform === 'win32' ? 'critx-runners.exe' : 'critx-runners';
  const runner = findRunner();
  if (!runner) return `could not be examined: install critx-runners and put ${name} on PATH.`;
  const result = spawnSync(runner, ['check', record], {encoding:'utf8', timeout:30000, maxBuffer:1024*1024});
  if (result.error || result.status === null) {
    const reason = result.error?.code === 'ETIMEDOUT' ? 'runner exceeded 30 seconds' :
      result.error?.code === 'ENOBUFS' ? 'runner output exceeded 1 MiB' : 'runner did not complete';
    return `could not be examined: ${reason}. ${inspect}`;
  }
  if (result.status === 0) return;
  return `${result.status === 1 ? 'does not hold' : 'could not be examined'}: ${detail(result)}`;
}

if (require.main === module) {
  const lifecycle = require('./lifecycle.cjs');
  if (lifecycle.inactive()) return;
  let failure, notice;
  try {
    const edit = readEdit();
    if (!edit) return;
    notice = lifecycle.notify(edit.event, edit.size);
    failure = checkPlan(edit.event);
  }
  catch { failure = 'could not be examined: check the edit event and saved JSON file. ' + inspect; }
  if (failure) {
    process.exitCode = 2;
    try { fs.writeFileSync(2, 'Plan check: ' + failure + '\n' + (notice ? notice + '\n' : '')); }
    catch { /* No second channel: stdout must stay empty, and the hook still refuses. */ }
  } else if (notice) fs.writeFileSync(1, JSON.stringify({systemMessage: notice}));
}

module.exports = { findRunner };
