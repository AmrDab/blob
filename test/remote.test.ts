// Remote access: an AI session works on this computer through Blob. The relay, the sockets and the person's answer
// are fakes; the crypto, the parts and the tools are real.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pairing, createRoom, type Socket } from '../src/pair.ts';
import { RemoteHost, callLine, type HostDeps, type Link } from '../src/remote-host.ts';
import { Joiner, OWN_TOOLS, PACE, Pacer, WHOLE_BYTES, parseLink, remoteLink, split } from '../src/remote-proto.ts';
import { MAX_OUT, clip, editFile, glob, grep, readFile, runOwn, where, writeFile } from '../src/remote-tools.ts';
import { Remote } from '../src/remote.ts';

describe('the link and the parts', () => {
  it('the link carries the room and the secret in the fragment, and only a well-formed one is taken', () => {
    const r = createRoom('https://theblob.pages.dev/');
    const link = remoteLink(r.site, r.room, r.secret);
    expect(link).toBe(`https://theblob.pages.dev/agent/#r=${r.room}&k=${r.secret}`);
    expect(parseLink(link)).toEqual({ site: 'https://theblob.pages.dev', room: r.room, secret: r.secret });
    expect(parseLink(`https://theblob.pages.dev/phone/#r=${r.room}&k=${r.secret}`)).toBeNull();   // the phone's QR link is not one
    expect(parseLink('https://theblob.pages.dev/agent/#r=short&k=x')).toBeNull();
    expect(parseLink('not a link')).toBeNull();
  });

  it('a long message goes in parts that each fit a relay frame, and comes back whole in any order', () => {
    const small = { t: 'result', id: 'a', content: [{ type: 'text', text: 'hi' }] };
    expect(split(small, 'g')).toEqual([small]);
    const big = { t: 'result', id: 'b', content: [{ type: 'text', text: 'é漢'.repeat(60_000) }] };
    const parts = split(big, 'g1') as any[];
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(JSON.stringify(p).length).toBeLessThan(WHOLE_BYTES);
    const j = new Joiner();
    const shuffled = [...parts].reverse();
    expect(shuffled.slice(0, -1).map(p => j.add(p))).toEqual(shuffled.slice(0, -1).map(() => undefined));
    expect(j.add(shuffled.at(-1))).toEqual(big);
    expect(new Joiner().add({ t: 'part', g: 'x', i: 5, of: 2, data: '' })).toBeUndefined();   // a part that can't be
    expect(new Joiner(3).add({ t: 'part', g: 'x', i: 0, of: 4, data: '' })).toBeUndefined();  // too many parts
  });

  it('sends no faster than the relay allows, and in order', () => {
    vi.useFakeTimers();
    try {
      let t = 0;
      const sent: number[] = [];
      const p = new Pacer({ frames: 3, ms: 1000 }, () => t);
      for (let i = 0; i < 7; i++) p.push(() => sent.push(i));
      expect(sent).toEqual([0, 1, 2]);
      t = 1000; vi.advanceTimersByTime(1010);
      expect(sent).toEqual([0, 1, 2, 3, 4, 5]);
      t = 2000; vi.advanceTimersByTime(1010);
      expect(sent).toEqual([0, 1, 2, 3, 4, 5, 6]);
      expect(PACE.frames).toBeLessThan(40);                          // the relay's own limit
    } finally { vi.useRealTimers(); }
  });
});

describe("the host: one Yes per connection, then Blob's tools", () => {
  type Fake = Link & { fire(e: string, v?: unknown): void; posted: any[]; unpaired: number; closed: number };
  const fakeLink = (): Fake => {
    const handlers: Record<string, ((v: any) => void)[]> = {};
    return {
      posted: [], unpaired: 0, closed: 0,
      on(e: string, f: (v: any) => void) { (handlers[e] ??= []).push(f); return this; },
      fire(e, v) { for (const f of handlers[e] ?? []) f(v); },
      post(m) { this.posted.push(m); },
      unpair() { this.unpaired++; },
      close() { this.closed++; },
    } as Fake;
  };
  let link: Fake, answers: boolean[], asked: number, logs: string[], using: boolean[], ended: string[], now: number;
  const host = (more: Partial<HostDeps> = {}) => new RemoteHost({
    link, approve: async () => { asked++; return answers.shift() ?? false; },
    run: async (tool, a) => (tool === 'bash' ? { content: [{ type: 'text', text: `ran ${a.command}` }] } : undefined),
    screen: () => ({ list: async () => [{ name: 'computer', inputSchema: { type: 'object' } }], call: async () => ({ content: [{ type: 'text', text: 'clicked' }] }), close: async () => {} }),
    log: (tool, line, ok) => logs.push(`${tool} ${line} ${ok}`), using: on => using.push(on), ended: why => ended.push(why),
    now: () => now, ...more,
  });
  const tick = () => new Promise(r => setTimeout(r, 0));
  const A = 'a'.repeat(22), B = 'b'.repeat(22);
  const join = (sid: string) => { link.fire('phone', true); link.fire('message', { t: 'hi', sid }); };
  beforeEach(() => { link = fakeLink(); answers = []; asked = 0; logs = []; using = []; ended = []; now = 0; });

  it('asks when a session connects; on Yes it gets the tools, and its calls run and go to the Log', async () => {
    answers = [true];
    host();
    link.fire('message', { t: 'call', id: '0', tool: 'bash', args: { command: 'ls' } });   // before anyone is there
    expect(link.posted[0]).toMatchObject({ t: 'result', id: '0', isError: true });
    join(A);
    await tick(); await tick();
    expect(asked).toBe(1);
    expect(link.posted[1]).toEqual({ t: 'wait' });
    expect(link.posted[2]).toEqual({ t: 'ok', tools: [...OWN_TOOLS, { name: 'computer', inputSchema: { type: 'object' } }] });
    expect(using).toEqual([true]);
    link.fire('message', { t: 'call', id: '1', tool: 'bash', args: { command: 'ls -la' } });
    link.fire('message', { t: 'call', id: '2', tool: 'computer', args: { action: 'click' } });
    link.fire('message', { t: 'call', id: '3', tool: 'nope', args: {} });
    await tick(); await tick();
    const byId = (a: any, b: any) => a.id.localeCompare(b.id);    // each answer carries its call's id: order is free
    expect(link.posted.slice(3).sort(byId)).toEqual([
      { t: 'result', id: '1', content: [{ type: 'text', text: 'ran ls -la' }] },
      { t: 'result', id: '2', content: [{ type: 'text', text: 'clicked' }] },
      { t: 'result', id: '3', content: [{ type: 'text', text: 'There is no tool "nope" here.' }], isError: true },
    ]);
    expect([...logs].sort()).toEqual(['bash ls -la true', 'computer click true', 'nope  false']);
  });

  it('a No ends the room: the session is told, and the link never works again', async () => {
    vi.useFakeTimers();
    try {
      host();
      join(A);
      await vi.advanceTimersByTimeAsync(0);
      expect(link.posted).toEqual([{ t: 'wait' }, { t: 'no' }]);
      expect(ended).toEqual(['refused']);
      expect(link.unpaired).toBe(0);                                 // the No leaves first
      await vi.advanceTimersByTimeAsync(1000);
      expect(link.unpaired).toBe(1);
    } finally { vi.useRealTimers(); }
  });

  it('a dropped connection back within a minute keeps its Yes; later it is asked again', async () => {
    answers = [true, true];
    host();
    join(A); await tick(); await tick();
    link.fire('phone', false);
    expect(using).toEqual([true, false]);
    now = 30_000;
    join(A); await tick();
    expect(asked).toBe(1);
    link.fire('phone', false);
    now = 200_000;
    join(A); await tick(); await tick();
    expect(asked).toBe(2);
  });

  it('Stop, a bye and an idle hour each end it; nothing runs after', async () => {
    vi.useFakeTimers();
    try {
      answers = [true];
      const h = host({ idleMs: 5000 });
      join(A);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(5000);
      expect(ended).toEqual(['idle']);
      expect(link.unpaired).toBe(1);
      expect(using.at(-1)).toBe(false);
      h.stop();
      expect(ended).toEqual(['idle']);                                // once
      const n = link.posted.length;
      link.fire('message', { t: 'call', id: '9', tool: 'bash', args: { command: 'rm -rf ~' } });
      await vi.advanceTimersByTimeAsync(0);
      expect(link.posted.length).toBe(n);
    } finally { vi.useRealTimers(); }
    link = fakeLink(); ended = []; answers = [true];
    host();
    link.fire('message', { t: 'bye' });                              // from no approved session: nothing
    expect(ended).toEqual([]);
    join(A); await tick(); await tick();
    link.fire('message', { t: 'bye' });
    expect(ended).toEqual(['bye']);
    expect(link.unpaired).toBe(1);
  });

  it('another holder of the link, connecting in the minute after a drop, is asked about and does not get the Yes', async () => {
    answers = [true];                                                 // the second question gets No
    host();
    join(A); await tick(); await tick();
    link.fire('phone', false);
    now = 10_000;
    join(B); await tick(); await tick();
    expect(asked).toBe(2);
    expect(ended).toEqual(['refused']);
    link.fire('message', { t: 'call', id: 'x', tool: 'bash', args: { command: 'id' } });
    await tick();
    expect(logs).toEqual([]);
  });

  it('a connection that takes the asker\'s place while the question is open gets nothing from the Yes', async () => {
    let yes: (v: boolean) => void = () => {};
    host({ approve: () => { asked++; return new Promise(r => { yes = r; }); } });
    join(A); await tick();
    link.fire('phone', false);
    join(B); await tick();                                             // asked once: the question is still open
    yes(true); await tick(); await tick();
    expect(asked).toBe(1);
    expect(link.posted.some(m => m.t === 'ok')).toBe(false);
    expect(ended).toEqual(['refused']);
  });

  it('calls before the hi, or a malformed hi, get nothing', async () => {
    answers = [true];
    host();
    link.fire('phone', true);
    link.fire('message', { t: 'hi', sid: 'short' });
    link.fire('message', { t: 'call', id: '1', tool: 'bash', args: { command: 'id' } });
    await tick();
    expect(asked).toBe(0);
    expect(link.posted).toEqual([expect.objectContaining({ t: 'result', id: '1', isError: true })]);
  });

  it('the Log line is the command, or the path or pattern', () => {
    expect(callLine('bash', { command: 'npm test' })).toBe('npm test');
    expect(callLine('read_file', { path: '~/a.txt' })).toBe('~/a.txt');
    expect(callLine('bash', { command: 'x'.repeat(400) })).toHaveLength(301);
  });
});

describe("Blob's own tools on this computer", () => {
  let home = '';
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'blob-remote-')); });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it('write, read with line numbers, edit once or everywhere', () => {
    expect(writeFile({ path: 'src/a.txt', content: 'one\ntwo\ntwo\n' }, home).isError).toBeUndefined();
    expect(readFileSync(join(home, 'src', 'a.txt'), 'utf8')).toBe('one\ntwo\ntwo\n');
    expect((readFile({ path: '~/src/a.txt', offset: 2, limit: 1 }, home).content[0] as any).text).toBe('     2\ttwo\n[lines 2-2 of 3: read on with offset 3]');
    expect(editFile({ path: 'src/a.txt', old_string: 'two', new_string: '2' }, home)).toMatchObject({ isError: true });   // twice
    expect(editFile({ path: 'src/a.txt', old_string: 'one', new_string: '$&1' }, home).isError).toBeUndefined();
    expect(editFile({ path: 'src/a.txt', old_string: 'two', new_string: '2', replace_all: true }, home).isError).toBeUndefined();
    expect(readFileSync(join(home, 'src', 'a.txt'), 'utf8')).toBe('$&1\n2\n2\n');                         // no $& expansion
    expect(readFile({ path: 'missing.txt' }, home).isError).toBe(true);
  });

  it('a long file comes in pieces that fit one tool answer, each saying where to read on', () => {
    writeFileSync(join(home, 'big.txt'), Array.from({ length: 4000 }, (_, i) => `line ${i + 1} ${'x'.repeat(40)}`).join('\n') + '\n');
    const t = (readFile({ path: 'big.txt' }, home).content[0] as any).text as string;
    expect(t.length).toBeLessThan(2 * MAX_OUT + 200);
    const m = t.match(/\[lines 1-(\d+) of 4000: read on with offset (\d+)\]$/)!;
    expect(Number(m[2])).toBe(Number(m[1]) + 1);
    expect((readFile({ path: 'big.txt', offset: 4000 }, home).content[0] as any).text).toBe(`  4000\tline 4000 ${'x'.repeat(40)}`);
  });

  it('reads an image as an image', () => {
    writeFileSync(join(home, 'a.png'), Buffer.from([137, 80, 78, 71]));
    expect(readFile({ path: 'a.png' }, home).content[0]).toEqual({ type: 'image', data: 'iVBORw==', mimeType: 'image/png' });
  });

  it('glob and grep find files and lines; node_modules is skipped', async () => {
    writeFile({ path: 'p/src/x.ts', content: 'const needle = 1;\n' }, home);
    writeFile({ path: 'p/node_modules/y.ts', content: 'needle\n' }, home);
    const found = (glob({ pattern: '**/*.ts', path: 'p' }, home).content[0] as any).text as string;
    expect(found).toContain(join(home, 'p', 'src', 'x.ts'));
    expect(found).not.toContain('node_modules');
    const hits = (await grep({ pattern: 'need+le', path: 'p', glob: '*.ts' }, home)).content[0] as any;
    expect(hits.text).toMatch(/x\.ts:1:const needle = 1;/);
    expect(hits.text).not.toMatch(/node_modules/);
  });

  it('runs a command in the folder asked for, with its exit code', async () => {
    const r = await runOwn('bash', { command: 'echo hello', cwd: home }, home);
    expect((r!.content[0] as any).text).toMatch(/hello\s*\n\[exit code 0\]$/);
    expect(await runOwn('nope', {}, home)).toBeUndefined();
  });

  it('long output keeps its start and end; paths are under the home folder', () => {
    const c = clip('a'.repeat(50) + 'b'.repeat(50), 20);
    expect(c.startsWith('a'.repeat(10))).toBe(true);
    expect(c.endsWith('b'.repeat(10))).toBe(true);
    expect(where('~/x', '/h')).toBe(join('/h', 'x'));
  });
});

describe('end to end: the session and Blob through a fake relay', () => {
  /** Forwards binary frames between the two sides and says who is there, as the relay does. */
  function relay() {
    const socks: { role: string; s: any }[] = [];
    const open = (url: string): Socket => {
      const role = new URL(url).searchParams.get('role')!;
      const s: any = {
        binaryType: '', readyState: 1, onopen: null, onmessage: null, onclose: null,
        send(d: string | ArrayBuffer) {
          if (typeof d === 'string') { if (JSON.parse(d).t === 'unpair') for (const x of [...socks]) x.s.drop(4000); return; }
          for (const o of socks) if (o.s !== s) setTimeout(() => o.s.onmessage?.({ data: d.slice(0) }), 0);
        },
        close() { s.drop(1000); },
        drop(code: number) {
          const i = socks.findIndex(x => x.s === s);
          if (i < 0) return;
          socks.splice(i, 1);
          s.readyState = 3;
          setTimeout(() => s.onclose?.({ code }), 0);
          for (const o of socks) setTimeout(() => o.s.onmessage?.({ data: JSON.stringify({ t: 'peer', on: false }) }), 0);
        },
      };
      socks.push({ role, s });
      setTimeout(() => {
        s.onopen?.({});
        const others = socks.filter(x => x.s !== s);
        s.onmessage?.({ data: JSON.stringify({ t: 'peer', on: others.length > 0 }) });
        for (const o of others) o.s.onmessage?.({ data: JSON.stringify({ t: 'peer', on: true }) });
      }, 0);
      return s;
    };
    return { open };
  }
  const until = async (f: () => boolean) => { for (let i = 0; i < 400 && !f(); i++) await new Promise(r => setTimeout(r, 5)); };

  it('the session waits for the Yes, then a call with a long answer runs over there and comes back whole', async () => {
    const r = relay(), info = createRoom('https://relay.test');
    let yes: (v: boolean) => void = () => {};
    const big = 'x'.repeat(150_000);
    const p = new Pairing(info, { open: r.open });
    const ended: string[] = [];
    new RemoteHost({
      link: p, approve: () => new Promise(res => { yes = res; }),
      run: async (tool, a) => (tool === 'bash' ? { content: [{ type: 'text', text: `${a.command}:${big}` }] } : undefined),
      log: () => {}, using: () => {}, ended: why => ended.push(why),
    });
    await p.connect();
    const agent = new Remote(parseLink(remoteLink(info.site, info.room, info.secret))!, { open: r.open });
    await agent.connect();
    const answer = agent.call('bash', { command: 'make test' });
    await until(() => agent.state === 'waiting');
    expect(agent.state).toBe('waiting');
    yes(true);
    const a = await answer;
    expect(agent.state).toBe('ready');
    expect((a.content[0] as any).text).toBe(`make test:${big}`);
    agent.bye();
    await until(() => ended.length > 0);
    expect(ended).toEqual(['bye']);
    agent.close();
  }, 20_000);

  it('a No reaches the session, which then says so for every call', async () => {
    const r = relay(), info = createRoom('https://relay.test');
    const p = new Pairing(info, { open: r.open });
    new RemoteHost({ link: p, approve: async () => false, run: async () => undefined, log: () => {}, using: () => {}, ended: () => {} });
    await p.connect();
    const agent = new Remote(parseLink(remoteLink(info.site, info.room, info.secret))!, { open: r.open });
    await agent.connect();
    const a = await agent.call('bash', { command: 'ls' }, 5000);
    expect(agent.state).toBe('refused');
    expect((a.content[0] as any).text).toMatch(/said No/);
  }, 20_000);
});
