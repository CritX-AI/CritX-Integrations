import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileEvent } from "./worktree.ts";

const binary = process.env.CRITX_QUALIFICATION_WORKFLOW;
test("OMP rebases file and move destinations and accepts a null move", { skip: !binary }, t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omp-edit-")));
  const previous = process.env.PATH;
  t.after(() => { process.env.PATH = previous; rmSync(dir, { recursive: true, force: true }); });
  process.env.PATH = dirname(binary!) + delimiter + previous;
  const root = join(dir, "project"), alias = join(dir, "alias");
  mkdirSync(root);
  symlinkSync(root, alias, "junction");
  const report = (input: unknown) => fileEvent({ toolName: "edit", input }, alias, false);
  report({ path: join(alias, "first"), move: null });
  report({ path: join(root, "second"), move: "third" });
  symlinkSync(dir, join(root, "link"), "junction");
  for (const invalid of [null, [], 1, { path: "link/other" }, { path: "../other" }]) assert.throws(() => report(invalid));
  assert.deepEqual(JSON.parse(readFileSync(join(root, ".critx/cache/affected.json"), "utf8")).keys, ["first", "second", "third"]);
});
