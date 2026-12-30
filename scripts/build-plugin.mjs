// Build the Claude Code plugin's zip (issue #559).
//
//   node scripts/build-plugin.mjs [--out DIR] [--version V]
//
// It stages the plugin in <out>/agent-notebook-plugin-<V>/ (a folder that
// `claude --plugin-dir` can load) and writes next to it
//   agent-notebook-plugin-<V>.zip          the same files, zipped
//   agent-notebook-plugin-<V>.zip.sha256   in `sha256sum` format
// and prints "<sha256>  <zip name>". <out> defaults to build/plugin, V to the
// version in package.json. --version exists for test fixtures only.
//
// The build must be repeatable: the same inputs give the same bytes on any
// machine, so anyone can rebuild a tag and compare the checksum. That is why this
// file writes the zip itself instead of calling `zip`: no timestamps, no file
// system modes, entries in a fixed order, and no external tool whose version
// changes the bytes. Text inputs are read with CRLF turned into LF, because a
// Windows checkout turns them into CRLF and the bytes would otherwise differ.
//
// It needs dist/ (run `npm run build` first) and imports only node:* modules:
// it is part of neither the npm package nor the zip.
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// The launcher for Windows. It is generated here, not stored, because the repo has no
// .gitattributes and an autocrlf checkout would rewrite a stored copy. `setlocal` and
// NoDefaultCurrentDirectoryInExePath stop cmd.exe from running a node.exe or node.cmd
// planted in the current folder.
const NB_CMD = ['@echo off', 'setlocal', 'set NoDefaultCurrentDirectoryInExePath=1', 'node "%~dp0..\\dist\\cli.js" %*', 'exit /b %errorlevel%', ''].join('\r\n');

const EXEC = 0o100755;
const FILE = 0o100644;
// Unix modes come from this table, never from the file system: a Windows checkout has no exec bits.
const EXEC_NAMES = new Set(['bin/nb', 'dist/cli.js']);

function fail(message) {
  process.stderr.write(`build-plugin: ${message}\n`);
  process.exit(1);
}

// ---- inputs ---------------------------------------------------------------------

/** A text input as a Buffer: valid UTF-8 only, CRLF turned into LF. */
function text(path) {
  let s;
  try {
    s = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path));
  } catch (err) {
    fail(`${path} is not valid UTF-8 text (${err instanceof Error ? err.message : err})`);
  }
  return Buffer.from(s.replace(/\r\n/g, '\n'), 'utf-8');
}

/** The relative paths of all regular files under `dir`, `/`-separated; symlinks are refused. */
function walk(dir, prefix = '') {
  const out = [];
  for (const name of readdirSync(dir)) {
    const rel = prefix + name;
    const full = join(dir, name);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) fail(`refusing symlink ${JSON.stringify(rel)} in ${dir}`);
    else if (st.isDirectory()) out.push(...walk(full, rel + '/'));
    else if (st.isFile()) out.push(rel);
    else fail(`refusing non-regular file ${JSON.stringify(rel)} in ${dir}`);
  }
  return out;
}

/** Error message if an archive entry name could leave its folder or cannot exist on Windows, else null. */
export function validateEntryName(name) {
  if (name.includes('\0')) return 'it has a NUL byte';
  if (name.includes('\\')) return 'it has a backslash';
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) return 'it is an absolute path';
  if (name.includes(':')) return 'it has a colon';
  if (/[<>"|?*]/.test(name)) return 'it has a character forbidden on Windows';
  if (/[\x00-\x1f\x7f]/.test(name)) return 'it has a control character';
  for (const seg of name.split('/')) {
    if (seg === '' || seg === '.' || seg === '..') return `it has a "${seg}" segment`;
    // CON, PRN, AUX, NUL, CONIN$, CONOUT$, COM1-9/COM¹-³, LPT1-9/LPT¹-³,
    // with any extension or trailing dots/spaces, in any letter case.
    if (/^(con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9\u00b9\u00b2\u00b3])[. ]*(\..*)?$/i.test(seg.replace(/[. ]+$/, ''))) {
      return `"${seg}" is a reserved name on Windows`;
    }
    if (/[. ]$/.test(seg)) return `"${seg}" ends with a dot or space`;
  }
  return null;
}

/** Refuse an entry name that would unpack outside its folder or cannot exist on Windows. */
function checkName(name) {
  const why = validateEntryName(name);
  if (why !== null) fail(`refusing entry name ${JSON.stringify(name)}: ${why}`);
}

// ---- the zip writer: STORE only, so there is nothing to vary ------------------------

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}
export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const MAX_UNCOMPRESSED = 64 * 1024 * 1024;
const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true });

/**
 * Read a zip archive (stored and deflated entries) into a Map of entry name to Buffer,
 * rejecting malformed EOCDs, multi-disk/zip64 headers, duplicate or unsafe names, symlinks,
 * local/central metadata mismatches, overlapping entries, wrong sizes/CRCs, and zip bombs.
 */
export function readZip(buf, maxUncompressed = MAX_UNCOMPRESSED) {
  if (typeof maxUncompressed !== 'number' || !Number.isFinite(maxUncompressed) || maxUncompressed < 0) {
    throw new RangeError(`maxUncompressed must be a non-negative finite number, got ${maxUncompressed}`);
  }
  if (buf.length < 22) throw new Error('not a zip file (no end-of-central-directory record)');
  const minEocd = Math.max(0, buf.length - 22 - 65535);
  let eocd = -1;
  for (let pos = buf.length - 22; pos >= minEocd; pos--) {
    if (buf.readUInt32LE(pos) !== 0x06054b50) continue;
    const commentLen = buf.readUInt16LE(pos + 20);
    if (pos + 22 + commentLen === buf.length) {
      eocd = pos;
      break;
    }
  }
  if (eocd < 0) throw new Error('not a zip file (no end-of-central-directory record)');
  const diskNumber = buf.readUInt16LE(eocd + 4);
  const cdDisk = buf.readUInt16LE(eocd + 6);
  const entriesOnDisk = buf.readUInt16LE(eocd + 8);
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (diskNumber !== 0 || cdDisk !== 0 || entriesOnDisk !== count || count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error('unsupported multi-disk or zip64 archive');
  }
  let p = cdOffset;
  const files = new Map();
  const filePaths = new Set();
  const dirPaths = new Set();
  const explicitDirs = new Set();
  const ranges = [];
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (p < 0 || p + 46 > buf.length) throw new Error('truncated zip central directory header');
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('corrupt zip central directory');
    const gpFlags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const diskStart = buf.readUInt16LE(p + 34);
    const extAttr = buf.readUInt32LE(p + 38);
    const local = buf.readUInt32LE(p + 42);
    const nameEnd = p + 46 + nameLen;
    const next = nameEnd + extraLen + commentLen;
    if (nameEnd > buf.length || next > buf.length || next > eocd) throw new Error('truncated zip central directory entry');
    if (diskStart !== 0) throw new Error('unsupported multi-disk zip entry');
    if (csize === 0xffffffff || usize === 0xffffffff) throw new Error('unsupported zip64 entry');
    if ((gpFlags & 0x41) !== 0) throw new Error('unsupported encrypted zip entry');
    if ((gpFlags & 0x8) !== 0) throw new Error('unsupported zip data descriptor flag');
    const nameBuf = buf.subarray(p + 46, nameEnd);
    if ((gpFlags & UTF8_FLAG) === 0) {
      for (const byte of nameBuf) {
        if (byte >= 0x80) throw new Error('zip entry name has non-ASCII bytes without UTF-8 flag (bit 11)');
      }
    }
    let name;
    try {
      name = UTF8_FATAL.decode(nameBuf);
    } catch {
      throw new Error('zip entry name is not valid UTF-8');
    }
    const isDir = name.endsWith('/');
    const cleanName = isDir ? name.slice(0, -1) : name;
    const nameErr = validateEntryName(cleanName);
    if (nameErr !== null) throw new Error(`refusing zip entry ${JSON.stringify(name)}: ${nameErr}`);
    const mode = extAttr >>> 16;
    const fileType = mode & 0o170000;
    if (fileType === 0o120000) throw new Error(`refusing symlink zip entry ${name}`);
    if (isDir) {
      if (fileType !== 0 && fileType !== 0o040000) {
        throw new Error(`refusing non-directory zip entry ${name} (mode 0o${mode.toString(8)})`);
      }
    } else if (fileType !== 0 && fileType !== 0o100000) {
      throw new Error(`refusing non-regular zip entry ${name} (mode 0o${mode.toString(8)})`);
    }
    if (files.has(name)) throw new Error(`duplicate zip entry ${name}`);
    const lower = cleanName.normalize('NFC').toLowerCase().normalize('NFC');
    if (isDir) {
      if (explicitDirs.has(lower)) throw new Error(`duplicate zip entry ${name}`);
      if (filePaths.has(lower)) throw new Error(`zip entry ${name} collides with a file path`);
    } else {
      if (filePaths.has(lower)) throw new Error(`duplicate zip entry ${name}`);
      if (dirPaths.has(lower)) throw new Error(`zip entry ${name} collides with a directory path`);
    }
    const parts = lower.split('/');
    let prefix = '';
    for (let j = 0; j < parts.length - 1; j++) {
      prefix = j === 0 ? parts[j] : `${prefix}/${parts[j]}`;
      if (filePaths.has(prefix)) throw new Error(`zip entry ${name} collides with a file path`);
      dirPaths.add(prefix);
    }
    if (isDir) {
      explicitDirs.add(lower);
      dirPaths.add(lower);
    } else {
      filePaths.add(lower);
    }
    if (local < 0 || local + 30 > buf.length) throw new Error(`truncated zip local header for ${name}`);
    if (buf.readUInt32LE(local) !== 0x04034b50) throw new Error(`corrupt zip local header for ${name}`);
    const lFlags = buf.readUInt16LE(local + 6);
    const lMethod = buf.readUInt16LE(local + 8);
    const lCrc = buf.readUInt32LE(local + 14);
    const lCsize = buf.readUInt32LE(local + 18);
    const lUsize = buf.readUInt32LE(local + 22);
    const lNameLen = buf.readUInt16LE(local + 26);
    const lExtraLen = buf.readUInt16LE(local + 28);
    const start = local + 30 + lNameLen + lExtraLen;
    if (start < 0 || start > buf.length || start + csize > buf.length) throw new Error(`truncated zip entry ${name}`);
    if (local >= cdOffset || start + csize > cdOffset) throw new Error(`zip entry ${name} overlaps central directory`);
    if (!buf.subarray(local + 30, local + 30 + lNameLen).equals(nameBuf)) {
      throw new Error(`zip local/central name mismatch for ${name}`);
    }
    if (lFlags !== gpFlags || lMethod !== method || lCrc !== crc || lCsize !== csize || lUsize !== usize) {
      throw new Error(`zip local/central metadata mismatch for ${name}`);
    }
    const raw = buf.subarray(start, start + csize);
    if (method !== 0 && method !== 8) throw new Error(`zip entry ${name} uses compression method ${method}`);
    const remaining = maxUncompressed - total;
    let data;
    if (method === 0) {
      if (csize !== usize) throw new Error(`zip entry ${name} stored size mismatch`);
      if (raw.length > remaining) throw new Error(`zip entry ${name} exceeds uncompressed size limit of ${maxUncompressed} bytes`);
      data = raw;
    } else {
      try {
        data = inflateRawSync(raw, { maxOutputLength: Math.max(1, remaining) });
      } catch (err) {
        if (err && typeof err === 'object' && err.code === 'ERR_BUFFER_TOO_LARGE') {
          throw new Error(`zip entry ${name} exceeds uncompressed size limit of ${maxUncompressed} bytes`);
        }
        throw err;
      }
      if (data.length > remaining) throw new Error(`zip entry ${name} exceeds uncompressed size limit of ${maxUncompressed} bytes`);
    }
    if (data.length !== usize) throw new Error(`zip entry ${name} uncompressed size mismatch`);
    if (isDir && data.length !== 0) throw new Error(`zip directory entry ${name} has non-empty body`);
    if (crc32(data) !== crc) throw new Error(`zip entry ${name} CRC-32 mismatch`);
    ranges.push([local, start + csize]);
    total += data.length;
    files.set(name, data);
    p = next;
  }
  if (cdOffset > eocd || cdSize > eocd - cdOffset) throw new Error('truncated zip central directory header');
  if (p !== cdOffset + cdSize) throw new Error('corrupt zip central directory size');
  if (cdOffset + cdSize !== eocd) throw new Error('corrupt zip central directory offset');
  ranges.sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < ranges.length; i++) {
    if (ranges[i][0] < ranges[i - 1][1]) throw new Error('overlapping zip entries');
  }
  return files;
}

const DOS_DATE_1980_01_01 = 0x21; // year 1980 (0), month 1, day 1; the time stays 00:00:00
const UTF8_FLAG = 0x0800; // general-purpose bit 11: names are UTF-8

/** entries: [{ name, data: Buffer, mode }]. No directory entries and no extra fields. */
function zip(entries) {
  const sorted = [...entries].sort((a, b) => Buffer.compare(Buffer.from(a.name, 'utf-8'), Buffer.from(b.name, 'utf-8')));
  const local = [];
  const central = [];
  let offset = 0;
  for (const e of sorted) {
    const name = Buffer.from(e.name, 'utf-8');
    const crc = crc32(e.data);
    const size = e.data.length;

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); // local file header
    lh.writeUInt16LE(10, 4); // version needed: 1.0
    lh.writeUInt16LE(UTF8_FLAG, 6);
    lh.writeUInt16LE(0, 8); // method 0: stored
    lh.writeUInt16LE(0, 10); // time
    lh.writeUInt16LE(DOS_DATE_1980_01_01, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(size, 18); // compressed size
    lh.writeUInt32LE(size, 22);
    lh.writeUInt16LE(name.length, 26);
    lh.writeUInt16LE(0, 28); // extra field length
    local.push(lh, name, e.data);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); // central directory header
    ch.writeUInt16LE((3 << 8) | 20, 4); // made by: Unix, spec 2.0
    ch.writeUInt16LE(10, 6);
    ch.writeUInt16LE(UTF8_FLAG, 8);
    ch.writeUInt16LE(0, 10);
    ch.writeUInt16LE(0, 12);
    ch.writeUInt16LE(DOS_DATE_1980_01_01, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(size, 20);
    ch.writeUInt32LE(size, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE((e.mode << 16) >>> 0, 38); // external attributes: the Unix mode
    ch.writeUInt32LE(offset, 42);
    central.push(ch, name);
    offset += 30 + name.length + size;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); // end of central directory
  end.writeUInt16LE(sorted.length, 8);
  end.writeUInt16LE(sorted.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, dir, end]);
}

// ---- main ------------------------------------------------------------------------

function main(argv) {
  let out = join(ROOT, 'build', 'plugin');
  let version;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out' && argv[i + 1] !== undefined) out = resolve(argv[++i]);
    else if (argv[i] === '--version' && argv[i + 1] !== undefined) version = argv[++i];
    else fail(`unknown argument ${JSON.stringify(argv[i])} (usage: node scripts/build-plugin.mjs [--out DIR] [--version V])`);
  }
  const pkg = JSON.parse(text(join(ROOT, 'package.json')).toString('utf-8'));
  version ??= pkg.version;
  if (!/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(version)) fail(`${JSON.stringify(version)} is not a version`);
  if (!existsSync(join(ROOT, 'dist', 'cli.js'))) fail('dist/cli.js is missing: run `npm run build` first');

  const files = new Map(); // entry name -> Buffer
  const add = (name, data) => {
    checkName(name);
    if (files.has(name)) fail(`entry ${JSON.stringify(name)} is listed twice`);
    files.set(name, Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf-8'));
  };
  const json = (value) => JSON.stringify(value, null, 2) + '\n';

  const manifest = JSON.parse(text(join(ROOT, 'plugin', '.claude-plugin', 'plugin.json')).toString('utf-8'));
  const { name: pluginName, ...rest } = manifest;
  add('.claude-plugin/plugin.json', json({ name: pluginName, version, ...rest }));
  add('package.json', json({ name: pkg.name, version, type: 'module', engines: pkg.engines, license: pkg.license }));
  add('LICENSE', text(join(ROOT, 'LICENSE')));
  add('CHANGELOG.md', text(join(ROOT, 'CHANGELOG.md'))); // `nb status` reads ../CHANGELOG.md next to dist/ for the release date
  add('bin/nb', text(join(ROOT, 'plugin', 'bin', 'nb')));
  add('bin/nb.cmd', NB_CMD); // CRLF on purpose: the one file that keeps it
  for (const f of walk(join(ROOT, 'dist')).filter((f) => f.endsWith('.js'))) add(`dist/${f}`, text(join(ROOT, 'dist', f)));
  for (const f of ['nb-claude-hook.mjs', 'nb-hook-entry.cjs']) add(`examples/hooks/claude-code/${f}`, text(join(ROOT, 'examples', 'hooks', 'claude-code', f)));
  add('hooks/hooks.json', text(join(ROOT, 'plugin', 'hooks', 'hooks.json')));
  const skill = text(join(ROOT, 'plugin', 'skills', 'agent-notebook', 'SKILL.md')).toString('utf-8').replaceAll('{{VERSION}}', version);
  if (skill.includes('{{')) fail('skills/agent-notebook/SKILL.md still has a {{placeholder}} after the version was filled in');
  add('skills/agent-notebook/SKILL.md', skill);

  const entries = [...files].map(([name, data]) => ({ name, data, mode: EXEC_NAMES.has(name) ? EXEC : FILE }));
  const base = `agent-notebook-plugin-${version}`;
  const stage = join(out, base);
  rmSync(stage, { recursive: true, force: true });
  for (const e of entries) {
    const dest = join(stage, ...e.name.split('/'));
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, e.data);
    chmodSync(dest, e.mode & 0o777); // the umask must not decide whether bin/nb can run
  }
  const zipBytes = zip(entries);
  const sha = createHash('sha256').update(zipBytes).digest('hex');
  writeFileSync(join(out, `${base}.zip`), zipBytes);
  writeFileSync(join(out, `${base}.zip.sha256`), `${sha}  ${base}.zip\n`);
  process.stdout.write(`${sha}  ${base}.zip\n`);
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (isMain) main(process.argv.slice(2));
