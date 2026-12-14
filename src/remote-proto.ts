// Remote access: an AI session on another computer works on this one, through Blob (remote-host.ts on this side,
// remote.ts on the session's side). They talk through the phone relay, in a room of their own, with the phone
// pairing's end-to-end crypto (pair-crypto.ts): the relay forwards ciphertext and reads nothing.
// No Node imports: both sides bundle this file.
import { b64url, unb64url } from './pair-crypto.ts';

/** What the session sends. */
export type AgentMsg =
  | { t: 'hi'; sid: string }                                          // first, on each connection: the session's own random id
  | { t: 'call'; id: string; tool: string; args: Record<string, unknown> }
  | { t: 'bye' };                                                     // the session is over

/** What Blob sends. */
export type HostMsg =
  | { t: 'wait' }                                                     // the person at the computer is being asked
  | { t: 'ok'; tools: ToolInfo[] }                                    // they said Yes: these are the tools
  | { t: 'no' }                                                       // they said No (the link is dead)
  | { t: 'result'; id: string; content: Content[]; isError?: boolean };

/** A long message goes in numbered parts. */
export type Part = { t: 'part'; g: string; i: number; of: number; data: string };

export type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };
export interface ToolInfo { name: string; description?: string; inputSchema: Record<string, unknown> }

/** The link the person gives the session. The room and the secret are in the fragment, as in the phone's QR link. */
export const remoteLink = (site: string, room: string, secret: string) => `${site.replace(/\/+$/, '')}/agent/#r=${room}&k=${secret}`;

export function parseLink(link: string): { site: string; room: string; secret: string } | null {
  try {
    const u = new URL(link.trim());
    if (!/^https?:$/.test(u.protocol) || !/\/agent\/?$/.test(u.pathname)) return null;
    const p = new URLSearchParams(u.hash.replace(/^#/, ''));
    const room = p.get('r') ?? '', secret = p.get('k') ?? '';
    if (!/^[\w-]{22}$/.test(room) || !/^[\w-]{43}$/.test(secret)) return null;
    return { site: u.origin + u.pathname.replace(/\/agent\/?$/, ''), room, secret };
  } catch { return null; }
}

/** The session's id for the relay (its "phone" id): the same for whoever holds the link, so a reconnect takes its own place. */
export async function agentId(secret: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`blob-agent ${secret}`)));
  return b64url(d.slice(0, 16));
}

// The relay takes frames of at most 64 KB, 40 per 10 s per socket (relay/src/room.ts).
export const WHOLE_BYTES = 45_000;       // a message up to this size goes as it is
export const PART_BYTES = 30_000;        // else in parts of this many bytes (40 000 as base64)
export const PACE = { frames: 32, ms: 10_000 };

/** The message as it goes: itself, or its parts. `g`: a name for the parts, new for each message. */
export function split(msg: object, g: string): object[] {
  const bytes = new TextEncoder().encode(JSON.stringify(msg));
  if (bytes.length <= WHOLE_BYTES) return [msg];
  const of = Math.ceil(bytes.length / PART_BYTES);
  return Array.from({ length: of }, (_, i): Part => ({ t: 'part', g, i, of, data: b64url(bytes.slice(i * PART_BYTES, (i + 1) * PART_BYTES)) }));
}

/** Puts parts back together. A whole message comes out of `add` at once; parts once the last one is in. */
export class Joiner {
  private open = new Map<string, string[]>();
  constructor(private maxParts = 400) {}           // 12 MB at most: more is dropped
  add(m: any): any | undefined {
    if (m?.t !== 'part') return m;
    const { g, i, of, data } = m as Part;
    if (typeof g !== 'string' || !Number.isInteger(i) || !Number.isInteger(of) || of < 1 || of > this.maxParts || i < 0 || i >= of || typeof data !== 'string') return undefined;
    const have = this.open.get(g) ?? new Array<string>(of);
    if (have.length !== of) return undefined;
    have[i] = data;
    this.open.set(g, have);
    if (have.filter(x => x !== undefined).length < of) return undefined;
    this.open.delete(g);
    const chunks = have.map(unb64url), all = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let at = 0;
    for (const c of chunks) { all.set(c, at); at += c.length; }
    return JSON.parse(new TextDecoder().decode(all));
  }
}

/** Sends at most `frames` frames in any `ms`, in order: the relay closes a socket that sends faster. */
export class Pacer {
  private sent: number[] = [];
  private queue: (() => void)[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  constructor(private pace = PACE, private now = () => Date.now()) {}
  push(send: () => void): void { this.queue.push(send); this.pump(); }
  private pump(): void {
    if (this.timer) return;
    while (this.queue.length) {
      const t = this.now();
      this.sent = this.sent.filter(s => t - s < this.pace.ms);
      if (this.sent.length >= this.pace.frames) {
        this.timer = setTimeout(() => { this.timer = undefined; this.pump(); }, this.sent[0] + this.pace.ms - t + 5);
        return;
      }
      this.sent.push(t);
      try { this.queue.shift()!(); } catch { /* the socket closed */ }
    }
  }
  clear(): void { this.queue = []; clearTimeout(this.timer); this.timer = undefined; }
}

const path = { type: 'string', description: 'A path on the remote computer: absolute, ~/..., or relative to the home folder.' };

/** Blob's own tools on the remote computer. The screen tools come from the computer itself, after the Yes. */
export const OWN_TOOLS: ToolInfo[] = [
  {
    name: 'bash',
    description: 'Run a shell command on the remote computer (bash or zsh on macOS and Linux, PowerShell on Windows), as the ' +
      'signed-in user. stdout and stderr together, and the exit code. Long output keeps its start and end.',
    inputSchema: {
      type: 'object', required: ['command'], properties: {
        command: { type: 'string' },
        cwd: { ...path, description: 'The folder it runs in (default: the home folder).' },
        timeout_s: { type: 'number', description: 'Seconds before it is stopped: default 120, at most 600.' },
      },
    },
  },
  {
    name: 'read_file',
    description: 'Read a file on the remote computer: text with line numbers (2000 lines from `offset` by default), or an image.',
    inputSchema: { type: 'object', required: ['path'], properties: { path, offset: { type: 'number', description: 'First line, from 1.' }, limit: { type: 'number' } } },
  },
  {
    name: 'write_file',
    description: 'Write a text file on the remote computer, replacing it if it is there. Folders are made as needed.',
    inputSchema: { type: 'object', required: ['path', 'content'], properties: { path, content: { type: 'string' } } },
  },
  {
    name: 'edit_file',
    description: 'Replace exact text in a file on the remote computer. `old_string` must be in the file once, unless replace_all.',
    inputSchema: {
      type: 'object', required: ['path', 'old_string', 'new_string'],
      properties: { path, old_string: { type: 'string' }, new_string: { type: 'string' }, replace_all: { type: 'boolean' } },
    },
  },
  {
    name: 'glob',
    description: 'Find files on the remote computer by pattern, e.g. "src/**/*.ts", under `path` (default: the home folder).',
    inputSchema: { type: 'object', required: ['pattern'], properties: { pattern: { type: 'string' }, path } },
  },
  {
    name: 'grep',
    description: 'Search file contents on the remote computer with a regular expression, under `path` (a folder or a file). ' +
      'Lines as path:line:text. `glob` narrows the files, e.g. "*.ts".',
    inputSchema: {
      type: 'object', required: ['pattern'],
      properties: { pattern: { type: 'string' }, path, glob: { type: 'string' }, ignore_case: { type: 'boolean' } },
    },
  },
];
