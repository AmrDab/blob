// Remote access, the AI session's side: an MCP server (stdio) whose tools run on another computer that has Blob.
//   claude mcp add mac -- node <blob>/dist/remote.mjs "<link from that computer's Blob>"
// It joins the link's room on the relay in the phone's place, with the same end-to-end crypto (pair-crypto.ts), and
// passes each tool call to that computer's Blob (remote-host.ts), which asks its person once before anything runs.
import { EventEmitter } from 'node:events';
import { CLOSE, isHello, pairKeys, randomB64url, type Channel, type PairKeys } from './pair-crypto.ts';
import type { Socket } from './pair.ts';
import { Joiner, OWN_TOOLS, Pacer, agentId, parseLink, split, type AgentMsg, type Content, type HostMsg, type ToolInfo } from './remote-proto.ts';

export type State = 'connecting' | 'waiting' | 'ready' | 'refused' | 'gone';
export interface Answer { content: Content[]; isError?: boolean }

const RETRY_MS = [1000, 2000, 5000, 15000, 30000];
const OPEN = 1;
export const READY_WAIT_MS = 10 * 60_000;           // how long a call waits for the Yes over there

const say = (text: string): Answer => ({ content: [{ type: 'text', text }], isError: true });

/** The connection to the other computer's Blob. */
export class Remote extends EventEmitter<{ state: [State]; tools: [ToolInfo[]] }> {
  state: State = 'connecting';
  tools: ToolInfo[] = OWN_TOOLS;
  private ws: Socket | null = null;
  private keys: PairKeys | null = null;
  private ch: Channel | null = null;
  private joiner = new Joiner();
  private pacer = new Pacer();
  private line: Promise<unknown> = Promise.resolve();
  private pending = new Map<string, { done: (a: Answer) => void; timer: ReturnType<typeof setTimeout> }>();
  private tries = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private over = false;
  private n = 0;
  private readonly sid = randomB64url(16);          // random per session, never in the link: a reconnect proves it is still us

  constructor(private link: { site: string; room: string; secret: string }, private o: { open?: (url: string) => Socket; log?: (s: string) => void } = {}) { super(); }

  private set(s: State): void {
    if (this.state === s) return;
    this.state = s;
    this.o.log?.(`remote: ${s}`);
    this.emit('state', s);
  }

  async connect(): Promise<void> {
    if (this.over) return;
    const keys = this.keys ??= await pairKeys(this.link.secret, this.link.room, 'phone');
    const url = `${this.link.site.replace(/^http/, 'ws')}/room/${this.link.room}?role=phone&auth=${keys.auth}&dev=${await agentId(this.link.secret)}`;
    const ws = this.ws = this.o.open ? this.o.open(url) : new WebSocket(url) as unknown as Socket;
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => { this.tries = 0; };
    ws.onmessage = e => {
      this.line = this.line.then(() => (this.ws === ws ? this.got(ws, e.data) : undefined)).catch(() => { /* not from that Blob, or a replay */ });
    };
    ws.onclose = e => {
      if (this.ws !== ws || this.over) return;
      this.ws = null;
      this.lost();
      if (e.code === CLOSE.unpaired || e.code === CLOSE.gone || e.code === CLOSE.badAuth) return this.end(this.state === 'waiting' || this.state === 'connecting' ? 'refused' : 'gone');
      this.timer = setTimeout(() => void this.connect(), RETRY_MS[Math.min(this.tries++, RETRY_MS.length - 1)]);
    };
  }

  private async got(ws: Socket, data: string | ArrayBuffer): Promise<void> {
    if (typeof data === 'string') {
      const m = JSON.parse(data) as { t: string; on?: boolean };
      if (m.t === 'peer') {
        this.lost();
        if (m.on) ws.send(await this.keys!.hello());
      } else if (m.t === 'unpaired' || m.t === 'expired') this.end('gone');
      return;
    }
    if (isHello(data)) {
      if (this.ch) return;
      this.ch = await this.keys!.channel(data);
      this.send({ t: 'hi', sid: this.sid });         // this session's own id: Blob's Yes is bound to it
      return;
    }
    if (!this.ch) return;
    const m = this.joiner.add(await this.ch.open(data)) as HostMsg | undefined;
    if (!m) return;
    if (m.t === 'wait') this.set('waiting');
    else if (m.t === 'no') this.end('refused');
    else if (m.t === 'ok') {
      this.tools = Array.isArray(m.tools) ? m.tools : OWN_TOOLS;
      this.set('ready');
      this.emit('tools', this.tools);
    } else if (m.t === 'result') {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      p.done({ content: Array.isArray(m.content) ? m.content : [], ...(m.isError && { isError: true }) });
    }
  }

  /** The connection dropped (or a new one begins): calls in flight get no answer. */
  private lost(): void {
    this.ch = null;
    this.joiner = new Joiner();
    this.pacer.clear();
    if (this.state === 'ready') this.set('connecting');
    for (const [id, p] of this.pending) { clearTimeout(p.timer); p.done(say('The connection to the other computer dropped during this call; it may or may not have run. Check, then try again.')); this.pending.delete(id); }
  }

  private send(m: AgentMsg): void {
    const { ws, ch } = this;
    if (!ws || !ch) return;
    for (const part of split(m, randomB64url(9))) {
      const sealed = ch.seal(part);
      this.pacer.push(() => void sealed.then(f => { if (this.ws === ws && ws.readyState === OPEN) ws.send(f); }));
    }
  }

  private ready(ms: number): Promise<boolean> {
    if (this.state === 'ready') return Promise.resolve(true);
    if (this.over) return Promise.resolve(false);
    return new Promise(res => {
      const t = setTimeout(() => { this.off('state', f); res(false); }, ms);
      const f = (s: State) => { if (s === 'ready' || s === 'refused' || s === 'gone') { clearTimeout(t); this.off('state', f); res(s === 'ready'); } };
      this.on('state', f);
    });
  }

  /** One tool call on the other computer. */
  async call(tool: string, args: Record<string, unknown>, waitMs = READY_WAIT_MS): Promise<Answer> {
    if (!(await this.ready(waitMs))) {
      return say(this.state === 'refused' ? 'The person at the other computer said No, or the link was stopped there. Ask them for a new link.'
        : this.state === 'gone' ? 'This link no longer works (it was stopped, it expired, or the session ended). Ask for a new one.'
        : 'Still waiting for the person at the other computer to say Yes (or for that computer\'s Blob to be open).');
    }
    const id = `c${++this.n}`, secs = tool === 'bash' ? Math.min(600, Number(args.timeout_s) || 120) + 60 : 900;
    return new Promise(done => {
      const timer = setTimeout(() => { this.pending.delete(id); done(say(`No answer from the other computer in ${secs} s.`)); }, secs * 1000);
      this.pending.set(id, { done, timer });
      this.send({ t: 'call', id, tool, args });
    });
  }

  private end(s: 'refused' | 'gone'): void {
    if (this.over) return;
    this.set(s);
    this.over = true;
    this.close();
  }

  /** The session is over: Blob over there is told, and ends the room. */
  bye(): void { this.send({ t: 'bye' }); }

  close(): void {
    this.over = true;
    clearTimeout(this.timer);
    this.lost();
    this.ws?.close();
    this.ws = null;
  }
}

/** The MCP server on stdin/stdout. Its tools are Blob's own until the Yes, then the other computer's full list. */
export async function serve(linkText: string = process.argv[2] ?? ''): Promise<void> {
  const link = parseLink(linkText);
  if (!link) {
    console.error('Usage: remote.mjs "<link>" (the link from the other computer\'s Blob: "let an AI use this computer").');
    process.exit(2);
  }
  const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const { CallToolRequestSchema, ListToolsRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
  const remote = new Remote(link, { log: s => console.error(s) });
  const server = new Server({ name: 'blob-remote', version: '0.1.0' }, {
    capabilities: { tools: { listChanged: true } },
    instructions: 'These tools run on another computer, through the Blob app there: a shell, files, and (once the person ' +
      'there says Yes) its screen and apps. The first call waits until they say Yes on that computer.',
  });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: remote.tools as any }));
  server.setRequestHandler(CallToolRequestSchema, async req => remote.call(req.params.name, (req.params.arguments ?? {}) as Record<string, unknown>) as any);
  remote.on('tools', () => { void server.sendToolListChanged().catch(() => {}); });
  await server.connect(new StdioServerTransport());
  const leave = () => { remote.bye(); setTimeout(() => { remote.close(); process.exit(0); }, 1500); };
  process.stdin.on('end', leave);
  process.on('SIGINT', leave);
  process.on('SIGTERM', leave);
  void remote.connect();
}
