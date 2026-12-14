// Remote access, this computer's side: what each of Blob's own tools does (remote-proto.ts: OWN_TOOLS). They run as
// the signed-in user, with Blob's and the AI's own tokens out of the environment (safe.ts: shellEnv).
import { spawn } from 'node:child_process';
import { globSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { os } from './os/index.ts';
import { cleanEnv, clawdcursorCommand } from './brain.ts';
import type { Content, ToolInfo } from './remote-proto.ts';
import { shellEnv } from './safe.ts';
import { shellArgv, withUserBin } from './shell.ts';

export interface Result { content: Content[]; isError?: boolean }

export const MAX_OUT = 30_000;                      // characters of output, as Claude Code keeps
export const MAX_IMAGE = 5 * 1024 * 1024;
const IMAGES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
const SKIP = new Set(['node_modules', '.git', 'Library', 'AppData']);

const text = (t: string, isError = false): Result => ({ content: [{ type: 'text', text: t }], ...(isError && { isError }) });
const str = (v: unknown) => (typeof v === 'string' ? v : '');

/** A path on this computer: ~ is the home folder, and a relative one is under it. */
export function where(p: unknown, home: string = homedir()): string {
  const s = str(p).trim();
  if (s === '~') return home;
  if (s.startsWith('~/') || s.startsWith('~\\')) return join(home, s.slice(2));
  return isAbsolute(s) ? s : resolve(home, s);
}

/** Long output keeps its start and its end. */
export function clip(out: string, max = MAX_OUT): string {
  if (out.length <= max) return out;
  const half = Math.floor(max / 2);
  return `${out.slice(0, half)}\n… ${out.length - 2 * half} characters left out …\n${out.slice(-half)}`;
}

export function bash(a: Record<string, unknown>, home: string = homedir()): Promise<Result> {
  const command = str(a.command);
  if (!command.trim()) return Promise.resolve(text('`command` is empty.', true));
  const secs = Math.min(600, Math.max(1, Number(a.timeout_s) || 120));
  const cwd = a.cwd === undefined ? home : where(a.cwd, home);
  return new Promise(res => {
    const [exe, args] = shellArgv(command);
    let out = '', timedOut = false;
    const p = spawn(exe, args, { cwd, env: withUserBin(shellEnv()), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], detached: os.spawnGroup });
    const take = (d: Buffer) => { if (out.length < 4 * MAX_OUT) out += d.toString('utf8'); };
    p.stdout.on('data', take);
    p.stderr.on('data', take);
    const timer = setTimeout(() => { timedOut = true; if (p.pid) os.killTree(p.pid, 'SIGKILL'); }, secs * 1000);
    p.on('error', e => { clearTimeout(timer); res(text(`Could not start it: ${e.message}`, true)); });
    p.on('close', code => {
      clearTimeout(timer);
      const end = timedOut ? `[stopped after ${secs} s]` : `[exit code ${code}]`;
      res(text(`${clip(out.trimEnd())}\n${end}`, timedOut || code !== 0));
    });
  });
}

export function readFile(a: Record<string, unknown>, home: string = homedir()): Result {
  const file = where(a.path, home);
  try {
    const mime = IMAGES[extname(file).toLowerCase()];
    if (mime) {
      if (statSync(file).size > MAX_IMAGE) return text(`${file} is over 5 MB.`, true);
      return { content: [{ type: 'image', data: readFileSync(file).toString('base64'), mimeType: mime }] };
    }
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);
    if (lines.length > 1 && lines.at(-1) === '') lines.pop();          // the newline at the end starts no line
    const from = Math.max(1, Math.floor(Number(a.offset) || 1)), n = Math.max(1, Math.floor(Number(a.limit) || 2000));
    const shown: string[] = [];
    let size = 0;
    for (const l of lines.slice(from - 1, from - 1 + n)) {             // as many lines as fit in one tool answer
      const row = `${String(from + shown.length).padStart(6)}\t${l.length > 2000 ? l.slice(0, 2000) + '…' : l}`;
      if (shown.length && size + row.length > 2 * MAX_OUT) break;
      shown.push(row);
      size += row.length + 1;
    }
    if (!shown.length) return text(`${file} has ${lines.length} lines: nothing from line ${from}.`);
    const last = from - 1 + shown.length;
    return text(shown.join('\n') + (last < lines.length ? `\n[lines ${from}-${last} of ${lines.length}: read on with offset ${last + 1}]` : ''));
  } catch (e) { return text((e as Error).message, true); }
}

export function writeFile(a: Record<string, unknown>, home: string = homedir()): Result {
  const file = where(a.path, home);
  if (typeof a.content !== 'string') return text('`content` must be text.', true);
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, a.content);
    return text(`Wrote ${file} (${Buffer.byteLength(a.content)} bytes).`);
  } catch (e) { return text((e as Error).message, true); }
}

export function editFile(a: Record<string, unknown>, home: string = homedir()): Result {
  const file = where(a.path, home), from = str(a.old_string), to = str(a.new_string);
  if (!from) return text('`old_string` is empty.', true);
  if (from === to) return text('`old_string` and `new_string` are the same.', true);
  try {
    const was = readFileSync(file, 'utf8');
    const n = was.split(from).length - 1;
    if (!n) return text(`\`old_string\` is not in ${file}.`, true);
    if (n > 1 && a.replace_all !== true) return text(`\`old_string\` is in ${file} ${n} times: give more of the text around it, or replace_all.`, true);
    writeFileSync(file, a.replace_all === true ? was.split(from).join(to) : was.replace(from, () => to));
    return text(`Edited ${file}${n > 1 ? ` (${n} places)` : ''}.`);
  } catch (e) { return text((e as Error).message, true); }
}

export function glob(a: Record<string, unknown>, home: string = homedir()): Result {
  const pattern = str(a.pattern);
  if (!pattern) return text('`pattern` is empty.', true);
  const cwd = a.path === undefined ? home : where(a.path, home);
  try {
    const found = globSync(pattern, { cwd, exclude: (f: string) => SKIP.has(f.split(/[\\/]/).pop()!) }) as string[];
    const list = found.slice(0, 500).map(f => join(cwd, f));
    if (!list.length) return text('No files found.');
    return text(list.join('\n') + (found.length > 500 ? `\n[${found.length - 500} more]` : ''));
  } catch (e) { return text((e as Error).message, true); }
}

/** A plain search, file by file, for a computer without ripgrep. */
export function grepFiles(root: string, re: RegExp, only?: RegExp, max = 500): string[] {
  const hits: string[] = [];
  const visit = (p: string, depth: number): void => {
    if (hits.length >= max || depth > 20) return;
    let st;
    try { st = statSync(p); } catch { return; }
    if (st.isDirectory()) {
      let names: string[] = [];
      try { names = readdirSync(p); } catch { return; }
      for (const n of names) if (!SKIP.has(n) && !n.startsWith('.')) visit(join(p, n), depth + 1);
      return;
    }
    if (!st.isFile() || st.size > 1024 * 1024 || (only && !only.test(p.split(/[\\/]/).pop()!))) return;
    let body: string;
    try { body = readFileSync(p, 'utf8'); } catch { return; }
    if (body.includes('\u0000')) return;                              // not text
    body.split(/\r?\n/).forEach((line, i) => { if (hits.length < max && re.test(line)) hits.push(`${p}:${i + 1}:${line.slice(0, 500)}`); });
  };
  visit(root, 0);
  return hits;
}

/** "*.ts" as a regular expression over a file name. */
export const globRe = (g: string) => new RegExp(`^${g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');

export async function grep(a: Record<string, unknown>, home: string = homedir()): Promise<Result> {
  const pattern = str(a.pattern);
  if (!pattern) return text('`pattern` is empty.', true);
  const root = a.path === undefined ? home : where(a.path, home);
  const rg = await new Promise<Result | null>(res => {
    const args = ['-n', '--no-heading', '--max-count', '200', ...(a.ignore_case === true ? ['-i'] : []), ...(str(a.glob) ? ['-g', str(a.glob)] : []), '-e', pattern, root];
    let out = '';
    const p = spawn('rg', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    p.stdout.on('data', (d: Buffer) => { if (out.length < 4 * MAX_OUT) out += d.toString('utf8'); });
    p.on('error', () => res(null));                                   // no ripgrep here
    p.on('close', code => res(code === 1 ? text('No matches.') : code === 0 ? text(clip(out.trimEnd())) : null));
  });
  if (rg) return rg;
  let re: RegExp;
  try { re = new RegExp(pattern, a.ignore_case === true ? 'i' : ''); } catch (e) { return text((e as Error).message, true); }
  const hits = grepFiles(root, re, str(a.glob) ? globRe(str(a.glob)) : undefined);
  return text(hits.length ? clip(hits.join('\n')) : 'No matches.');
}

/** The screen tools: this computer's clawdcursor, started once for the session and passed through as it is. */
export function clawdScreen(): { list(): Promise<ToolInfo[]>; call(tool: string, args: Record<string, unknown>): Promise<Result>; close(): Promise<void> } {
  let client: Promise<import('@modelcontextprotocol/sdk/client/index.js').Client> | undefined;
  const connect = () => client ??= (async () => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
    const cmd = clawdcursorCommand();
    const env = Object.fromEntries(Object.entries(cleanEnv()).filter((e): e is [string, string] => typeof e[1] === 'string'));
    const c = new Client({ name: 'blob-remote', version: '0.1.0' });
    await c.connect(new StdioClientTransport({ command: cmd.command, args: cmd.args, env: { ...env, ...cmd.env }, stderr: 'ignore' }));
    return c;
  })();
  return {
    async list() { return (await (await connect()).listTools()).tools as ToolInfo[]; },
    async call(tool, args) {
      const r = await (await connect()).callTool({ name: tool, arguments: args }, undefined, { timeout: 600_000 });
      return { content: (Array.isArray(r.content) ? r.content : []) as Content[], ...(r.isError === true && { isError: true }) };
    },
    async close() { if (client) await (await client).close().catch(() => {}); },
  };
}

/** Runs one of Blob's own tools; undefined when it is not one of them. */
export async function runOwn(tool: string, a: Record<string, unknown>, home: string = homedir()): Promise<Result | undefined> {
  switch (tool) {
    case 'bash': return bash(a, home);
    case 'read_file': return readFile(a, home);
    case 'write_file': return writeFile(a, home);
    case 'edit_file': return editFile(a, home);
    case 'glob': return glob(a, home);
    case 'grep': return grep(a, home);
    default: return undefined;
  }
}
