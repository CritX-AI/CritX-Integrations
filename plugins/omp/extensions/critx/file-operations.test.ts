import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { spyOn } from "bun:test";
import { editSettings, settingsBytes } from "./settings-writer.ts";
import { diagnostic, ensureDirectory } from "./file-operations.ts";
import { critxReadDelegationRoutes } from "./model-routes.ts";
import { readCriticStandingFallback } from "./critic-fallback.ts";

// Match the program and argument vector, not just a file allowed to spawn.
const programs: Record<string,string[]> = {
  "extensions/critx.ts": ['import { spawnSync } from "node:child_process";', 'spawnSync(runner, ["check", resolvedPath],'],
  "extensions/critx-context.ts": ['Bun.spawn([expected.binary, "context", "resident", ...args],', 'Bun.spawn([expected.binary, "memory", "resident", ...args],'],
  "extensions/critx/worktree.ts": ['import { spawnSync } from "node:child_process";',
    'spawnSync(binary, ["repo-graph", "brief", "--root", cwd], options)',
    'spawnSync(binary, ["verify", "--incremental", "--plan-only", "--json", "--root", cwd], options)',
    'spawnSync(binary, ["host", "hook", "pre-tool", "--host", "agy", "--root", cwd], options)',
    'spawnSync(binary, ["host", "hook", "post-tool", "--host", "agy", "--root", cwd], options)'],
  "extensions/critx/native-memory.ts": ['Bun.spawn([selection.binary, "memory", "init", ...nativeArguments(selection)],',
    'Bun.spawn([selection.binary, "memory", "resident", ...nativeArguments(selection)],'],
  "extensions/critx/native-memory-config.ts": ['Bun.spawnSync([executable, ...profile === undefined ? [] : ["--profile", profile], "config", "path"],'],
};
function checkBoundary(name: string, source: string) {
  let code = new Bun.Transpiler({loader:"ts"}).transformSync(source);
  for (const allowed of programs[name] ?? []) code = code.replace(allowed,"");
  // The remaining exec calls match regular expressions, not programs.
  code = code.replace(/(?:\/[gimsuy]*|ROLE_ENTRY|TIERS_HEADER|BLOCK_HEADER|MATCH_LINE|SUBAGENT_ENTRY|SUBAGENTS_HEADER|CRITX_MODEL_ROUTES_MARKER|blockPattern\(kind\)|tokens)\.exec\(/g,"(");
  assert.doesNotMatch(code, /\b(?:child_process|spawnSync|execFile(?:Sync)?|execSync)\b|\b(?:exec|fork|spawn)\s*\(|[.[]\s*["'`]?(?:exec|fork|spawn)\b|\bBun\s*(?:\.\s*\$|\[\s*["'`]\$)|import\s*\{[^}]*\$\s*[,}]/u, name);
  assert.doesNotMatch(code, /(?:const|let|var|import)\s*\{[^}]*?(?:\b(?:spawn|exec|fork)\b|\$(?=\s*[:,}]|\s+as\b))/u,name);
  if (name === "extensions/critx/file-operations.ts") return; // Only this module owns filesystem mutators.
  // The account CLI also has a user-facing "rename" command.
  if (name === "extensions/critx/codex-accounts.ts") code = code.replaceAll("/codex rename ", "/codex ").replace(/(?<!\[)"rename"/g,'""');
  assert.doesNotMatch(code, /\b(?:writeFile|appendFile|truncate|ftruncate|rename|symlink|unlink|mkdir|rmdir|mkdtemp|chmod|fchmod|chown|fchown|lchown|lutimes|utimes|futimes|rm|cp|copyFile|createWriteStream|writev|linkSync|writeSync)(?:Sync)?\b/u,name);
  assert.doesNotMatch(code, /(?:\.\s*link\b|\blink\s*[(,}]|\[\s*["'`]link["'`]\s*\])|\bO_(?:WRONLY|RDWR|CREAT|APPEND|TRUNC)\b/u,name);
  code = code.replaceAll("process.stderr.write(", "(").replaceAll("child.stdin.write(", "(").replaceAll("captures.delete(", "(");
  assert.doesNotMatch(code, /(?:\.\s*|\[\s*["'`])(?:write|writer|delete)\b|\b(?:write|writer)\s*[(,}]|(?:const|let|var|import)\s*\{[^}]*?\b(?:write|writer|delete|link)\b/u,name);
  for (const call of code.matchAll(/\bopen(?:Sync)?\([^;]+?\);/gs)) assert.match(call[0],/\bO_RDONLY\b/,name);
}
test("only audited operations may change files in the installed OMP unit", () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  for (const name of [...new Bun.Glob("**/*.{js,ts,mjs,cjs,mts,cts}").scanSync({cwd:root}), "../../scripts/native-memory.ts"]) {
    const posixName = name.replaceAll("\\", "/");
    if (posixName.includes("node_modules/") || posixName.startsWith("fixtures/") || posixName.endsWith(".test.ts")) continue;
    checkBoundary(posixName,fs.readFileSync(path.join(root,name),"utf8"));
  }
});

test("the operation boundary rejects unlisted programs and indirect writers", () => {
  for (const source of [
    `const {rmSync} = fs; rmSync(p)`, `const erase = fs.rmSync; erase(p)`,
    `require("fs")["unlinkSync"](p)`, `(await import("fs")).promises.rename(p,q)`,
    `Bun.file(p).write(x)`, `Bun.file(p).writer()`, `Bun.file(p).delete()`,
    `const {file} = Bun; file(p).delete()`, `const {write: put} = fs; put(fd,x)`,
    `import {spawn as start} from "bun"; start(["ln",p,q])`, `const {$: shell} = Bun; shell\`rm x\``,
    `Bun.spawn(["ln",p,q])`, `spawnSync("git",[])`, `Bun.$\`rm x\``, `require("child_process").execFile("rm",[p])`,
  ]) assert.throws(() => checkBoundary("extensions/critx.ts",source),assert.AssertionError,source);
});

test("preset and settings readers reject unsafe targets by name before opening", {skip:process.platform === "win32",timeout:5000}, async t => {
  const dir = fs.mkdtempSync(path.join(tmpdir(),"critx-read-bound-"));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  const file = path.join(dir,"config.yml"), fifo = path.join(dir,"pipe"), large = path.join(dir,"large");
  assert.equal(spawnSync("mkfifo",[fifo],{timeout:2000}).status,0);
  fs.writeFileSync(large,Buffer.alloc(1024*1024+1));
  for (const target of ["/dev/zero",fifo,large,dir]) {
    fs.symlinkSync(target,file);
    // Never open the fixture FIFO, even if the pre-open check regresses.
    const open = spyOn(fs,"openSync").mockImplementation(() => { throw Error("unexpected open"); });
    try {
      const named = (e: Error) => e.message.includes(file) && /non-regular|exceed/.test(e.message);
      assert.throws(() => settingsBytes(file),named);
      assert.throws(() => readCriticStandingFallback(dir),named);
      assert.throws(() => critxReadDelegationRoutes("default",file),named);
      assert.equal(open.mock.calls.length,0);
    } finally { open.mockRestore(); }
    fs.unlinkSync(file);
  }
});

test("flush and replace failures keep the original settings and remove the temporary file", () => {
  const directory = fs.mkdtempSync(path.join(tmpdir(),"critx-durable-settings-"));
  const file = path.join(directory,"config.yml"), before = "local: preserved\n";
  try {
    fs.writeFileSync(file,before);
    assert.throws(() => ensureDirectory(file), error => diagnostic(error,"").includes(`Not a directory: ${file}`));
    for (const operation of ["fsyncSync","renameSync"] as const) {
      const fail = spyOn(fs,operation).mockImplementation(() => { throw Object.assign(new Error("disk error"),{code:"EIO"}); });
      try {
        assert.throws(() => editSettings(file,before,true,edit => edit.set(["retry","modelFallback"],false)),
          operation === "renameSync" ? (error: unknown) =>
            diagnostic(error,"").includes(`Could not replace ${file}; original preserved (EIO)`) : /disk error/);
        assert.equal(fs.readFileSync(file,"utf8"),before);
        assert.ok(!fs.readdirSync(directory).some(name => name.endsWith(".tmp")));
      } finally { fail.mockRestore(); }
    }
  } finally { fs.rmSync(directory,{recursive:true,force:true}); }
});

test("a settings create preserves a competing name and falls back only for unsupported hard links", t => {
  const dir = fs.mkdtempSync(path.join(tmpdir(),"critx-exclusive-"));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  const file = path.join(dir,"config.yml");
  const create = () => editSettings(file,undefined,true,edit => edit.set(["local"],true));
  // pi-utils uses a persistent flock file on macOS.
  const locks = process.platform === "darwin" ? ["config.yml.lock"] : [];
  const link = fs.linkSync;
  const race = spyOn(fs,"linkSync").mockImplementation((from,to) => {
    fs.writeFileSync(to,"other writer\n",{flag:"wx"}); link(from,to);
  });
  try {
    assert.throws(create,(e: Error) => e.message === `Settings changed: ${file}; rerun after the other writer finishes.`);
    assert.equal(fs.readFileSync(file,"utf8"),"other writer\n");
    assert.deepEqual(fs.readdirSync(dir).sort(),["config.yml",...locks]);
  } finally { race.mockRestore(); }
  fs.unlinkSync(file);
  for (const code of ["EACCES","ENOTSUP","EPERM"]) {
    const denied = spyOn(fs,"linkSync").mockImplementation(() => { throw Object.assign(new Error(code),{code}); });
    try {
      if (code !== "EACCES") {
        assert.ok(create()); assert.deepEqual(Bun.YAML.parse(fs.readFileSync(file,"utf8")),{local:true});
        assert.deepEqual(fs.readdirSync(dir).sort(),["config.yml",...locks]); fs.unlinkSync(file);
      } else {
        assert.throws(create,{code}); assert.deepEqual(fs.readdirSync(dir),locks);
      }
    } finally { denied.mockRestore(); }
  }
});

test("a created file with a leftover second link is flushed and names the recovery step", {skip:process.platform === "win32"}, t => {
  const dir = fs.mkdtempSync(path.join(tmpdir(),"critx-second-link-"));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  const file = path.join(dir,"config.yml");
  const unlink = spyOn(fs,"unlinkSync").mockImplementation(() => { throw Object.assign(new Error("unlink denied"),{code:"EACCES"}); });
  const fsync = fs.fsyncSync;
  let flushedDirectory = false;
  const flush = spyOn(fs,"fsyncSync").mockImplementation(fd => {
    fsync(fd);
    if (fs.fstatSync(fd).isDirectory()) flushedDirectory = true;
  });
  try {
    assert.throws(() => editSettings(file,undefined,true,edit => edit.set(["local"],true)), (error: Error) => {
      const tmp = path.join(dir,fs.readdirSync(dir).find(name => name.endsWith(".tmp"))!);
      assert.equal(fs.statSync(tmp).ino,fs.statSync(file).ino);
      return error.message.includes(`Created ${file}`) && error.message.includes(`delete ${tmp} (a second link to the new file) before the next change`);
    });
    assert.deepEqual(Bun.YAML.parse(fs.readFileSync(file,"utf8")),{local:true});
    assert.ok(flushedDirectory);
  } finally { flush.mockRestore(); unlink.mockRestore(); }
});
