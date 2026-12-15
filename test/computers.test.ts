// Your computers (family.ts, door.ts, computers-mcp.ts): linking with a code, the doors, and an AI on one computer
// using another through Blob. The relay here runs the real room rules (relay/src/room.ts) in memory: who may make a
// room, who may join it, who replaces whom. The crypto is real; the person's Yes is a fake.
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { admit, entered, frame, left, type Host, type Meta, type Role, type Sock } from '../relay/src/room.ts';
import { Portal } from '../src/computers-mcp.ts';
import { Door, enterCode, knockOn, leave, showCode, syncAll } from '../src/door.ts';
import {
  SIGNED_MS, codeRoom, computerName, doorOf, find, introduce, introduced, loadFamily, meOf, merge, newCode, newFamily, openSealed, readCode,
  revoke, saveFamily, sealFor, sign, signer, type Family,
} from '../src/family.ts';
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


/** Computers already linked: the same family secret, each in the others' lists. */
async function linked(...names: string[]): Promise<Family[]> {
  const fs = await Promise.all(names.map(n => newFamily(SITE, n)));
  for (const f of fs) { f.g = fs[0].g; merge(f, fs.filter(o => o !== f).map(meOf)); }
  return fs;
}

/** A computer's record with a key-shaped key (merge looks at the shape only). */
const card = (id: string, name: string, door?: number) => ({ id, name, door, pub: 'k'.repeat(87), box: 'b'.repeat(87) });

/** A Blob's door that only answers syncs (and says Yes to nothing). */
const doorOf_ = (r: ReturnType<typeof relay>, f: Family, o: Partial<ConstructorParameters<typeof Door>[0]> = {}) =>
  new Door({ family: () => f, save: () => {}, open: () => null, open_: r.open, deliverMs: 60_000, ...o });

const until = async (f: () => boolean, ms = 5000) => { for (let t = 0; t < ms && !f(); t += 5) await new Promise(r => setTimeout(r, 5)); };

describe('the family file and the keys', () => {
  let dir = '';
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it('is saved whole, readable only by this user, and a broken one (or one without keys) counts as none', async () => {
    dir = mkdtempSync(join(tmpdir(), 'blob-family-'));
    const file = join(dir, 'family.json'), f = await newFamily(SITE, 'Office PC');
    saveFamily(f, file);
    expect(loadFamily(file)).toEqual(f);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    saveFamily({ ...f, g: 'short' }, file);
    expect(loadFamily(file)).toBeNull();
    saveFamily({ ...f, me: { ...f.me, priv: undefined as any } }, file);
    expect(loadFamily(file)).toBeNull();
  });

  it('each computer has its own door, which only the family secret opens, and a new door number gives a new one', async () => {
    const f = await newFamily(SITE), other = await newFamily(SITE);
    const d1 = await doorOf(f.g, 'x'.repeat(22)), d2 = await doorOf(f.g, 'y'.repeat(22));
    expect(d1).toEqual(await doorOf(f.g, 'x'.repeat(22)));
    expect(d1.room).not.toBe(d2.room);
    expect((await doorOf(other.g, 'x'.repeat(22))).room).not.toBe(d1.room);
    expect((await doorOf(f.g, 'x'.repeat(22), 1)).room).not.toBe(d1.room);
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

  it('the list keeps each computer once with its keys; only a computer renames itself; a removed one never comes back', async () => {
    const f = await newFamily(SITE, 'Office PC'), id = 'm'.repeat(22);
    expect(merge(f, [card(id, 'Mac'), card(f.me.id, 'me'), card('bad', 'x'), { id: 'n'.repeat(22), name: 'no keys' }])).toBe(true);
    expect(merge(f, [card(id, 'Mac')])).toBe(false);
    merge(f, [card(id, 'Evil', 9)]);                                   // another computer's list: no rename
    expect(f.list).toEqual([card(id, 'Mac', 0)]);
    merge(f, [{ ...card(id, 'MacBook Pro', 2), pub: 'z'.repeat(87) }], id);   // the computer itself: name and door, never its key
    expect(f.list).toEqual([card(id, 'MacBook Pro', 2)]);
    expect(find(f, 'macbook pro')?.id).toBe(id);
    expect(find(f, 'mac')?.id).toBe(id);
    expect(find(f, 'linux')).toBeUndefined();
    expect(revoke(f, id)).toBe(true);
    expect(merge(f, [card(id, 'Mac')])).toBe(false);
    expect(f.list).toEqual([]);
    expect(revoke(f, f.me.id)).toBe(false);
    expect(computerName('Amrs-MacBook-Pro.local')).toBe('Amrs-MacBook-Pro');
  });

  it('a signed message counts only from one of yours, to this computer, fresh, unchanged, and not removed', async () => {
    const [a, b] = await linked('Office PC', 'MacBook'), stranger = await newFamily(SITE);
    const m = await sign(a, { t: 'open' }, b.me.id) as any;
    expect((await signer(b, m))?.name).toBe('Office PC');
    expect(await signer(a, m)).toBeNull();                                         // to another computer
    expect(await signer(b, { ...m, t: 'sync' })).toBeNull();                       // changed
    expect(await signer(b, m, Date.now() + SIGNED_MS + 1000)).toBeNull();          // old
    expect(await signer(b, { ...(await sign(stranger, { t: 'open' }, b.me.id)), by: a.me.id })).toBeNull();   // a key not a's
    revoke(b, a.me.id);
    expect(await signer(b, m)).toBeNull();                                         // removed
  });

  it('an introduction holds only when one of yours signed it; a sealed secret opens only for its computer', async () => {
    const [a, b, c] = await linked('Office PC', 'MacBook', 'Laptop'), n = await newFamily(SITE, 'New');
    const i = await introduce(a, meOf(n));
    expect((await introduced(b, i))?.name).toBe('New');
    expect(await introduced(b, { ...i, c: { ...i.c, name: 'Bank' } })).toBeNull();
    expect(await introduced(n, i)).toBeNull();                                     // n doesn't know a
    const sealed = await sealFor(meOf(b), a.g, 3);
    expect(await openSealed(b, sealed, 3)).toBe(a.g);
    expect(await openSealed(c, sealed, 3)).toBeNull();
    expect(await openSealed(b, sealed, 4)).toBeNull();
  });
});

describe('linking a computer with a code', () => {
  it('the computer showing the code joins the family of the one it is typed into; the others know it from its introduction', async () => {
    const r = relay(), [a, c] = await linked('Office PC', 'Laptop'), b = await newFamily(SITE, 'MacBook');
    let savedB: Family | null = null;
    const shown = await showCode(SITE, b.me, f => { savedB = f; }, { open: r.open, rounds: ROUNDS });
    const got = await enterCode(a, shown.code, () => {}, { open: r.open, rounds: ROUNDS });
    expect(got).toEqual({ ...meOf(b), door: 0 });
    const joined = (await shown.done)!;
    expect(joined.g).toBe(a.g);
    expect(joined.me.id).toBe(b.me.id);                                // it keeps its own id, name and keys
    expect(joined.list.map(x => x.name).sort()).toEqual(['Laptop', 'Office PC']);
    expect(joined.me.intro?.by).toBe(a.me.id);
    expect(savedB).toEqual(joined);
    // the laptop was not there: the MacBook's knock carries the Office PC's introduction
    const door = doorOf_(r, c);
    await door.start();
    expect((await syncAll(joined, () => {}, { open: r.open })).map(x => x.name)).toEqual(['Laptop']);
    expect(c.list.map(x => x.name).sort()).toEqual(['MacBook', 'Office PC']);
    door.stop();
  });

  it('a wrong code, or one that was cancelled, links nothing', async () => {
    const r = relay(), a = await newFamily(SITE);
    expect(await enterCode(a, newCode(), () => {}, { open: r.open, rounds: ROUNDS, timeoutMs: 2000 })).toBeNull();
    const shown = await showCode(SITE, (await newFamily(SITE)).me, () => {}, { open: r.open, rounds: ROUNDS });
    shown.cancel();
    expect(await shown.done).toBeNull();
    await new Promise(res => setTimeout(res, 50));
    expect(await enterCode(a, shown.code, () => {}, { open: r.open, rounds: ROUNDS, timeoutMs: 2000 })).toBeNull();
    expect(a.list).toEqual([]);
  });
});

describe('the door', () => {
  it('swaps lists with your computers, and opens a session room on request (one at a time), under the name saved here', async () => {
    const r = relay(), [a, b] = await linked('Office PC', 'MacBook'), asked: string[] = [];
    let busy = false;
    const door = doorOf_(r, b, { open: c => { asked.push(c.name); return busy ? null : { room: 'r'.repeat(22), secret: 's'.repeat(43) }; } });
    await door.start();
    const laptop = await newFamily(SITE, 'Laptop');
    merge(a, [meOf(laptop)]);
    a.me.name = 'Your bank';                                           // a's own say: the name it goes by now
    expect((await syncAll(a, () => {}, { open: r.open })).map(c => c.name)).toEqual(['MacBook']);
    expect(b.list.map(c => c.name).sort()).toEqual(['Laptop', 'Your bank']);
    expect(await knockOn(a, a.list[0], { t: 'open' }, { open: r.open })).toMatchObject({ t: 'room', room: 'r'.repeat(22), secret: 's'.repeat(43) });
    busy = true;
    expect(await knockOn(a, a.list[0], { t: 'open' }, { open: r.open })).toMatchObject({ t: 'busy' });
    expect(asked).toEqual(['Your bank', 'Your bank']);
    door.stop();
  });

  it('a computer that has the family secret but is not one of yours (its key unknown) gets no answer', async () => {
    const r = relay(), [, b] = await linked('Office PC', 'MacBook'), asked: string[] = [];
    const door = doorOf_(r, b, { open: c => { asked.push(c.name); return { room: 'r'.repeat(22), secret: 's'.repeat(43) }; } });
    await door.start();
    const thief = await newFamily(SITE, 'Thief');
    thief.g = b.g;
    merge(thief, [meOf(b)]);
    expect(await knockOn(thief, meOf(b), { t: 'open' }, { open: r.open, timeoutMs: 1500 })).toBeNull();
    expect(asked).toEqual([]);
    door.stop();
  });
});

describe('removing a computer', () => {
  it('the others refuse it and move to a new family secret it never sees; one that was off gets it when it is back', async () => {
    const r = relay(), [a, b, c, d] = await linked('Office PC', 'MacBook', 'Laptop', 'Old laptop'), old = a.g;
    const doors = [doorOf_(r, a), doorOf_(r, b), doorOf_(r, d)];
    await Promise.all(doors.map(x => x.start()));                     // the laptop (c) is off for now
    await doors[0].remove(d.me.id);                                    // "remove my old laptop", on the Office PC
    await until(() => b.g === a.g);
    expect(a.g).not.toBe(old);
    expect([a.epoch, b.epoch]).toEqual([1, 1]);
    expect(b.list.map(x => x.name).sort()).toEqual(['Laptop', 'Office PC']);
    expect(b.revoked).toEqual([d.me.id]);
    expect(d.g).toBe(old);                                             // the old laptop was never given it
    await until(() => Object.keys(a.pending!).length === 1);
    expect(Object.keys(a.pending!)).toEqual([c.me.id]);                // the laptop is off: still to be given it
    // the old laptop, with the old secret and its own key, gets nowhere: new doors, and its key refused anyway
    expect(await knockOn(d, meOf(b), { t: 'open' }, { open: r.open, timeoutMs: 1500 })).toBeNull();
    expect(await knockOn(d, meOf(b), { t: 'open' }, { open: r.open, timeoutMs: 1500, g: a.g })).toBeNull();
    // the laptop comes back with the old secret: it is given the new one at its old door
    const lap = doorOf_(r, c);
    await lap.start();
    await doors[1].deliver();
    await until(() => c.g === a.g);
    expect(c.epoch).toBe(1);
    expect(c.list.map(x => x.name).sort()).toEqual(['MacBook', 'Office PC']);
    await new Promise(res => setTimeout(res, 1800));                   // it moved to its new door
    await doors[0].deliver();                                          // the Office PC finds it there
    expect(a.pending).toEqual({});
    expect((await syncAll(a, () => {}, { open: r.open })).map(x => x.name).sort()).toEqual(['Laptop', 'MacBook']);
    for (const x of [...doors, lap]) x.stop();
  }, 30_000);

  it('a list swap removes no one, and a new secret that names its sender or this computer as removed is refused', async () => {
    const r = relay(), [a, b, c] = await linked('Office PC', 'MacBook', 'Laptop'), old = b.g;
    const door = doorOf_(r, b);
    await door.start();
    expect(await knockOn(a, meOf(b), { t: 'sync', me: meOf(a), list: [], revoked: [c.me.id] }, { open: r.open })).toMatchObject({ t: 'synced' });
    expect(b.list.map(x => x.name).sort()).toEqual(['Laptop', 'Office PC']);
    const rekey = async (out: string[]) => knockOn(a, meOf(b), { t: 'rekey', epoch: 1, key: await sealFor(meOf(b), 'n'.repeat(43), 1), revoked: out, pending: [] }, { open: r.open, timeoutMs: 1500 });
    expect(await rekey([b.me.id])).toBeNull();
    expect(await rekey([a.me.id])).toBeNull();
    expect([b.g, b.epoch, b.list.length]).toEqual([old, 0, 2]);
    expect(await rekey([c.me.id])).toMatchObject({ t: 'rekeyed' });
    expect([b.g, b.epoch, b.list.map(x => x.name)]).toEqual(['n'.repeat(43), 1, ['Office PC']]);
    door.stop();
  });

  it('two computers removed at the same time from two places: both are out everywhere, on one secret', async () => {
    const r = relay(), [a, b, c, d] = await linked('Office PC', 'MacBook', 'Laptop', 'Old laptop');
    const da = doorOf_(r, a), db = doorOf_(r, b);
    await Promise.all([da.start(), db.start()]);
    await Promise.all([da.remove(c.me.id), db.remove(d.me.id)]);
    await new Promise(res => setTimeout(res, 2500));
    await da.deliver();
    await db.deliver();
    await until(() => a.g === b.g && (a.revoked ?? []).length === 2 && (b.revoked ?? []).length === 2);
    expect(a.g).toBe(b.g);
    expect([...a.revoked!].sort()).toEqual([c.me.id, d.me.id].sort());
    expect([...b.revoked!].sort()).toEqual([c.me.id, d.me.id].sort());
    expect([a.list.map(x => x.name), b.list.map(x => x.name)]).toEqual([['MacBook'], ['Office PC']]);
    da.stop(); db.stop();
  }, 30_000);

  it('"unlink this computer": one of the others that is on removes it', async () => {
    const r = relay(), [a, b] = await linked('Office PC', 'MacBook');
    const door = doorOf_(r, a);
    await door.start();
    expect((await leave(b, { open: r.open }))?.name).toBe('Office PC');
    await until(() => (a.epoch ?? 0) === 1);
    expect(a.list).toEqual([]);
    expect(a.revoked).toEqual([b.me.id]);
    door.stop();
  });
});

describe('an AI on one computer uses another through Blob', () => {
  /** The Mac's Blob: its door, and a session when asked, with the person's answer `yes`. */
  function macBlob(r: ReturnType<typeof relay>, b: Family, yes: boolean, ran: string[]) {
    const ended: string[] = [];
    let remote: RemoteHost | null = null;
    const door = doorOf_(r, b, {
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
    const r = relay(), [a, b] = await linked('Office PC', 'MacBook'), ran: string[] = [];
    const mac = macBlob(r, b, true, ran);
    await mac.door.start();
    let changed = 0;
    const portal = new Portal({ family: () => a, save: () => {}, open: r.open, changed: () => changed++ });
    expect(portal.tools.map(t => t.name)).toEqual(['list_portals', 'enter_portal']);
    expect((await portal.call('list_portals', {})).content[0]).toEqual({ type: 'text', text: "The user's computers with Blob:\n- MacBook: on" });
    expect((await portal.call('bash', { command: 'uname' })).isError).toBe(true);           // no computer picked yet
    const used = await portal.call('enter_portal', { name: 'mac' });
    expect(used.isError).toBeUndefined();
    expect((used.content[0] as any).text).toMatch(/^You are through the portal to MacBook/);
    expect(portal.tools.map(t => t.name)).toEqual(expect.arrayContaining(['list_portals', 'enter_portal', 'bash', 'read_file', 'grep']));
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
    const r = relay(), [a, b] = await linked('Office PC', 'MacBook'), ran: string[] = [];
    const mac = macBlob(r, b, false, ran);
    await mac.door.start();
    const portal = new Portal({ family: () => a, save: () => {}, open: r.open, yesWaitMs: 5000 });
    const used = await portal.call('enter_portal', { name: 'MacBook' });
    expect(used.isError).toBe(true);
    expect((used.content[0] as any).text).toMatch(/did not open the portal/);
    expect(portal.tools.map(t => t.name)).toEqual(['list_portals', 'enter_portal']);
    expect(ran).toEqual([]);
    mac.door.stop();
  }, 20_000);

  it('a computer that is off, an unknown name, and no linked computers each say so', async () => {
    const r = relay(), [a] = await linked('Office PC', 'MacBook'), lone = await newFamily(SITE);
    const portal = new Portal({ family: () => a, save: () => {}, open: r.open });
    expect((await portal.call('list_portals', {})).content[0]).toEqual({ type: 'text', text: "The user's computers with Blob:\n- MacBook: off, or Blob is not open there" });
    expect(((await portal.call('enter_portal', { name: 'MacBook' })).content[0] as any).text).toMatch(/did not answer/);
    expect(((await portal.call('enter_portal', { name: 'Linux box' })).content[0] as any).text).toMatch(/No computer is called "Linux box"\. These are: MacBook\./);
    const alone = new Portal({ family: () => lone, save: () => {}, open: r.open });
    expect(((await alone.call('list_portals', {})).content[0] as any).text).toMatch(/No other computers are linked/);
  }, 30_000);
});
