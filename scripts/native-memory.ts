// Must precede any OMP module's eager dotenv loading on non-Linux.
import "../plugins/omp/extensions/critx/native-memory-provenance.ts";
import fs from "node:fs";
import { diagnostic, OperatorError, reportFailure, resultLine } from "../plugins/omp/extensions/critx/file-operations.ts";
import path from "node:path";
import { nativeMemoryEnvironmentTrusted, memoryObject, resolveOperatorAgentDirectory } from "../plugins/omp/extensions/critx/native-memory-config.ts";
import { settingsBytes } from "../plugins/omp/extensions/critx/settings-writer.ts";
import { nativeMemoryDisabled } from "../plugins/omp/extensions/critx/memory-policy.ts";
import { nativeProjectStartup, registerNativeProject, runNativeProjectBatch, type NativeMemoryHost, MAX_CURATED_BATCH_BYTES } from "../plugins/omp/extensions/critx/native-memory.ts";

// Operator CLI only; no model tool accepts registration, cwd, roots or config.
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") {
    return resultLine("Usage: bun scripts/native-memory.ts [--profile NAME] <register|status|batch REQUESTS_JSON_FILE>; run from the actual project cwd.");
  }
  let profile: string | undefined;
  if (args[0] === "--profile") {
    profile = args[1];
    if (!profile || !/^[A-Za-z0-9._-]{1,64}$/u.test(profile)) throw new OperatorError("Invalid OMP profile.");
    args.splice(0, 2);
  }
  const environment = { ...process.env, ...(profile ? { OMP_PROFILE: profile } : {}) };
  if (nativeMemoryDisabled(environment, profile)) throw new OperatorError("Protected/none/off cannot access native memory setup or state.");
  if (!nativeMemoryEnvironmentTrusted()) throw new OperatorError("Native memory setup refuses ambiguous or project-controlled directory/profile provenance.");
  const [command, input, ...extra] = args;
  if (!["register", "status", "batch"].includes(command ?? "") || extra.length || command === "batch" !== (input !== undefined)) {
    throw new OperatorError("Usage: bun scripts/native-memory.ts [--profile NAME] <register|status|batch REQUESTS_JSON_FILE>; run from the actual project cwd.");
  }
  const agentDirectory = resolveOperatorAgentDirectory(profile);
  const configName = ["config.yml", "config.yaml"].find(name => fs.lstatSync(path.join(agentDirectory, name),{throwIfNoEntry:false}));
  const source = configName && settingsBytes(path.join(agentDirectory, configName), false)?.toString("utf8");
  if (!source) throw new OperatorError("Configure the active OMP agent/profile before native project registration.");
  const config: unknown = source.trimStart().startsWith("{") ? JSON.parse(source) : Bun.YAML.parse(source);
  if (!memoryObject(config) || !memoryObject(config.memory) || config.memory.backend !== "off"
    || [environment.OMP_MEMORY_BACKEND, environment.PI_MEMORY_BACKEND].some(value => value !== undefined && value !== "off")
    || environment.PI_CONFIG_FILES?.trim()) throw new OperatorError("Operator setup requires active profile memory.backend:off and no alternate backend/config layers; launch still confirms the effective host backend.");
  const host: NativeMemoryHost = { agentDirectory, cwd: process.cwd(), backend: "off", activeProfile: profile, environment };
  const cancellation = new AbortController();
  const cancel = () => cancellation.abort();
  process.once("SIGINT", cancel); process.once("SIGTERM", cancel);
  try {
    if (command === "register") resultLine(JSON.stringify(await registerNativeProject(host, cancellation.signal)));
    else if (command === "status") {
      const startup = nativeProjectStartup(host);
      const result = await runNativeProjectBatch(host, ['{"action":"bindings"}'], cancellation.signal);
      resultLine(JSON.stringify({ ...startup, result }));
      if (!result.complete) process.exitCode = 1;
    } else {
      const requestFile = fs.openSync(input!, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      let requests: unknown;
      try {
        const stat = fs.fstatSync(requestFile);
        if (!stat.isFile() || stat.size > MAX_CURATED_BATCH_BYTES * 2 + 1024) throw new OperatorError("Original request array exceeds its bound.");
        requests = JSON.parse(fs.readFileSync(requestFile, "utf8"));
      } finally { fs.closeSync(requestFile); }
      if (!Array.isArray(requests) || requests.some(request => typeof request !== "string")) throw new OperatorError("Batch file must contain an array of original JSON strings.");
      const result = await runNativeProjectBatch(host, requests, cancellation.signal);
      resultLine(JSON.stringify(result));
      if (!result.complete) process.exitCode = 1;
    }
  } finally { process.removeListener("SIGINT", cancel); process.removeListener("SIGTERM", cancel); }
}

try { await main(); }
catch (error) {
  reportFailure("OMP native memory", diagnostic(error, "Check the active profile, original binding and request JSON. Preserve partial state; reconcile uncertain requests rather than retrying."), 1);
}
