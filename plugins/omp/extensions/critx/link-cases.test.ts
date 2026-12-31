import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { foreignLink } from "./file-operations.ts";
import { CodexAccountMetadataStore } from "./codex-accounts.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const unix = { skip: process.platform === "win32", timeout: 120000 };
const directory = (name: string) => fs.mkdirSync(name, { recursive: true });
const bits = [false, true];

test("profile writes resolve links above the managed profile directory without creating project .omp directories", unix, t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "critx-work-link-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const real = path.join(home, "storage/real");
  const linked = path.join(home, "linked");
  directory(real);
  fs.symlinkSync("storage/real", linked);
  const project = path.join(linked, "project");
  const profile = path.join(linked, "profile");
  directory(project);
  for (const args of [["--register"], ["--apply", "--preset", "default"]]) {
    const r = spawnSync(process.execPath, [path.join(root, "extensions/critx/sync-settings.ts"), ...args], {
      cwd: project,
      env: { HOME: linked, PI_CODING_AGENT_DIR: profile, PATH: process.env.PATH },
      encoding: "utf8",
      timeout: 6000,
    });
    assert.equal(r.status, 0, r.stderr);
  }
  assert.equal(fs.existsSync(path.join(real, "project/.omp")), false);
  assert.ok(fs.lstatSync(path.join(real, "profile/agents/critx-critic.md")).isSymbolicLink());
  assert.ok(fs.statSync(path.join(real, "profile/models.yml")).isFile());
  assert.equal(new CodexAccountMetadataStore(profile).saveLabel("work", 7), "created");
  assert.equal(JSON.parse(fs.readFileSync(path.join(real, "profile/critx/codex-accounts.json"), "utf8")).labels.work, 7);
  assert.equal(fs.readlinkSync(linked), "storage/real");
});

test("link table: registration preserves foreign links under shipped agent names", unix, t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "critx-links-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const install = path.join(fs.realpathSync.native(home), "install");
  const unit = path.join(install, "plugins/omp");
  const delegationDir = path.join(install, "delegation");
  fs.cpSync(root, unit, { recursive: true, filter: file => path.basename(file) !== "node_modules" });
  fs.symlinkSync(path.join(root, "extensions/node_modules"), path.join(unit, "extensions/node_modules"));
  fs.cpSync(path.resolve(root, "../../delegation"), delegationDir, { recursive: true });
  const ext = path.join(unit, "extensions");
  const profile = path.join(home, "profile");
  const sync = (...args: string[]) =>
    spawnSync(process.execPath, ["--no-env-file", path.join(ext, "critx/sync-settings.ts"), ...args], {
      cwd: home,
      env: { HOME: home, PI_CODING_AGENT_DIR: profile, PATH: process.env.PATH },
      encoding: "utf8",
      timeout: 6000,
    });
  assert.equal(sync("--register").status, 0);
  assert.equal(sync("--apply").status, 0);

  const dir = path.join(profile, "agents");
  const shipped = path.join(unit, "agents");
  const entries = ["critx-critic.md", "critx-planner.md"].map(name => ({
    name,
    source: fs.readFileSync(path.join(shipped, name)),
  }));

  for (const parent of bits) {
    if (parent) {
      const physical = path.join(home, "storage/deep/agents");
      directory(path.dirname(physical));
      fs.renameSync(dir, physical);
      fs.symlinkSync(physical, dir);
    }
    for (const absolute of bits) {
      for (const owned of bits) {
        for (const live of bits) {
          for (const isDir of bits) {
            const row = JSON.stringify({ parent, absolute, owned, live, isDir });
            const cases = entries.map(({ name, source }) => {
              const targetDir = owned ? shipped : path.join(home, "team");
              directory(targetDir);
              const target = path.join(targetDir, name);
              const file = path.join(dir, name);
              fs.rmSync(target, { force: true, recursive: true });
              if (live) {
                if (isDir) {
                  directory(target);
                  fs.writeFileSync(path.join(target, "keep"), source);
                } else {
                  fs.writeFileSync(target, source);
                }
              }
              fs.unlinkSync(file);
              const text = absolute ? target : path.relative(fs.realpathSync(dir), target);
              fs.symlinkSync(text, file);
              const message = `${file} points to ${text}, not the shipped file; remove the link to use ${path.join(shipped, name)}.`;
              return { name, source, file, text, target, message };
            });
            const preserved = () =>
              cases.forEach(({ source, file, text, target }) => {
                assert.equal(fs.readlinkSync(file), text, row);
                if (!live) assert.equal(fs.existsSync(target), false, row);
                else assert.deepEqual(fs.readFileSync(isDir ? path.join(target, "keep") : target), source, row);
              });
            try {
              for (const { name, file, message } of cases) {
                assert.equal(foreignLink(file, path.join(shipped, name)), owned ? undefined : message, row);
              }
              const r = sync("--register");
              preserved();
              assert.equal(r.status === 0, owned && live && !isDir, `${row} register: ${r.stderr}`);
              if (!owned) {
                for (const c of cases) assert.ok(r.stderr.includes(c.message), `${row}: ${r.stderr}`);
              }
            } finally {
              for (const { name, source } of entries) {
                const file = path.join(shipped, name);
                fs.rmSync(file, { recursive: true, force: true });
                fs.writeFileSync(file, source);
              }
            }
          }
        }
      }
    }
  }
});

test("linked profile directories: current checks need no write, missing entries never cross the link", unix, t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "critx-linked-dirs-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const profile = path.join(home, "agent");
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [path.join(root, "extensions/critx/sync-settings.ts"), ...args], {
      cwd: home,
      env: { HOME: home, PI_CODING_AGENT_DIR: profile, PATH: process.env.PATH },
      timeout: 5000,
      encoding: "utf8",
    });
  assert.equal(run("--register").status, 0);
  assert.equal(run("--apply").status, 0);

  for (const [dir, child, check] of [
    [profile, "config.yml", () => run("--register")],
    [path.join(profile, "agents"), "critx-critic.md", () => run("--register")],
  ] as const) {
    for (const absolute of bits) {
      const store = path.join(home, "shared");
      const target = absolute ? store : path.relative(path.dirname(dir), store);
      fs.renameSync(dir, store);
      fs.symlinkSync(target, dir);
      const file = path.join(store, child);
      const bytes = fs.readFileSync(file);
      try {
        for (const r of [check(), run("--check"), run("--apply")]) {
          assert.equal(r.status, 0, `${dir}: ${r.stderr}`);
        }
        assert.deepEqual(fs.readFileSync(file), bytes);
        fs.renameSync(file, file + ".saved");
        const refused = check();
        assert.notEqual(refused.status, 0);
        assert.ok(refused.stderr.includes(`${dir} is a link to ${target}`), refused.stderr);
        assert.equal(fs.lstatSync(file, { throwIfNoEntry: false }), undefined);
        fs.renameSync(file + ".saved", file);
        fs.renameSync(store, store + ".away");
        const broken = check();
        assert.notEqual(broken.status, 0);
        assert.ok(broken.stderr.includes(dir), broken.stderr);
        assert.equal(fs.existsSync(store), false);
        fs.renameSync(store + ".away", store);
        assert.equal(fs.readlinkSync(dir), target);
        assert.deepEqual(fs.readFileSync(file), bytes);
      } finally {
        fs.unlinkSync(dir);
        fs.renameSync(store, dir);
      }
    }
  }
});

test("link ownership follows intermediate directories before parent components", unix, t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "critx-kernel-target-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  directory(path.join(home, "shipped/nested"));
  directory(path.join(home, "project"));
  fs.symlinkSync("../shipped/nested", path.join(home, "project/hop"));
  const file = path.join(home, "project/agent.md");
  fs.symlinkSync("hop/../agent.md", file);
  for (const live of bits) {
    const shipped = path.join(home, "shipped/agent.md");
    if (live) fs.writeFileSync(shipped, "agent");
    assert.equal(foreignLink(file, shipped), undefined);
    assert.ok(foreignLink(file, path.join(home, "project/agent.md"))?.includes("hop/../agent.md"));
  }
});
