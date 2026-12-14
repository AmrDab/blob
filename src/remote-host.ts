// Remote access, this computer's side: a room on the relay that one AI session joins with the link (remote.ts is
// the session's side). The person here says Yes once per connection; then the session may use Blob's own tools
// (remote-tools.ts) and the screen tools, until Stop, an hour with no call, or the session saying bye. A No, a Stop
// or a bye ends the room, so the link never works again. A connection that drops and comes back within a minute
// keeps its Yes.
import type { Result } from './remote-tools.ts';
import { OWN_TOOLS, type AgentMsg, type HostMsg, type ToolInfo } from './remote-proto.ts';

/** What the host needs of the relay connection (pair.ts: Pairing, with the session in the phone's place). */
export interface Link {
  on(e: 'phone', f: (on: boolean) => void): unknown;
  on(e: 'message', f: (m: any) => void): unknown;
  on(e: 'unpaired', f: (why: 'unpaired' | 'expired' | 'refused') => void): unknown;
  post(msg: object): void;
  unpair(): void;
  close(): void;
}

/** The screen tools of this computer, passed through as they are. */
export interface Screen { list(): Promise<ToolInfo[]>; call(tool: string, args: Record<string, unknown>): Promise<Result>; close(): Promise<void> }

export type End = 'stopped' | 'refused' | 'idle' | 'bye' | 'expired' | 'unpaired';

export interface HostDeps {
  link: Link;
  /** Asks the person here: "Let an AI use this computer?" */
  approve(): Promise<boolean>;
  run(tool: string, args: Record<string, unknown>): Promise<Result | undefined>;
  screen?: () => Screen;
  /** Each call, for the Log. */
  log(tool: string, line: string, ok: boolean): void;
  /** A session is working here (the banner), or no longer. */
  using(on: boolean): void;
  ended(why: End): void;
  idleMs?: number;
  graceMs?: number;
  now?: () => number;
}

export const IDLE_MS = 60 * 60_000;
export const GRACE_MS = 60_000;

/** One line about a call, for the Log: the command itself for bash, else the path or pattern. */
export function callLine(tool: string, a: Record<string, unknown>): string {
  const v = a.command ?? a.path ?? a.pattern ?? a.action ?? '';
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > 300 ? s.slice(0, 300) + '…' : s;
}

export class RemoteHost {
  private allowed = '';             // the session id the person said Yes to (remote-proto.ts: 'hi')
  private sid = '';                 // the session id of the connection here now ('' before its hi)
  private open = false;             // the approved session's connection is here now
  private asking = false;
  private offAt = 0;
  private tools: ToolInfo[] = OWN_TOOLS;
  private screen: Screen | undefined;
  private idle: ReturnType<typeof setTimeout> | undefined;
  private over = false;

  constructor(private d: HostDeps) {
    d.link.on('phone', on => { if (!on) this.left(); });            // a connection counts once it says hi
    d.link.on('message', m => void this.got(m as AgentMsg));
    d.link.on('unpaired', why => this.finish(why === 'expired' ? 'expired' : 'unpaired'));
  }

  private now(): number { return (this.d.now ?? Date.now)(); }
  private post(m: HostMsg): void { this.d.link.post(m); }

  /**
   * A connection said hi with its session id. Only the session the person said Yes to skips the question, and only
   * back within a minute: the id is random per session and travels encrypted, so another holder of the link can't
   * show it. Anything else is asked about again, and a Yes goes only to the session that was asked about.
   */
  private async joined(sid: string): Promise<void> {
    if (this.over) return;
    this.sid = sid;
    const back = !!this.allowed && sid === this.allowed && this.now() - this.offAt < (this.d.graceMs ?? GRACE_MS);
    if (!back) {
      this.allowed = '';
      if (this.asking) return;
      this.asking = true;
      this.post({ t: 'wait' });
      let yes = false;
      try { yes = await this.d.approve(); } catch { /* counts as No */ }
      this.asking = false;
      if (this.over) return;
      if (!yes) { this.post({ t: 'no' }); return this.end('refused'); }
      if (this.sid !== sid) return this.end('refused');         // another connection took the asker's place: no Yes for it
      this.allowed = sid;
      if (!this.screen && this.d.screen) {
        this.screen = this.d.screen();
        this.tools = [...OWN_TOOLS, ...(await this.screen.list().catch(() => []))];
      }
      if (this.over || this.sid !== sid) { this.offAt = this.now(); return; }   // it dropped meanwhile: a minute to come back
    }
    this.open = true;
    this.post({ t: 'ok', tools: this.tools });
    this.d.using(true);
    this.touch();
  }

  private left(): void {
    this.sid = '';
    if (!this.open) return;
    this.open = false;
    this.offAt = this.now();
    this.d.using(false);
  }

  private async got(m: AgentMsg): Promise<void> {
    if (this.over) return;
    if (m.t === 'hi') { if (typeof m.sid === 'string' && /^[\w-]{22}$/.test(m.sid) && !this.sid) void this.joined(m.sid); return; }
    if (m.t === 'bye') return this.sid && this.sid === this.allowed ? this.end('bye') : undefined;
    if (m.t !== 'call' || typeof m.id !== 'string' || typeof m.tool !== 'string') return;
    const args = m.args && typeof m.args === 'object' ? m.args : {};
    if (!this.open || !this.allowed || this.sid !== this.allowed) {
      this.post({ t: 'result', id: m.id, content: [{ type: 'text', text: 'Not allowed: the person at this computer has not said Yes.' }], isError: true });
      return;
    }
    this.touch();
    let r: Result | undefined;
    try {
      r = await this.d.run(m.tool, args);
      if (!r && this.screen && this.tools.some(t => t.name === m.tool)) r = await this.screen.call(m.tool, args);
    } catch (e) { r = { content: [{ type: 'text', text: (e as Error).message }], isError: true }; }
    r ??= { content: [{ type: 'text', text: `There is no tool "${m.tool}" here.` }], isError: true };
    this.d.log(m.tool, callLine(m.tool, args), !r.isError);
    if (!this.over) this.post({ t: 'result', id: m.id, content: r.content, ...(r.isError && { isError: true }) });
    this.touch();
  }

  private touch(): void {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.end('idle'), this.d.idleMs ?? IDLE_MS);
    this.idle.unref?.();
  }

  /** Stop: the session is cut off and the link never works again. */
  stop(): void { this.end('stopped'); }

  private end(why: End): void {
    if (this.over) return;
    this.finish(why);
    // the room is ended at the relay, which closes both sides; after a No, a moment later, so the No arrives first
    if (why === 'refused') setTimeout(() => this.d.link.unpair(), 1000).unref?.();
    else this.d.link.unpair();
  }

  private finish(why: End): void {
    if (this.over) return;
    this.over = true;
    clearTimeout(this.idle);
    if (this.open) this.d.using(false);
    this.open = false;
    void this.screen?.close().catch(() => {});
    setTimeout(() => this.d.link.close(), 2000).unref?.();   // the last message (a No) has time to leave
    this.d.ended(why);
  }

  get active(): boolean { return !this.over; }
}
