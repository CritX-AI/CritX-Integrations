// Workflow owns the assignment, current manifest and incremental request.
const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {readFrame, readInput, executable} = require('./io.cjs');
const workflowLimit = 1024 * 1024;

const protectedRoles = ['critx-critic', 'critx-discovery', 'critx-specialist'];
function inactive(env = process.env) {
  return env.CRITX_HOOKS === 'off' || env.CRITX_MEMORY_MODE === 'none' ||
    [env.OMP_PROFILE, env.PI_PROFILE, env.CLAUDE_PROFILE].some(p => protectedRoles.includes(p));
}

function managed(root, stage, binary, source) {
  // Match only the registered Workflow invocation for this event and root.
  const event = stage === 'session-start' ? 'SessionStart' : 'PostToolUse';
  for (const name of ['settings.local.json', 'settings.json']) {
    let fd;
    try {
      const file = path.join(root, '.claude', name);
      if (!fs.lstatSync(file).isFile()) continue;
      fd = fs.openSync(file, 'r');
      const settings = JSON.parse(readInput(fd, 1024 * 1024));
      for (const group of settings?.hooks?.[event] ?? []) {
        if (event === 'PostToolUse' && group.matcher !== 'Write|Edit|MultiEdit') continue;
        if (event === 'SessionStart' && group.matcher && group.matcher !== '*' &&
            !group.matcher.split('|').includes(source ?? 'startup')) continue;
        for (const hook of group.hooks ?? []) {
          if (hook.type === 'command' && path.isAbsolute(hook.command) &&
              JSON.stringify(hook.args) === JSON.stringify(['host','hook',stage,'--root',root]) &&
              fs.realpathSync(hook.command) === fs.realpathSync(binary)) return true;
        }
      }
    } catch { /* Missing or unrelated settings do not supply a managed hook. */ }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  return false;
}

function destinationPath(cwd, root, file, paths = path) {
  const outside = key => !key || key === '..' || key.startsWith('..' + paths.sep) || paths.isAbsolute(key);
  let key = paths.relative(cwd, paths.resolve(cwd, file));
  if (outside(key)) key = paths.relative(root, paths.resolve(root, file));
  if (outside(key)) throw Error();
  return paths.join(root, key);
}

function hook(stage, event, size) {
  const binary = executable('critx-workflow');
  if (!binary) throw Error();
  const root = fs.realpathSync(event.cwd);
  const binding = process.env.CRITX_WORKTREE_ROOT;
  if (!path.isAbsolute(event.cwd) || (binding || stage === 'pre-tool') &&
      root !== fs.realpathSync(binding || process.cwd())) throw Error();
  let input = {};
  let canDefer = stage !== 'pre-tool' && size <= workflowLimit;
  if (stage !== 'session-start') {
    const file = event.tool_input?.file_path;
    if (!['Edit','Write','MultiEdit'].includes(event.tool_name) || typeof file !== 'string' ||
        !file || Buffer.byteLength(file) > 4096 || file.split(/[\\/]/).includes('..')) throw Error();
    const destination = destinationPath(event.cwd, root, file);
    // Workflow strips the canonical prefix from absolute names on the raw route.
    if (path.isAbsolute(file) && file !== destination) canDefer = false;
    for (let parent = destination; parent !== root && parent !== path.dirname(parent); parent = path.dirname(parent)) {
      const stat = fs.lstatSync(parent, { throwIfNoEntry: false });
      if (stat && (stat.isSymbolicLink() || parent === destination && !stat.isFile())) throw Error();
    }
    // Use the JSON file-event response for a positive pre-write acknowledgement.
    input = stage === 'pre-tool' ? {toolCall: {name: 'write_file', args: {Path: destination}}}
      : {tool_name: event.tool_name, tool_input: {file_path: destination}};
  }
  if (canDefer && managed(root, stage, binary, event.source)) return;
  const host = stage === 'pre-tool' ? 'agy' : 'claude-code';
  const reply = spawnSync(binary, ['host','hook',stage,'--host',host,'--root',root],
    {input: JSON.stringify(input), timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 65536, encoding: 'utf8'});
  if (reply.error || reply.status !== 0 || stage === 'pre-tool' && reply.stdout.trim() !== '{}') throw Error();
  if (stage !== 'session-start') return;
  const text = JSON.parse(reply.stdout).hookSpecificOutput.additionalContext;
  const snapshot = /^Snapshot ([a-f0-9]{64}) current\. Checks [^\n]*\. Retrieve with critx_repo_graph action=brief\.$/.exec(text.split('\n').at(-1));
  if (!snapshot) throw Error();
  return 'Snapshot ' + snapshot[1] + ' current. Retrieve with critx_repo_graph action=brief.';
}

function notify(event, size) {
  if (!executable('critx-workflow')) return;
  try { hook('post-tool', event, size); }
  catch {
    return 'Affected checks unknown. Inspect critx-workflow verify --incremental --plan-only.';
  }
}

if (require.main === module) {
  const pre = process.argv[2] === '--pre';
  const fenced = 'CRITX_WRITE_FENCE' in process.env || 'CRITX_WRITE_FENCE_SHA256' in process.env;
  if (pre && !fenced || !pre && inactive()) return;
  let message;
  try {
    const {text, size} = readFrame(0, pre ? workflowLimit : 16 * workflowLimit);
    const event = JSON.parse(text);
    if (pre) {
      if (inactive() || !process.env.CRITX_WRITE_FENCE || !/^[0-9a-f]{64}$/.test(process.env.CRITX_WRITE_FENCE_SHA256 ?? '')
          || event.hook_event_name !== 'PreToolUse') throw Error();
      hook('pre-tool', event);
    } else if (event.hook_event_name === 'SessionStart') {
      message = hook('session-start', event, size);
    }
  } catch {
    if (pre) {
      process.exitCode = 2;
      fs.writeFileSync(2, 'Write refused. Use a scoped edit in the assigned worktree. Return shared paths to the finalizer.\n');
    } else message = 'Snapshot stale or unavailable. Retrieve with critx_repo_graph action=brief.';
  }
  if (message) fs.writeFileSync(1, JSON.stringify({hookSpecificOutput: {hookEventName: 'SessionStart', additionalContext: message}}));
}
module.exports = {inactive, notify, destinationPath};
