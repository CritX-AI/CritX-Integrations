const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const {spawnSync} = require('node:child_process');
const root = path.resolve(__dirname, '../fixtures/wrong-binding');
test('registered PostToolUse plan check', async t => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(),'runner-'));
  t.after(() => fs.rmSync(bin,{recursive:true,force:true}));
  const plugin = path.resolve(__dirname,'../plugins/critx-hephaestus');
  const command = require(path.join(plugin,'hooks/hooks.json')).hooks.PostToolUse[0].hooks[0].command;
  const match = /^node "\$\{CLAUDE_PLUGIN_ROOT\}\/([^"]+)"$/.exec(command);
  assert.ok(match, 'expected a direct Node command relative to the plugin root');
  function event(file) {
    return JSON.stringify({hook_event_name:'PostToolUse',tool_name:'Edit',cwd:bin,tool_input:{file_path:file, new_string:"notes.json"}});
  }
  function run(file, input = event(file), extraEnv = {}) {
    return spawnSync(process.execPath, [path.join(plugin, match[1])], {
      cwd: bin, encoding: 'utf8', input,
      env: {SystemRoot: process.env.SystemRoot, PATH: bin, TEST_NODE: process.execPath, ...extraEnv},
    });
  }
  // Node stands in for the native executable: `check RECORD` runs this fixture script.
  function stub(body) {fs.writeFileSync(path.join(bin,'check'),body);}
  const plan = path.join(root,'plan.json');
  await t.test('the registered command returns shell exit 127 without Node', {
    skip: process.platform === 'win32' && 'Requires a POSIX shell with command-not-found exit 127',
  }, () => {
    const r = spawnSync('/bin/sh', ['-c', command], {cwd:bin,
      env:{PATH:bin,CLAUDE_PLUGIN_ROOT:plugin,LC_ALL:'C'}, encoding:'utf8', input:event(plan)});
    assert.equal(r.status, 127);
    assert.match(r.stderr, /\bnode: (?:command )?not found\b/);
    assert.equal(r.stdout, '');
  });
  await t.test('ignores Markdown edits', () => {
    const r=run('README.md'); assert.equal(r.status,0); assert.equal(r.stderr+r.stdout,'');
  });
  for (const [name,source] of [['malformed','{/* JSONC */'],['non-plan','{"format":"else"}'],
      ['invalid UTF-8',Buffer.from('{"format":"critx.plan/1","value":"\xff"}','latin1')]]) {
    await t.test(`ignores ${name} without a runner`, () => {
      fs.writeFileSync(path.join(bin,'input.json'),source);
      const r=run('input.json'); assert.equal(r.status,0); assert.equal(r.stderr+r.stdout,'');
    });
  }
  await t.test('unreadable or over-limit inputs cannot establish plan eligibility', () => {
    fs.writeFileSync(path.join(bin,'large.json'),'{"format":"else"}');
    fs.truncateSync(path.join(bin,'large.json'),16*1024*1024+1);
    const write = JSON.stringify({hook_event_name:'PostToolUse',tool_name:'Write',
      tool_input:{file_path:'notes.txt',content:'x'.repeat(16*1024*1024)}});
    for (const r of [run('missing.json'),run('large.json'),run('notes.txt',write)]) {
      assert.equal(r.status,0); assert.equal(r.stdout+r.stderr,'');
    }
  });
  await t.test('malformed event bytes are not repaired into a plan check', () => {
    const bytes=Buffer.from(event(plan).replace('notes.json','private\xff'),'latin1');
    const r=run(plan,bytes);
    assert.equal(r.status,2); assert.equal(r.stdout,'');
    assert.match(r.stderr,/check the edit event/); assert.doesNotMatch(r.stderr,/private|install critx-runners/);
  });
  await t.test('missing runner is blocking', () => {
    const r=run(plan); assert.equal(r.status,2); assert.match(r.stderr,/install critx-runners/);
  });
  await t.test('runner decides root and returns the offending key and pointer', () => {
    if (process.platform === 'win32') {
      fs.copyFileSync(process.execPath, path.join(bin, 'critx-runners.exe'));
    } else {
      // Run `node check RECORD` in the fixture directory without relocating Node on macOS.
      fs.writeFileSync(path.join(bin, 'critx-runners'), '#!/bin/sh\nexec "$TEST_NODE" "$@"\n', {mode: 0o755});
    }
    stub(`require('node:assert/strict').deepEqual(process.argv.slice(2),[${JSON.stringify(plan)}]);
console.log('{"violations":[{"key":"repo/src/lib.rs","pointer":"/scope/subjects/0"}]}');
process.exitCode=1;`);
    const r=run(plan); assert.equal(r.status,2); assert.match(r.stderr,/does not hold/); assert.match(r.stderr,/repo\/src\/lib.rs/); assert.match(r.stderr,/\/scope\/subjects\/0/);
  });
  await t.test('refusal preserves the first logical location, not host output', () => {
    stub(`console.error(JSON.stringify({exit:2,detail:{refusals:[
      {code:"binding_mismatch",key:"repo/src/lib.rs",pointer:"/scope/subjects/0",next:"private",message:"private"},
      {key:"/private"}]},token:"private"}));process.exitCode=2`);
    const r=run(plan);
    assert.equal(r.status,2); assert.equal(r.stdout,'');
    assert.doesNotMatch(r.stderr,/private/);
    const report=JSON.parse(r.stderr.slice('Plan check: could not be examined: '.length));
    assert.equal(report.detail.refusals[0].pointer,'/scope/subjects/0');
    assert.equal(report.detail.omitted,1);
  });
  for (const [body,message] of [['process.exit(2)','no diagnostic'],['console.error("private\\\\n\\\\x1b[2J");process.exitCode=2','detail unavailable'],
      [`console.error('{"error":"private"}');process.exitCode=2`,'exit 2'],
      [`console.error('private'.repeat(200000));process.exitCode=1`,'1 MiB']]) {
    await t.test(`unexaminable: ${message}`, () => {
      stub(body); const r=run(plan); assert.equal(r.status,2); assert.match(r.stderr,/could not be examined/); assert.ok(r.stderr.includes(message));
      assert.equal(r.stdout,''); assert.doesNotMatch(r.stderr,/private|\x1b/); assert.ok(r.stderr.length < 4000);
    });
  }
  await t.test('CRITX_HOOKS=off skips checks immediately and is case-sensitive', () => {
    const emptyBin = fs.mkdtempSync(path.join(os.tmpdir(), 'empty-bin-'));
    t.after(() => fs.rmSync(emptyBin, {recursive:true, force:true}));
    const off = spawnSync(process.execPath, [path.join(plugin, match[1])], {
      cwd: bin,
      env: {SystemRoot: process.env.SystemRoot, PATH: emptyBin, CRITX_HOOKS: 'off'},
      encoding: 'utf8',
      input: '{invalid json',
    });
    assert.equal(off.status, 0);
    assert.equal(off.stdout + off.stderr, '');
    for (const nonOff of ['OFF', 'Off', ' off ', '0', 'false']) {
      const r = spawnSync(process.execPath, [path.join(plugin, match[1])], {
        cwd: bin,
        env: {SystemRoot: process.env.SystemRoot, PATH: emptyBin, CRITX_HOOKS: nonOff},
        encoding: 'utf8',
        input: event(plan),
      });
      assert.equal(r.status, 2, `expected CRITX_HOOKS=${nonOff} to run`);
      assert.match(r.stderr, /install critx-runners/);
    }
  });
  await t.test('matches .json extension case-insensitively', () => {
    const upper = path.join(bin, 'PLAN.JSON');
    fs.copyFileSync(plan, upper);
    stub(`console.log('{"violations":[{"key":"repo/src/lib.rs","pointer":"/scope/subjects/0"}]}'); process.exitCode=1;`);
    const r = run(upper);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /does not hold/);
  });
  await t.test('findRunner strips surrounding quotes on Windows PATH entries and skips relative paths', () => {
    const { findRunner } = require(path.join(plugin, match[1]));
    const checked = [];
    const fakeOps = {
      accessSync(candidate) { checked.push(candidate); if (candidate !== 'C:\\Program Files\\CritX\\critx-runners.exe') throw new Error('ENOENT'); },
      statSync() { return { isFile: () => true }; },
    };
    const found = findRunner('.;.\\bin;\\drive-rel;C:drive-cwd;"C:\\Program Files\\CritX"', 'win32', fakeOps);
    assert.equal(found, 'C:\\Program Files\\CritX\\critx-runners.exe');
    assert.deepEqual(checked, ['C:\\Program Files\\CritX\\critx-runners.exe']);
  });
  await t.test('reports oversized critx.plan/1 files and unreadable existing JSON files', () => {
    const oversizedPlan = path.join(bin, 'huge-plan.json');
    fs.writeFileSync(oversizedPlan, '{"format":"critx.plan/1","pad":"');
    fs.truncateSync(oversizedPlan, 16 * 1024 * 1024 + 1);
    const rBig = run(oversizedPlan);
    assert.equal(rBig.status, 2);
    assert.equal(rBig.stdout, '');
    assert.match(rBig.stderr, /could not be examined: plan exceeds 16 MiB/);

    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const unreadable = path.join(bin, 'unreadable.json');
      fs.writeFileSync(unreadable, '{"format":"critx.plan/1"}');
      fs.chmodSync(unreadable, 0o000);
      t.after(() => { try { fs.chmodSync(unreadable, 0o600); } catch {} });
      const rUnreadable = run(unreadable);
      assert.equal(rUnreadable.status, 2);
      assert.equal(rUnreadable.stdout, '');
      assert.match(rUnreadable.stderr, /could not be examined: saved JSON file could not be read/);
    }
  });
});

const hooks = path.resolve(__dirname, '../plugins/critx-hephaestus/hooks');
const compact = path.join(hooks, 'pre-compact.cjs');
test('PreCompact stays inactive outside the native writer profile', () => {
  const {enabled} = require(compact);
  const on = {CRITX_NATIVE_MEMORY:'on'};
  assert.ok(enabled(on));
  for (const env of [{}, {CRITX_NATIVE_MEMORY:'off'}, {...on, CRITX_HOOKS:'off'},
    {...on, CRITX_MEMORY_MODE:'none'}, {...on, OMP_PROFILE:'critx-critic'}]) {
    assert.ok(!enabled(env));
    const r = spawnSync(process.execPath, [compact], {env, input:'invalid', encoding:'utf8'});
    assert.equal(r.status, 0);
    assert.equal(r.stdout + r.stderr, '');
  }
});

const nativeWorkflow = {
  skip: !process.env.CRITX_QUALIFICATION_WORKFLOW && 'requires the native Workflow fixture',
};

function compactFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-archive-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const command = require(path.join(hooks, 'hooks.json')).hooks.PreCompact[0].hooks[0].command;
  assert.equal(command, 'node "${CLAUDE_PLUGIN_ROOT}/hooks/pre-compact.cjs"');
  const file = path.join(dir, 'fixture.jsonl');
  const event = {hook_event_name:'PreCompact', session_id:'fixture', transcript_path:file};
  const binary = process.env.CRITX_QUALIFICATION_WORKFLOW;
  const invoke = () => spawnSync(process.execPath, [compact], {cwd:dir, input:JSON.stringify(event), encoding:'utf8',
    env:{PATH:path.dirname(binary), CLAUDE_CONFIG_DIR:dir, CRITX_NATIVE_MEMORY:'on'}});
  const archive = path.join(dir, 'critx-context/fixture/archive');
  function context(action, input) {
    const result = spawnSync(binary, ['context',action,'--native','--root',archive,
      '--mission','claude','--session','fixture','--backend','file','--store','host-session'], {encoding:'utf8', input});
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).value;
  }
  return {file, invoke, archive, status:() => context('status'), capture:input => context('capture', input).capture};
}

test('registered PreCompact binds, reopens and verifies the original transcript', nativeWorkflow, t => {
  const {file, invoke, archive, status} = compactFixture(t);
  fs.writeFileSync(file, '{"role":"user","content":"private"}\n');
  assert.equal(invoke().status, 0);
  const initial = status();
  fs.appendFileSync(file, '{"role":"assistant","content":"reply"}\n');
  assert.equal(invoke().status, 0);
  assert.deepEqual(status().binding, initial.binding);
  assert.deepEqual(status().captures.map(c => c.messages), [2,1]);
  fs.rmSync(archive, {recursive:true});
  const failed = invoke();
  assert.equal(failed.status, 2);
  assert.doesNotMatch(failed.stderr, /private/);
  assert.ok(!fs.existsSync(archive));
});

test('PreCompact matches Workflow capture for numbers outside the i64 and u64 ranges', nativeWorkflow, t => {
  const {file, invoke, status, capture} = compactFixture(t);
  const row = '{"role":"user","values":[1e20,-1e20,1e-6]}';
  fs.writeFileSync(file, row + '\n');
  const result = invoke();
  assert.equal(result.status, 0, result.stderr);
  const [saved] = status().captures;
  const direct = capture('[' + row + ']');
  assert.equal(saved.raw_sha256, direct.raw_sha256);
  assert.equal(saved.bytes, direct.bytes);
});

test('malformed PreCompact input cannot initialize an archive', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-refuse-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const {preserve} = require(compact);
  for (const event of [{messages:[]}, {messages:Array(10001).fill({})}, {session_id:'../foreign'}, {transcript_path:'/missing'}]) {
    assert.throws(() => preserve({hook_event_name:'PreCompact', session_id:'example', ...event}, dir, process.execPath));
  }
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('SessionStart removes prose and defers only the matching managed events', {
  skip: !process.env.CRITX_QUALIFICATION_WORKFLOW && 'requires Workflow host hooks',
}, t => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'claude-start-')));
  t.after(() => fs.rmSync(cwd, {recursive:true, force:true}));
  const binary = process.env.CRITX_QUALIFICATION_WORKFLOW;
  const env = {PATH:path.dirname(binary) + path.delimiter + process.env.PATH, HOME:cwd};
  function start(extra) {
    const child = spawnSync(process.execPath, [path.join(hooks, 'lifecycle.cjs')], {
      cwd, env:{...env, ...extra}, input:JSON.stringify({hook_event_name:'SessionStart',cwd}), encoding:'utf8'});
    assert.equal(child.status, 0);
    return child.stdout;
  }
  assert.match(JSON.parse(start()).hookSpecificOutput.additionalContext,
    /^Snapshot [0-9a-f]{64} current\. Retrieve with critx_repo_graph action=brief\.$/);
  assert.equal(start({CRITX_HOOKS:'off'}), '');
  fs.mkdirSync(path.join(cwd, '.claude'));
  const config = {hooks:{SessionStart:[{hooks:[{type:'command',command:binary,
    args:['host','hook','session-start','--root',cwd]}]}]}};
  fs.writeFileSync(path.join(cwd, '.claude/settings.local.json'), JSON.stringify(config));
  assert.equal(start(), '');
  config.hooks.SessionStart[0].matcher = 'compact';
  fs.writeFileSync(path.join(cwd, '.claude/settings.local.json'), JSON.stringify(config));
  assert.match(JSON.parse(start()).hookSpecificOutput.additionalContext, /^Snapshot [0-9a-f]{64} current/);
  config.hooks.SessionStart[0].matcher = 'startup|resume';
  fs.writeFileSync(path.join(cwd, '.claude/settings.local.json'), JSON.stringify(config));
  assert.equal(start(), '');
});

test('PreCompact rejects a consistent capture of different input and a substituted archive', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-substitution-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const {preserve} = require(compact);
  const event = {hook_event_name:'PreCompact', session_id:'fixture', messages:[{role:'user', content:'A'}]};
  let nonce = 'a'.repeat(64), content = 'A', calls = 0;
  t.mock.method(require('node:child_process'), 'spawnSync', (_binary, args) => {
    const source = JSON.stringify([{content, role:'user'}]);
    const capture = {messages:1, bytes:Buffer.byteLength(source), manifest:'b'.repeat(64),
      raw_sha256:require('node:crypto').createHash('sha256').update(source).digest('hex')};
    const value = args[0] === 'memory'
      ? {format:'critx.workflow.memory/1', mission:'claude', session:'fixture', backend:'file',
          selected:{store:'host-session'}, archive:{nonce, scope:{subject:{id:'fixture'}}}}
      : args[1] === 'capture' ? {capture} : {evidence:{kind:'whole_source', capture}};
    if (args[1] === 'capture') calls++;
    return {status:0, stdout:Buffer.from(JSON.stringify({ok:true, value}))};
  });
  const save = () => preserve(event, dir, 'workflow');
  save();
  content = 'B';
  assert.throws(save);
  content = 'A';
  nonce = 'c'.repeat(64);
  assert.throws(save);
  assert.equal(calls, 2);
});

test('Windows path rebasing inherits the long name and drive case of the root', () => {
  const {destinationPath} = require(path.join(hooks, 'lifecycle.cjs'));
  const root = 'C:\\Users\\Long Name\\repo';
  const cwd = 'C:\\Users\\LONGNA~1\\repo';
  for (const file of ['src\\a', cwd.toLowerCase() + '\\src\\a', root.toLowerCase() + '\\src\\a']) {
    assert.equal(destinationPath(cwd, root, file, path.win32), root + '\\src\\a');
  }
  assert.throws(() => destinationPath(cwd, root, 'D:\\other', path.win32));
});

test('PostToolUse handles the managed input limit, aliases and combined diagnostics', {
  skip: !process.env.CRITX_QUALIFICATION_WORKFLOW && 'requires Workflow host hooks',
}, t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'claude-write-')));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const cwd = path.join(dir,'project');
  fs.mkdirSync(path.join(cwd,'.claude'), {recursive:true});
  const binary = process.env.CRITX_QUALIFICATION_WORKFLOW;
  const args = ['host','hook','post-tool','--root',cwd];
  const config = {hooks:{PostToolUse:[{matcher:'Write|Edit|MultiEdit',hooks:[{type:'command',command:binary,args}]}]}};
  fs.writeFileSync(path.join(cwd,'.claude/settings.json'), JSON.stringify(config));
  const env = {PATH:path.dirname(binary) + path.delimiter + process.env.PATH, HOME:dir};
  const queue = path.join(cwd,'.critx/cache/affected.json');
  function run(base, file, bytes = 0) {
    const event = {hook_event_name:'PostToolUse', cwd:base, tool_name:'Write',
      tool_input:{file_path:file, content:'x'.repeat(Math.max(0, bytes - 1024))}};
    const raw = JSON.stringify(event);
    const input = raw.padEnd(raw.length + Math.max(0, bytes - Buffer.byteLength(raw)));
    const child = spawnSync(process.execPath, [path.join(hooks,'check-plan.cjs')], {cwd, env, input, encoding:'utf8', timeout:8000});
    return {...child, input};
  }
  for (const size of [1048576, 1048577, 1500000]) {
    const file = path.join(cwd,'changed');
    fs.writeFileSync(file, 'changed');
    const result = run(cwd, file, size);
    assert.equal(result.status, 0);
    assert.equal(result.stdout + result.stderr, '');
    assert.equal(fs.existsSync(queue), size > 1048576);
    assert.equal(spawnSync(binary, args, {cwd, env, input:result.input}).status, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(queue)).keys, ['changed']);
    fs.unlinkSync(queue);
  }
  const alias = path.join(dir, 'alias');
  fs.symlinkSync(cwd, alias, 'junction');
  assert.equal(run(alias, path.join(alias,'changed')).stdout, '');
  assert.deepEqual(JSON.parse(fs.readFileSync(queue)).keys, ['changed']);
  const refused = run(cwd, path.join(root,'plan.json'));
  assert.equal(refused.status, 2);
  assert.equal(refused.stdout, '');
  assert.match(refused.stderr, /^Plan check: .*\nAffected checks unknown/);
  const warning = run(cwd, path.join(dir,'other'));
  assert.equal(warning.status, 0);
  assert.match(JSON.parse(warning.stdout).systemMessage, /^Affected checks unknown/);
});
