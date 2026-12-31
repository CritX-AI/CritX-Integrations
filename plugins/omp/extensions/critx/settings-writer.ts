import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import { withFileLockSync } from "@oh-my-pi/pi-utils/file-lock";
import { ensureDirectory, linkedDirectory, requireWritableDirectory, replaceFile, OperatorError } from "./file-operations.ts";

type MapValue = Record<string, any>;
const map = (v: unknown): v is MapValue => v !== null && typeof v === "object" && !Array.isArray(v);
export function unsafe(place: string): never {
  throw new OperatorError(`Cannot safely edit settings at ${place}; edit this layout by hand. Use unique keys in block mappings, plain scalars and uncommented block or one-line flow lists.`);
}
export function settingsBytes(file: string, followLink = true): Buffer | undefined {
  const st = fs.lstatSync(file, {throwIfNoEntry: false});
  if (!st) {
    const dir = linkedDirectory(path.dirname(file), path.parse(file).root);
    if (dir && !fs.statSync(dir, {throwIfNoEntry:false})?.isDirectory()) {
      throw new OperatorError(`${dir} points to ${fs.readlinkSync(dir)}; use a link to a directory or a regular directory.`);
    }
    return undefined;
  }
  if (!followLink && st.isSymbolicLink()) throw new OperatorError(`Refusing linked operator settings: ${file}; use a regular file.`);
  if (st.isSymbolicLink() && !fs.statSync(file,{throwIfNoEntry:false})) throw new OperatorError(`Broken settings link: ${file}; restore its target or use a regular file.`);
  const target = st.isSymbolicLink() ? fs.realpathSync.native(file) : file;
  const stat = st.isSymbolicLink() ? fs.statSync(target) : st;
  const check = (entry: fs.Stats) => {
    if (!entry.isFile()) throw new OperatorError(`Refusing non-regular or linked settings: ${file}; use a regular UTF-8 file.`);
    if (entry.size > 1024 * 1024) throw new OperatorError(`Settings exceed 1 MiB: ${file}; use a smaller file.`);
  };
  check(stat);
  const fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const opened = fs.fstatSync(fd);
    check(opened);
    if (stat.ino !== opened.ino || stat.dev !== opened.dev) unsafe(file);
    // Never let a growing file (or a virtual file reporting size zero) drive allocation.
    const bytes = Buffer.allocUnsafe(opened.size + 1);
    let count = 0, n: number;
    while (count < bytes.length && (n = fs.readSync(fd,bytes,count,bytes.length-count,null)) > 0) count += n;
    if (count !== opened.size) throw new OperatorError(`Settings size changed: ${file}; rerun with a stable regular file.`);
    return bytes.subarray(0,count);
  } finally { fs.closeSync(fd); }
}
export function decodeSettings(bytes: Buffer, file: string): string {
  if (bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) throw new OperatorError(`UTF-8 byte-order mark preserved: ${file}; edit by hand.`);
  let text: string;
  try { text = new TextDecoder("utf-8", {fatal:true, ignoreBOM:true}).decode(bytes); }
  catch { throw new OperatorError(`Not valid UTF-8: ${file}; edit by hand.`); }
  // A document start is legal only once, after blanks, directives and comments.
  const content = text.replace(/^(?:(?:[ \t]*(?:#[^\r\n]*)?|%[^\r\n]*)\r?\n)*(?:---(?=[ \t\r\n]|$))?/, "");
  if (/^---(?:[ \t\r\n]|$)/m.test(content)) throw new OperatorError(`Multiple YAML documents in ${file}; use one settings mapping.`);
  return text;
}
export function readSettings(file: string): string | undefined {
  const bytes = settingsBytes(file);
  return bytes && decodeSettings(bytes, file);
}
function document(source: string): MapValue {
  try {
    const doc = Bun.YAML.parse(source);
    if (doc === null && source.split(/\r?\n/).every(line => /^(?:%.*|---|\.\.\.)?[ \t]*(?:#.*)?$/.test(line))) return {};
    if (map(doc) && equal(doc, JSON.parse(JSON.stringify(doc)))) return doc;
  } catch { /* Never include a parser excerpt from a private profile. */ }
  return unsafe("document root");
}
// The verified key supplies the start. Indentation delimits a candidate; the
// isolated parse must account for every old item, including nested mappings.
function blockSequence(source: string, headEnd: number, old: unknown[], name: string) {
  const fail = () => unsafe(`${name} (use a one-line flow list or an uncommented block list)`);
  const lead = /^(?:\r?\n[ \t]*(?:#[^\r\n]*)?(?=\r?\n))*\r?\n( *)(?=-[ \t]|-\r?$)/m.exec(source.slice(headEnd));
  if (!lead || lead.index !== 0) return fail();
  const indent = lead[1]!, begin = headEnd + lead[0].length - indent.length;
  let end = begin, offset = begin;
  for (const line of source.slice(begin).split(/\r?\n/)) {
    if (line.trim() && !line.trimStart().startsWith("#")) {
      if (!line.startsWith(indent) || !/^(?:-(?:[ \t]|$)| )/.test(line.slice(indent.length))) break;
      end = offset + line.length;
    }
    offset += line.length + (source[offset + line.length] === "\r" ? 2 : 1);
  }
  const range = source.slice(begin,end);
  if (/(?:^|[ \t])#/m.test(range)) return fail(); // Never discard an interior comment.
  try { if (equal(Bun.YAML.parse(range),old)) return {begin,end,indent}; } catch {}
  return fail();
}
type Splice = {start: number; end: number; bytes: Buffer};
export type Block = {start: number; end: number; render(indent: string, eol: string): string};
type Key = {keys: string[]; value: unknown; block?: Block};
const at = (doc: MapValue, keys: string[]) => keys.reduce((v, k) => map(v) && Object.hasOwn(v, k) ? v[k] : undefined, doc);
const segment = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const scalar = (v: unknown) => typeof v === "string" && /^[a-z][a-z0-9-]*$/.test(v) && Bun.YAML.parse(v) === v ? v : JSON.stringify(v);

// Bun supplies the YAML values but not their offsets. A candidate key is an address
// only if renaming that token parses to exactly the expected renamed document.
function locate(source: string, doc: MapValue, keys: string[], json: boolean) {
  const key = keys.at(-1)!;
  const token = `(?:${segment(JSON.stringify(key))}|'${segment(key)}'|${segment(key)})`;
  const pattern = new RegExp(json ? `(${segment(JSON.stringify(key))})\\s*:` : `^( *)(${token})[ \\t]*:`, "gm");
  const probe = `critx-${randomUUID()}`;
  const expected = JSON.parse(JSON.stringify(doc));
  const parent = at(expected, keys.slice(0,-1));
  parent[probe] = parent[key]; delete parent[key];
  for (const m of source.matchAll(pattern)) {
    const indent = json ? "" : m[1]!;
    const start = m.index! + indent.length;
    const end = start + m[json ? 1 : 2]!.length;
    try {
      if (equal(Bun.YAML.parse(source.slice(0,start) + JSON.stringify(probe) + source.slice(end)), expected)) {
        return {indent, start, colon: m.index! + m[0].length};
      }
    } catch { /* Not this path. */ }
  }
  return unsafe(keys.join("."));
}
// A JSON value ends at the first complete token or balanced collection.
function jsonEnd(source: string, start: number): number {
  const tokens = /"(?:\\.|[^"\\])*"|[\[\]{}]|[^\s,\[\]{}:]+|[,:]|\s+/gy;
  tokens.lastIndex = start;
  let depth = 0, m;
  while ((m = tokens.exec(source))) {
    if (/^[{\[]$/.test(m[0])) depth++;
    if (/^[}\]]$/.test(m[0])) depth--;
    if (!depth) return tokens.lastIndex;
  }
  return unsafe("JSON value");
}
export class SettingsEdit {
  readonly source: string;
  readonly doc: MapValue;
  private changes: Key[] = [];
  private preset?: string;
  replacePreset(marker: string, body: string) {
    const hash = (s: string) => createHash("sha256").update(s).digest("hex");
    const end = this.source.indexOf("\n") + 1;
    if (this.exists && this.source.slice(0,end) !== `${marker}${hash(this.source.slice(end))}\n`) unsafe(this.file);
    if (this.exists && this.source.endsWith("\n") !== body.endsWith("\n")) unsafe(this.file);
    this.preset = `${marker}${hash(body)}\n${body}`;
    if (!equal(document(this.preset),document(body))) unsafe(this.file);
  }
  constructor(readonly bytes: Buffer, readonly file: string, private readonly exists = true) {
    this.source = decodeSettings(bytes, file);
    this.doc = document(this.source);
  }
  set(path: string[], value: unknown, block?: Block) { this.changes.push({keys:path, value, block}); }
  finish(): Buffer {
    if (this.preset !== undefined) return Buffer.from(this.preset);
    const {source, doc} = this;
    const eol = source.match(/\r?\n/)?.[0] ?? "\n";
    const splices: Splice[] = [];
    const replace = (a: number, b: number, text: string) => splices.push({start:Buffer.byteLength(source.slice(0,a)), end:Buffer.byteLength(source.slice(0,b)), bytes:Buffer.from(text)});
    let json = false;
    if (source.trimStart().startsWith("{")) try { JSON.parse(source); json = true; } catch {}
    const expected = JSON.parse(JSON.stringify(doc));
    const insert = (keys: string[], changes: Key[], depth: number) => {
      const parent = at(doc, keys);
      const name = changes[0]!.keys.join(".");
      let indent = "", step = "  ", pos = 0;
      if (json) {
        if (changes.some(c => c.block)) unsafe(name);
        pos = keys.length ? locate(source, doc, keys, true).colon : 0;
        pos += source.slice(pos).match(/^\s*\{/)?.[0].length ?? unsafe(name);
      } else if (keys.length) {
        const head = locate(source, doc, keys, false);
        const tail = /^[ \t]*(?:#[^\r\n]*)?(?:\r?\n|$)/.exec(source.slice(head.colon));
        if (!tail || !map(parent) && parent !== null) unsafe(name);
        pos = head.colon + tail[0].length;
        if (pos === source.length && !source.endsWith("\n")) unsafe(name);
        const child = /^( *)(?![ #\t\r\n])\S/m.exec(source.slice(pos));
        if (child && child[1]!.length > head.indent.length) step = child[1]!.slice(head.indent.length);
        indent = head.indent + step;
      } else if (!json && source.trimStart().startsWith("{")) unsafe(name);
      else {
        // Leave the preamble at the head, but never split a marked route block.
        pos = /^(?:(?:%[^\r\n]*|---[ \t]*(?:#[^\r\n]*)?|[ \t]*(?:#(?! critx:)[^\r\n]*)?)\r?\n)*/.exec(source)![0].length;
        if (/^(?:---|%YAML)(?:[ \t]|$)/.test(source.slice(pos))) unsafe("document marker; put it on its own line before the mapping");
      }
      function entries(group: Key[], i: number, pad: string): string {
        const parts = [];
        for (const k of new Set(group.map(c => c.keys[i]!))) {
          const branch = group.filter(c => c.keys[i] === k), leaf = branch.find(c => c.keys.length === i+1);
          if (json) parts.push(`${JSON.stringify(k)}:${leaf ? JSON.stringify(leaf.value) : `{${entries(branch,i+1,"")}}`}`);
          else parts.push(leaf?.block ? leaf.block.render(pad,eol) : leaf ? `${pad}${k}: ${scalar(leaf.value)}${eol}` : `${pad}${k}:${eol}${entries(branch,i+1,pad+step)}`);
        }
        return parts.join(json ? "," : "");
      }
      let text = entries(changes,depth,indent);
      if (json && Object.keys(parent).length) text += ",";
      replace(pos,pos,text);
    };
    const walk = (keys: string[], changes: Key[]) => {
      const i = keys.length, missing: Key[] = [];
      for (const k of new Set(changes.map(c => c.keys[i]!))) {
        const branch = changes.filter(c => c.keys[i] === k), path = [...keys,k];
        const old = at(doc,path), leaf = branch.find(c => c.keys.length === path.length);
        if (old === undefined) { missing.push(...branch); continue; }
        if (!leaf) {
          if (!map(old) && old !== null) unsafe(path.join("."));
          walk(path,branch);
          continue;
        }
        if (leaf.block) {
          const {start,end,render} = leaf.block;
          if (end <= start) unsafe(path.join("."));
          const text = render(/^ */.exec(source.slice(start))![0], eol);
          if (source.slice(start,end) !== text) replace(start,end,text);
        } else if (!equal(old,leaf.value)) {
          const loc = locate(source,doc,path,json);
          const start = loc.colon + /^[ \t]*/.exec(source.slice(loc.colon))![0].length;
          if (json) replace(start,jsonEnd(source,start),JSON.stringify(leaf.value));
          else {
            const line = source.slice(start).split(/\r?\n/,1)[0]!;
            if (Array.isArray(old) && Array.isArray(leaf.value) && /^(?:#.*)?$/.test(line)) {
              const sequence = blockSequence(source,start + line.length,old,path.join("."));
              const {begin,end,indent} = sequence;
              const text = leaf.value.length ? leaf.value.map(item => `${indent}- ${scalar(item)}`).join(eol)
                : `${indent.length > loc.indent.length ? indent : loc.indent + "  "}[]`;
              replace(begin,end,text);
              continue;
            }
            const token = /^((?:"(?:\\.|[^"\\])*"|'(?:''|[^'])*'|[^\s#&*!|>'"\[\]{}]+|\[[^#\r\n]*\]))(?:[ \t]+#.*|[ \t]*)$/.exec(line);
            if (!token || !equal(Bun.YAML.parse(token[1]!),old)) unsafe(path.join("."));
            replace(start,start+token[1]!.length,scalar(leaf.value));
          }
        }
      }
      if (missing.length) insert(keys,missing,i);
    };
    for (const {keys,value} of this.changes) {
      let parent = expected;
      for (const key of keys.slice(0,-1)) {
        if (!Object.hasOwn(parent,key) || parent[key] === null) parent[key] = {};
        if (!map(parent[key])) unsafe(keys.join("."));
        parent = parent[key];
      }
      parent[keys.at(-1)!] = value;
    }
    walk([],this.changes);
    if (splices.length && /[\r\n]/.test(source.split(eol).join(""))) unsafe("mixed line endings");
    const pieces: Buffer[] = [];
    let end = 0;
    for (const s of splices.sort((a,b) => a.start-b.start || a.end-b.end)) {
      if (s.start < end || s.end > this.bytes.length) unsafe("overlapping edits");
      pieces.push(this.bytes.subarray(end,s.start),s.bytes); end = s.end;
    }
    let result = Buffer.concat([...pieces,this.bytes.subarray(end)]);
    if (this.exists && !source && result.at(-1) === 10) {
      if (/# critx:end-(model|subagent)-routes\n$/.test(result.toString("utf8"))) unsafe("route end marker at end of file");
      result = result.subarray(0,result.length-1);
    }
    const place = this.changes.map(c => c.keys.join(".")).join(", ");
    if (source && (source.endsWith("\n") !== (result.at(-1) === 10))) unsafe(place);
    let after;
    try { after = document(result.toString("utf8")); } catch { unsafe(place); }
    if (!equal(expected,after)) {
      const keys: string[] = [];
      let left = expected, right = after;
      while (map(left) && map(right)) {
        const key = [...Object.keys(left),...Object.keys(right)].find(k => !equal(left[k],right[k]));
        if (key === undefined) break;
        keys.push(key); left = left[key]; right = right[key];
      }
      unsafe(keys.join(".") || place);
    }
    return result;
  }
}

// Checks and commands plan against the same bytes; a stale plan is never rebased.
export function editSettings(file: string, before: string | undefined, apply: boolean, plan: (edit: SettingsEdit) => void, base = path.dirname(file)): boolean {
  const run = () => {
    const current = settingsBytes(file);
    const st = fs.lstatSync(file,{throwIfNoEntry:false});
    const unchanged = (data: Buffer | undefined) => data === undefined ? before === undefined : before !== undefined && data.equals(Buffer.from(before));
    if (!unchanged(current)) throw new OperatorError(`Settings changed: ${file}; rerun after the other writer finishes.`);
    const edit = new SettingsEdit(current ?? Buffer.alloc(0),file,current !== undefined);
    plan(edit);
    const result = edit.finish();
    if (result.equals(edit.bytes)) return false;
    requireWritableDirectory(path.dirname(file), base);
    if (st && (!st.isFile() || st.nlink !== 1)) throw new OperatorError(`Refusing non-regular or linked settings: ${file}${st.isSymbolicLink() ? ` points to ${fs.readlinkSync(file)}` : ""}; use a regular single-link file for changes.`);
    if (st && !(st.mode & 0o222)) throw new OperatorError(`Read-only settings: ${file}; edit by hand.`);
    if (apply) {
      replaceFile(file,result,st ? st.mode & 0o7777 : 0o600,st !== undefined,() => {
        const again = settingsBytes(file), now = fs.lstatSync(file,{throwIfNoEntry:false});
        if (now && (!now.isFile() || now.nlink !== 1) || !unchanged(again) || st?.ino !== now?.ino || st?.dev !== now?.dev || st?.mode !== now?.mode) throw new OperatorError(`Settings changed: ${file}; rerun after the other writer finishes.`);
      }, base);
    }
    return true;
  };
  const dir = path.dirname(file);
  // A lock may itself create a sibling. Plan without one on read-only paths.
  if (!apply || linkedDirectory(dir, base)) return run();
  ensureDirectory(dir, base);
  return withFileLockSync(path.join(fs.realpathSync(dir), path.basename(file)), run);
}
