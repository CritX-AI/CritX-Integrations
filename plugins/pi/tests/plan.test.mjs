import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { editedPlan, planNotice } from "../extensions/plan.ts";
import { mutation } from "../extensions/worktree.ts";

function setEnv(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }
}

test("Pi accepts either workspace prefix and rejects links inside the root", {
  skip: !process.env.CRITX_QUALIFICATION_WORKFLOW && "requires Workflow host hooks",
}, t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-root-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "root"), alias = join(dir, "alias");
  mkdirSync(root);
  symlinkSync(root, alias, "junction");
  setEnv(t, { CRITX_HOOKS: "on", PATH: dirname(process.env.CRITX_QUALIFICATION_WORKFLOW) + delimiter + process.env.PATH });
  const report = path => mutation({ toolName: "edit", input: { path } }, alias, false);
  report(join(alias, "first"));
  report(join(root, "second"));
  symlinkSync(dir, join(root, "link"), "junction");
  assert.throws(() => report(join(alias, "link", "other")));
  assert.deepEqual(JSON.parse(readFileSync(join(root, ".critx/cache/affected.json"))).keys, ["first", "second"]);
});

test("Pi checks only saved plans, strips runner prose and preserves the edit", async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-plan-")));
  const cwd = process.cwd();
  t.after(() => { process.chdir(cwd); rmSync(dir, { recursive: true, force: true }); });
  process.chdir(dir);
  const plan = JSON.stringify({ format: "critx.plan/1" });
  const path = "saved plan.json";
  writeFileSync(path, plan);
  if (process.platform === "win32") {
    copyFileSync(process.execPath, "critx-runners.exe");
  } else {
    // Run `node check RECORD` in the fixture directory without relocating Node on macOS.
    const node = process.execPath.replaceAll("'", "'\\''");
    writeFileSync("critx-runners", `#!/bin/sh\nexec '${node}' "$@"\n`, { mode: 0o755 });
  }
  setEnv(t, { CRITX_HOOKS: "", PATH: ["", ".", "bin"].join(delimiter) });
  assert.match((await planNotice(path, dir, true)).text, /absolute PATH/);
  process.env.PATH += delimiter + dir;
  writeFileSync("check", `require("node:assert/strict").deepEqual(process.argv.slice(2), [${JSON.stringify(join(dir, path))}]);
    console.error(JSON.stringify({exit:2,detail:{refusals:[{code:"binding_mismatch",key:"repo/lib.rs",pointer:"/scope",message:"private"}]}})); process.exitCode = 2;`);
  const edit = { toolName: "edit", isError: false, input: { path } };
  for (const toolName of ["write", "edit"]) {
    const notice = await editedPlan({ ...edit, toolName }, dir);
    assert.equal(notice.level, "warning");
    assert.match(notice.text, /binding_mismatch repo\/lib.rs \/scope/);
    assert.doesNotMatch(notice.text, /private/);
  }
  assert.equal(readFileSync(path, "utf8"), plan);
  for (const first of [{}, { code: "bad code", key: "../private", pointer: "private" }]) {
    const empty = `console.log(JSON.stringify({exit:2,detail:{refusals:[${JSON.stringify(first)}]}})); process.exitCode = 2;`;
    writeFileSync("check", empty);
    const notice = await editedPlan(edit, dir);
    assert.match(notice.text, /critx-runners check RECORD/);
    assert.doesNotMatch(notice.text, /private/);
    writeFileSync("check", empty + 'console.error(JSON.stringify({exit:2,error:{code:"binding_mismatch"}}));');
    assert.match((await editedPlan(edit, dir)).text, /binding_mismatch/);
  }
  for (const change of [{ isError: true }, { toolName: "read" }, { input: {} }]) {
    assert.equal(await editedPlan({ ...edit, ...change }, dir), undefined);
  }
  process.env.CRITX_HOOKS = "off";
  assert.equal(await editedPlan(edit, dir), undefined);
  delete process.env.CRITX_HOOKS;
  writeFileSync("check", "console.log('x'.repeat(65537));");
  assert.match((await planNotice(path, dir, true)).text, /could not be examined/);
  writeFileSync("check", "");
  assert.equal((await planNotice(path, dir, true)).level, "info");
  writeFileSync(path, "{}");
  assert.match((await planNotice(path, dir, true)).text, /critx.plan/);
});
