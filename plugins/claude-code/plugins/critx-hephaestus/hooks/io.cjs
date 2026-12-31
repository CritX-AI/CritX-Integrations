// Both hooks accept only bounded UTF-8 data and absolute PATH directories.
const fs = require('node:fs');
const path = require('node:path');

function readFrame(fd, maxInput) {
  const chunks = [];
  let size = 0;
  for (;;) {
    const chunk = Buffer.allocUnsafe(65536);
    const count = fs.readSync(fd, chunk);
    if (!count) return {size, text: new TextDecoder('utf-8', {fatal:true}).decode(Buffer.concat(chunks, size))};
    size += count;
    if (size > maxInput) return null;
    chunks.push(chunk.subarray(0, count));
  }
}

function readInput(fd, maxInput) {
  return readFrame(fd, maxInput)?.text ?? null;
}

function executable(name, rawPath = process.env.PATH || '', platform = process.platform, ops = fs) {
  const win = platform === 'win32';
  const delim = win ? ';' : path.delimiter;
  const p = win ? path.win32 : path;
  const exe = win ? name + '.exe' : name;
  for (let dir of rawPath.split(delim)) {
    if (!dir) continue;
    if (win && dir.length >= 2 && dir.startsWith('"') && dir.endsWith('"')) {
      dir = dir.slice(1, -1);
      if (!dir) continue;
    }
    if (!p.isAbsolute(dir) || (win && !/^(?:[a-zA-Z]:[\\/]|\\\\)/.test(dir))) continue;
    const candidate = p.join(dir, exe);
    try {
      ops.accessSync(candidate, fs.constants.X_OK);
      if (ops.statSync(candidate).isFile()) return candidate;
    } catch { continue; }
  }
  return undefined;
}

module.exports = { readFrame, readInput, executable };
