// Your computers (family.ts, door.ts, computers-mcp.ts): linking with a code, the doors, and an AI on one computer
// using another through Blob. The relay here runs the real room rules (relay/src/room.ts) in memory: who may make a
// room, who may join it, who replaces whom. The crypto is real; the person's Yes is a fake.
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { admit, entered, frame, left, type Host, type Meta, type Role, type Sock } from '../relay/src/room.ts';
import { Portal } from '../src/computers-mcp.ts';
import { Door, enterCode, knockOn, showCode, syncAll } from '../src/door.ts';
import { codeRoom, computerName, doorOf, find, loadFamily, merge, newCode, newFamily, readCode, saveFamily, type Family } from '../src/family.ts';
import { Pairing, createRoom, type Socket } from '../src/pair.ts';
import { RemoteHost } from '../src/remote-host.ts';

const SITE = 'https://relay.test';
const ROUNDS = 1000;                                       // the code's PBKDF2 rounds: 600 000 for real, fewer here

/** The relay in memory, with the real room rules. Frames arrive in order, one tick later. */
function relay() {
  const rooms = new Map<string, { meta?: Meta; socks: { role: Role; c: any; srv: Sock }[] }>();
  const open = (url: string): Socket => {
    const u = new URL(url), id = u.pathname.split('/').pop()!, role = u.searchParams.get('role') as Role;
    const auth = u.searchParams.get('auth')!, who = u.searchParams.get(role === 'pc' ? 'pc' : 'dev')!;
    if (!rooms.has(id)) rooms.set(id, { socks: [] });
    const room = rooms.get(id)!;
    const host: Host = {
      meta: async () => room.meta, save: async m => { room.meta = m; }, wipe: async () => { room.meta = undefined; }, alarm: async () => {},
      socks: r => room.socks.filter(x => !r || x.role === r).map(x => x.srv),
    };
    const later = (f: () => void) => setTimeout(f, 0);
    const copy = (d: string | ArrayBuffer) => (typeof d === 'string' ? d : d.slice(0));
    const c: any = {
      binaryType: '', readyState: 0, onopen: null, onmessage: null, onclose: null,
      send(d: string | ArrayBuffer) { if (c.readyState === 1) { const x = copy(d); later(() => void frame(host, role, srv, x, Date.now())); } },
      close() { shut(1000); },
    };
    const srv: Sock = {
      send(d) { if (c.readyState === 1) { const x = copy(d); later(() => c.onmessage?.({ data: x })); } },
      close(code = 1000) { shut(code); },
    };
    const entry = { role, c, srv };
    function shut(code: number) {
      if (c.readyState === 3) return;
      const was = c.readyState === 1;
      c.readyState = 3;
      room.socks = room.socks.filter(x => x !== entry);
      later(() => c.onclose?.({ code }));
      if (was) void left(host, role, srv, Date.now());
    }
    later(async () => {
      const refused = await admit(host, role, auth, Date.now(), who);
      if (refused) { c.readyState = 3; later(() => c.onclose?.({ code: refused })); return; }
      c.readyState = 1;
      room.socks.push(entry);
      c.onopen?.({});
      entered(host, role, srv);
    });
    return c;
  };
  return { open, rooms };
}

/** Two computers already linked: the same family secret, each in the other's list. */
function twoLinked(): { a: Family; b: Family } {
  const a = newFamily(SITE, 'Office PC'), b = newFamily(SITE, 'MacBook');
  b.g = a.g;
  merge(a, [{ id: b.me.id, name: b.me.name }]);
  merge(b, [{ id: a.me.id, name: a.me.name }]);
  return { a, b };
}

const until = async (f: () => boolean, ms = 5000) => { for (let t = 0; t < ms && !f(); t += 5) await new Promise(r => setTimeout(r, 5)); };

describe('the family file and the derived keys', () => {
  let dir = '';
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it('is saved whole, readable only by this user, and a broken one counts as none', () => {
    dir = mkdtempSync(join(tmpdir(), 'blob-family-'));
    const file = join(dir, 'family.json'), f = newFamily(SITE, 'Office PC');
    saveFamily(f, file);
    expect(loadFamily(file)).toEqual(f);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    saveFamily({ ...f, g: 'short' }, file);
    expect(loadFamily(file)).toBeNull();
  });

  it('each computer has its own door, which only the family secret opens, and a new door number gives a new one', async () => {
    const f = newFamily(SITE), other = newFamily(SITE);
    const d1 = await doorOf(f.g, 'x'.repeat(22)), d2 = await doorOf(f.g, 'y'.repeat(22));
    expect(d1).toEqual(await doorOf(f.g, 'x'.repeat(22)));
    expect(d1.room).not.toBe(d2.room);
    expect((await doorOf(other.g, 'x'.repeat(22))).room).not.toBe(d1.room);
    expect((await doorOf(f.g, 'x'.repeat(22), 1)).room).not.toBe(d1.room);
    for (const v of Object.values(d1)) expect(v).toMatch(/^[\w-]+$/);
    expect(d1.room).toHaveLength(22);
    expect(d1.secret).toHaveLength(43);
  });

  it('a code is 10 characters that cannot be mistaken, typed in any case with or without the dash', async () => {
    const c = newCode();
    expect(c).toMatch(/^[2-9A-HJKMNP-TV-Z]{5}-[2-9A-HJKMNP-TV-Z]{5}$/);
    expect(readCode(c.toLowerCase().replace('-', ' '))).toBe(c.replace('-', ''));
    expect(readCode('K7Q4M-2XD9O')).toBeNull();                       // O is not in the alphabet
    expect(readCode('short')).toBeNull();
    expect(await codeRoom(c, ROUNDS)).toEqual(await codeRoom(c.toLowerCase(), ROUNDS));
    expect((await codeRoom(c, ROUNDS)).room).not.toBe((await codeRoom(newCode(), ROUNDS)).room);
  });

  it('the list keeps each computer once, takes new names and newer doors, never this computer; a name finds it', () => {
    const f = newFamily(SITE, 'Office PC'), id = 'm'.repeat(22);
    expect(merge(f, [{ id, name: 'Mac' }, { id: f.me.id, name: 'me' }, { id: 'bad', name: 'x' }])).toBe(true);
    expect(merge(f, [{ id, name: 'Mac' }])).toBe(false);
    merge(f, [{ id, name: 'Evil', door: 9 }]);                          // another computer's list: no rename
    expect(f.list).toEqual([{ id, name: 'Mac', door: 0 }]);
    merge(f, [{ id, name: 'MacBook Pro', door: 2 }, { id, name: 'MacBook Pro', door: 1 }], id);   // the computer itself
    expect(f.list).toEqual([{ id, name: 'MacBook Pro', door: 2 }]);
    expect(find(f, 'macbook pro')?.id).toBe(id);
    expect(find(f, 'mac')?.id).toBe(id);
    expect(find(f, 'linux')).toBeUndefined();
    expect(computerName('Amrs-MacBook-Pro.local')).toBe('Amrs-MacBook-Pro');
  });
});

describe('linking a computer with a code', () => {
  it('the computer showing the code joins the family of the one it is typed into; both know each other', async () => {
    const r = relay(), a = newFamily(SITE, 'Office PC'), b = newFamily(SITE, 'MacBook');
    merge(a, [{ id: 'c'.repeat(22), name: 'Laptop' }]);              // a family already: the new one joins all of it
    let savedB: Family | null = null;
    const shown = await showCode(SITE, b.me, f => { savedB = f; }, { open: r.open, rounds: ROUNDS });
    const got = await enterCode(a, shown.code, () => {}, { open: r.open, rounds: ROUNDS });
    expect(got).toEqual({ id: b.me.id, name: 'MacBook', door: 0 });
    const joined = await shown.done;
    expect(joined?.g).toBe(a.g);
    expect(joined?.me.id).toBe(b.me.id);                              // it keeps its own id and name
    expect(joined?.list.map(c => c.name).sort()).toEqual(['Laptop', 'Office PC']);
    expect(savedB).toEqual(joined);
    expect(a.list.map(c => c.name)).toContain('MacBook');
  });

  it('a wrong code, or one that was cancelled, links nothing', async () => {
    const r = relay(), a = newFamily(SITE);
    expect(await enterCode(a, newCode(), () => {}, { open: r.open, rounds: ROUNDS, timeoutMs: 2000 })).toBeNull();
    const shown = await showCode(SITE, newFamily(SITE).me, () => {}, { open: r.open, rounds: ROUNDS });
    shown.cancel();
    expect(await shown.done).toBeNull();
    await new Promise(res => setTimeout(res, 50));
    expect(await enterCode(a, shown.code, () => {}, { open: r.open, rounds: ROUNDS, timeoutMs: 2000 })).toBeNull();
    expect(a.list).toEqual([]);
  });
});

describe('the door', () => {
  it('swaps lists with your computers, and opens a session room on request (one at a time)', async () => {
    const r = relay(), { a, b } = twoLinked();
    let busy = false;
    const door = new Door({ family: () => b, save: () => {}, open: () => (busy ? null : { room: 'r'.repeat(22), secret: 's'.repeat(43) }), open_: r.open });
    await door.start();
    merge(a, [{ id: 'l'.repeat(22), name: 'Laptop' }]);
    expect((await syncAll(a, () => {}, { open: r.open })).map(c => c.name)).toEqual(['MacBook']);
    expect(b.list.map(c => c.name).sort()).toEqual(['Laptop', 'Office PC']);   // the door learnt of the laptop
    expect(await knockOn(a, a.list[0], { t: 'open', from: { id: a.me.id, name: a.me.name } }, { open: r.open })).toEqual({ t: 'room', room: 'r'.repeat(22), secret: 's'.repeat(43) });
    busy = true;
    expect(await knockOn(a, a.list[0], { t: 'open', from: { id: a.me.id, name: a.me.name } }, { open: r.open })).toEqual({ t: 'busy' });
    door.stop();
  });

  it('the person is shown the name saved here, never the one an open request brings', async () => {
    const r = relay(), { a, b } = twoLinked(), asked: string[] = [];
    const door = new Door({ family: () => b, save: () => {}, open: c => { asked.push(c.name); return null; }, open_: r.open });
    await door.start();
    await knockOn(a, a.list[0], { t: 'open', from: { id: a.me.id, name: 'Your bank' } }, { open: r.open });
    await knockOn(a, a.list[0], { t: 'open', from: { id: 'n'.repeat(22), name: 'Laptop' } }, { open: r.open });
    expect(asked).toEqual(['Office PC', 'Laptop (a computer not seen here before)']);
    expect(b.list.map(c => c.name)).toEqual(['Office PC']);
    door.stop();
  });

  it('only the family secret gets in: another family\'s computer finds no door', async () => {
    const r = relay(), { a, b } = twoLinked();
    const door = new Door({ family: () => b, save: () => {}, open: () => ({ room: 'r'.repeat(22), secret: 's'.repeat(43) }), open_: r.open });
    await door.start();
    const stranger = newFamily(SITE);
    merge(stranger, [{ id: b.me.id, name: 'MacBook' }]);             // knows the id, not the secret
    expect(await knockOn(stranger, stranger.list[0], { t: 'open', from: { id: stranger.me.id, name: 'x' } }, { open: r.open, timeoutMs: 1500 })).toBeNull();
    door.stop();
    void a;
  });
});

describe('an AI on one computer uses another through Blob', () => {
  /** The Mac's Blob: its door, and a session when asked, with the person's answer `yes`. */
  function macBlob(r: ReturnType<typeof relay>, b: Family, yes: boolean, ran: string[]) {
    const ended: string[] = [];
    let remote: RemoteHost | null = null;
    const door = new Door({
      family: () => b, save: () => {}, open_: r.open,
      open: () => {
        if (remote) return null;
        const info = createRoom(SITE), p = new Pairing(info, { open: r.open });
        remote = new RemoteHost({
          link: p, approve: async () => yes,
          run: async (tool, args) => { ran.push(`${tool} ${String(args.command ?? '')}`); return tool === 'bash' ? { content: [{ type: 'text', text: 'Darwin' }] } : undefined; },
          log: () => {}, using: () => {}, ended: why => { ended.push(why); remote = null; },
        });
        void p.connect();
        return { room: info.room, secret: info.secret };
      },
    });
    return { door, ended };
  }

  it('lists the computers, picks one; after the Yes there its tools appear here and run there', async () => {
    const r = relay(), { a, b } = twoLinked(), ran: string[] = [];
    const mac = macBlob(r, b, true, ran);
    await mac.door.start();
    let changed = 0;
    const portal = new Portal({ family: () => a, save: () => {}, open: r.open, changed: () => changed++ });
    expect(portal.tools.map(t => t.name)).toEqual(['list_computers', 'use_computer']);
    expect((await portal.call('list_computers', {})).content[0]).toEqual({ type: 'text', text: "The user's computers with Blob:\n- MacBook: on" });
    expect((await portal.call('bash', { command: 'uname' })).isError).toBe(true);           // no computer picked yet
    const used = await portal.call('use_computer', { name: 'mac' });
    expect(used.isError).toBeUndefined();
    expect((used.content[0] as any).text).toMatch(/^You are on MacBook now/);
    expect(portal.tools.map(t => t.name)).toEqual(expect.arrayContaining(['list_computers', 'use_computer', 'bash', 'read_file', 'grep']));
    expect(changed).toBeGreaterThan(0);
    expect((await portal.call('bash', { command: 'uname' })).content[0]).toEqual({ type: 'text', text: 'Darwin' });
    expect(ran).toEqual(['bash uname']);
    portal.end();
    await until(() => mac.ended.length > 0);
    expect(mac.ended).toEqual(['bye']);
    mac.door.stop();
  }, 20_000);

  it('the AI side may reach the relay before the other computer has made the session room: it waits for it', async () => {
    const r = relay(), info = createRoom(SITE), p = new Pairing(info, { open: r.open });
    new RemoteHost({ link: p, approve: async () => true, run: async () => ({ content: [{ type: 'text', text: 'ok' }] }), log: () => {}, using: () => {}, ended: () => {} });
    const { Remote } = await import('../src/remote.ts');
    const agent = new Remote({ site: info.site, room: info.room, secret: info.secret }, { open: r.open });
    void agent.connect();                                            // first: the room isn't there, the relay says "gone"
    await new Promise(res => setTimeout(res, 300));
    void p.connect();
    expect(await agent.ready(10_000)).toBe(true);
    expect((await agent.call('bash', { command: 'x' })).content[0]).toEqual({ type: 'text', text: 'ok' });
    agent.close();
  }, 20_000);

  it('a No there: nothing runs, and the AI is told', async () => {
    const r = relay(), { a, b } = twoLinked(), ran: string[] = [];
    const mac = macBlob(r, b, false, ran);
    await mac.door.start();
    const portal = new Portal({ family: () => a, save: () => {}, open: r.open, yesWaitMs: 5000 });
    const used = await portal.call('use_computer', { name: 'MacBook' });
    expect(used.isError).toBe(true);
    expect((used.content[0] as any).text).toMatch(/said No/);
    expect(portal.tools.map(t => t.name)).toEqual(['list_computers', 'use_computer']);
    expect(ran).toEqual([]);
    mac.door.stop();
  }, 20_000);

  it('a computer that is off, an unknown name, and no linked computers each say so', async () => {
    const r = relay(), { a } = twoLinked();
    const portal = new Portal({ family: () => a, save: () => {}, open: r.open });
    expect((await portal.call('list_computers', {})).content[0]).toEqual({ type: 'text', text: "The user's computers with Blob:\n- MacBook: off, or Blob is not open there" });
    expect(((await portal.call('use_computer', { name: 'MacBook' })).content[0] as any).text).toMatch(/did not answer/);
    expect(((await portal.call('use_computer', { name: 'Linux box' })).content[0] as any).text).toMatch(/No computer is called "Linux box"\. These are: MacBook\./);
    const alone = new Portal({ family: () => newFamily(SITE), save: () => {}, open: r.open });
    expect(((await alone.call('list_computers', {})).content[0] as any).text).toMatch(/No other computers are linked/);
  }, 30_000);
});
