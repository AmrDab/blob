// Portal mode: the MCP server Blob adds to Claude Code and Codex on this computer ("blob-portal"). The AI asks which of
// your computers there are (list_portals) and enters one (enter_portal): that computer's Blob opens a portal (its person
// says Yes first, every time), and from then on its tools (a shell, files, its screen) are this server's tools.
import { knockOn, syncAll, type Open } from './door.ts';
import { find, loadFamily, saveFamily, type Computer, type Family } from './family.ts';
import type { ToolInfo } from './remote-proto.ts';
import { Remote, type Answer } from './remote.ts';

export const YES_WAIT_MS = 6 * 60_000;             // the Yes card there waits 5 minutes

const PORTAL_TOOLS: ToolInfo[] = [
  {
    name: 'list_portals',
    description: "The user's other computers that have Blob, and which of them are on now: each can open a portal for you. " +
      'Call it to see where you can work.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'enter_portal',
    description: "Enter a portal to one of the user's other computers, by its name from list_portals. Its Blob asks the " +
      'person there to open the portal; once they do, that computer\'s tools (bash, read_file, write_file, edit_file, glob, ' +
      'grep and its screen tools) appear here and run there, as that user. One portal at a time: entering another leaves this one.',
    inputSchema: { type: 'object', required: ['name'], properties: { name: { type: 'string', description: 'The computer\'s name.' } } },
  },
];

const say = (text: string, isError = false): Answer => ({ content: [{ type: 'text', text }], ...(isError && { isError: true }) });

export class Portal {
  remote: Remote | null = null;
  on: Computer | null = null;

  constructor(private o: { family: () => Family | null; save: (f: Family) => void; open?: Open; changed?: () => void; log?: (s: string) => void; yesWaitMs?: number }) {}

  get tools(): ToolInfo[] {
    const theirs = this.remote?.state === 'ready' ? this.remote.tools.filter(t => !PORTAL_TOOLS.some(p => p.name === t.name)) : [];
    return [...PORTAL_TOOLS, ...theirs];
  }

  async call(name: string, args: Record<string, unknown>): Promise<Answer> {
    const f = this.o.family();
    if (name === 'list_portals') {
      if (!f?.list.length) return say('No other computers are linked to this one. To link one: on that computer, tell Blob "link this computer"; it shows a code. Then tell Blob here "add a computer" and type the code.');
      const on = new Set((await syncAll(f, this.o.save, { open: this.o.open, timeoutMs: 6000 })).map(c => c.id));
      const lines = f.list.map(c => `- ${c.name}: ${on.has(c.id) ? 'on' : 'off, or Blob is not open there'}${this.on?.id === c.id ? ' (you are in its portal now)' : ''}`);
      return say(`The user's computers with Blob:\n${lines.join('\n')}`);
    }
    if (name === 'enter_portal') {
      if (!f?.list.length) return say('No other computers are linked to this one. Call list_portals for how to link one.', true);
      const c = find(f, String(args.name ?? ''));
      if (!c) return say(`No computer is called "${String(args.name ?? '')}". These are: ${f.list.map(x => x.name).join(', ')}.`, true);
      this.end();
      const r = await knockOn(f, c, { t: 'open' }, { open: this.o.open, timeoutMs: 10_000 });
      if (r?.t === 'busy') return say(`${c.name} has a portal open for another AI session now. Try again when it is closed.`, true);
      if (r?.t !== 'room' || typeof r.room !== 'string' || typeof r.secret !== 'string') return say(`${c.name} did not answer: it is off, asleep, or Blob is not open there.`, true);
      const remote = this.remote = new Remote({ site: f.site, room: r.room, secret: r.secret }, { open: this.o.open, log: this.o.log });
      this.on = c;
      remote.on('tools', () => this.o.changed?.());
      remote.on('state', s => { if ((s === 'refused' || s === 'gone') && this.remote === remote) { this.remote = null; this.on = null; this.o.changed?.(); } });
      void remote.connect();
      if (!(await remote.ready(this.o.yesWaitMs ?? YES_WAIT_MS))) return say(`The person at ${c.name} did not open the portal (they said No, or did not answer in time). Nothing was done there.`, true);
      return say(`You are through the portal to ${c.name}: its person opened it. Its tools are listed here now (bash, read_file, write_file, edit_file, glob, grep and its screen tools); they run on ${c.name}. A banner there shows the portal is open, and they can close it at any time.`);
    }
    if (!this.remote) return say(`"${name}" runs on one of the user's other computers: call enter_portal first.`, true);
    return this.remote.call(name, args);
  }

  /** The session on the other computer ends (another computer is picked, or this server stops). */
  end(): void {
    if (!this.remote) return;
    this.remote.bye();
    const r = this.remote;
    setTimeout(() => r.close(), 1500).unref?.();
    this.remote = null;
    this.on = null;
  }
}

export async function serve(): Promise<void> {
  const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const { CallToolRequestSchema, ListToolsRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
  const server = new Server({ name: 'blob-portal', version: '0.1.0' }, {
    capabilities: { tools: { listChanged: true } },
    instructions: "Portal mode: Blob's portals to the user's other computers. list_portals shows them; enter_portal enters " +
      'one (its person opens the portal there first); then that computer\'s shell, files and screen tools appear here and run there.',
  });
  const portal = new Portal({
    family: () => loadFamily(), save: f => saveFamily(f), log: s => console.error(s),
    changed: () => { void server.sendToolListChanged().catch(() => {}); },
  });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: portal.tools as any }));
  server.setRequestHandler(CallToolRequestSchema, async req => portal.call(req.params.name, (req.params.arguments ?? {}) as Record<string, unknown>) as any);
  await server.connect(new StdioServerTransport());
  const leave = () => { portal.end(); setTimeout(() => process.exit(0), 1600); };
  process.stdin.on('end', leave);
  process.on('SIGINT', leave);
  process.on('SIGTERM', leave);
}
