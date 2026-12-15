// Each Blob that is linked to your other computers keeps a door open on the relay (family.ts: doorOf): a room that
// only your computers can find and talk in. Another of your computers knocks to swap the list of your computers
// ('sync'), or to ask for a session ('open'): this Blob then makes a fresh session room (remote-host.ts asks the person
// here Yes first) and gives its address back through the door. Linking a new computer goes through a room of its own,
// found with the code it shows.
import { Pairing, type Socket } from './pair.ts';
import { isHello, pairKeys, randomB64url } from './pair-crypto.ts';
import { CODE_MS, codeRoom, doorOf, merge, meOf, newCode, type Computer, type Family } from './family.ts';
import { Joiner, split } from './remote-proto.ts';

export type Open = (url: string) => Socket;
export type DoorMsg =
  | { t: 'sync'; from: Computer; list: Computer[] } | { t: 'synced'; from: Computer; list: Computer[] }
  | { t: 'open'; from: Computer } | { t: 'room'; room: string; secret: string } | { t: 'busy' }
  | { t: 'join'; g: string; list: Computer[] } | { t: 'joined'; from: Computer };

const ID = /^[\w-]{22}$/;
const isComputer = (c: any): c is Computer => !!c && ID.test(c.id) && typeof c.name === 'string';

/**
 * Knocks once, as the room's phone: sends one message when the room's PC is there and gives back the first message
 * it answers with. Null when nobody is there (`timeoutMs`), or the room is gone or refuses.
 */
export async function knock(site: string, room: string, secret: string, dev: string, msg: object, o: { timeoutMs?: number; open?: Open } = {}): Promise<any | null> {
  const keys = await pairKeys(secret, room, 'phone');
  const url = `${site.replace(/^http/, 'ws')}/room/${room}?role=phone&auth=${keys.auth}&dev=${dev}`;
  return new Promise(res => {
    const ws = o.open ? o.open(url) : new WebSocket(url) as unknown as Socket;
    ws.binaryType = 'arraybuffer';
    const joiner = new Joiner();
    let ch: Awaited<ReturnType<typeof keys.channel>> | null = null, done = false, line: Promise<unknown> = Promise.resolve();
    const finish = (v: any) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { ws.close(); } catch { /* closed */ }
      res(v);
    };
    const timer = setTimeout(() => finish(null), o.timeoutMs ?? 8000);
    ws.onclose = () => finish(null);
    ws.onmessage = e => {
      line = line.then(async () => {
        const data = e.data as string | ArrayBuffer;
        if (typeof data === 'string') {
          const m = JSON.parse(data) as { t: string; on?: boolean };
          if (m.t === 'peer') { if (m.on) ws.send(await keys.hello()); } else finish(null);
          return;
        }
        if (isHello(data)) {
          if (ch) return;
          ch = await keys.channel(data);
          for (const part of split(msg, randomB64url(9))) ws.send(await ch.seal(part));
          return;
        }
        if (!ch) return;
        const m = joiner.add(await ch.open(data));
        if (m) finish(m);
      }).catch(() => { /* not from that room's PC */ });
    };
  });
}

/** Knocks on one of your computers' doors. */
export async function knockOn(f: Family, c: Computer, msg: DoorMsg, o: { timeoutMs?: number; open?: Open } = {}): Promise<any | null> {
  const d = await doorOf(f.g, c.id, c.door ?? 0);
  return knock(f.site, d.room, d.secret, d.dev, msg, o);
}

/** Swaps lists with each of your computers that is on: they learn of a new computer, this one of theirs. The ones that answered. */
export async function syncAll(f: Family, save: (f: Family) => void, o: { timeoutMs?: number; open?: Open } = {}): Promise<Computer[]> {
  const on: Computer[] = [];
  await Promise.all([...f.list].map(async c => {
    const r = await knockOn(f, c, { t: 'sync', from: meOf(f), list: f.list }, o);
    if (r?.t !== 'synced' || !isComputer(r.from)) return;
    on.push(f.list.find(x => x.id === r.from.id) ?? r.from);
    if (merge(f, [r.from, ...(Array.isArray(r.list) ? r.list : [])], r.from.id)) save(f);
  }));
  return on;
}

export interface DoorDeps {
  family(): Family;
  save(f: Family): void;
  /** One of your computers asks for a session here: the session room's address, or null (one is going already). */
  open(from: Computer): { room: string; secret: string } | null;
  open_?: Open;
  log?(line: string): void;
}

/** This computer's door: open while Blob runs. */
export class Door {
  private p: Pairing | null = null;
  private over = false;

  constructor(private d: DoorDeps) {}

  async start(): Promise<void> {
    if (this.over) return;
    const f = this.d.family(), door = await doorOf(f.g, f.me.id, f.me.door ?? 0);
    const p = this.p = new Pairing({ site: f.site, room: door.room, secret: door.secret, pc: f.me.pc }, { open: this.d.open_ });
    p.on('message', m => this.got(p, m as DoorMsg));
    p.on('unpaired', why => void this.lost(why));
    await p.connect();
    // A room no phone joined dies in 10 minutes: this computer knocks on its own door first, so the room stays.
    for (let i = 0; i < 6 && !this.over && this.p === p; i++) {
      if (await knock(f.site, door.room, door.secret, door.dev, { t: 'sync', from: meOf(f), list: [] }, { timeoutMs: 5000, open: this.d.open_ })) break;
      await new Promise(r => setTimeout(r, 1000 * (i + 1)));
    }
  }

  private got(p: Pairing, m: DoorMsg): void {
    const f = this.d.family();
    if (m.t === 'sync' && isComputer(m.from)) {
      if (merge(f, [m.from, ...(Array.isArray(m.list) ? m.list : [])], m.from.id)) this.d.save(f);
      p.post({ t: 'synced', from: meOf(f), list: f.list });
    } else if (m.t === 'open' && isComputer(m.from) && m.from.id !== f.me.id) {
      // the name the person here sees is the one saved here, never one the message brings
      const known = f.list.find(c => c.id === m.from.id);
      const r = this.d.open(known ?? { id: m.from.id, name: `${m.from.name.slice(0, 64)} (a computer not seen here before)` });
      p.post(r ? { t: 'room', room: r.room, secret: r.secret } : { t: 'busy' });
    }
  }

  /** The door's room is gone (this computer was off for a month): a new door, and the others are told of it. */
  private async lost(why: string): Promise<void> {
    if (this.over) return;
    this.d.log?.(`door lost (${why}): opening a new one`);
    const f = this.d.family();
    f.me.door = (f.me.door ?? 0) + 1;
    f.me.pc = randomB64url(16);
    this.d.save(f);
    await this.start();
    await syncAll(f, this.d.save, { open: this.d.open_ });
  }

  stop(): void { this.over = true; this.p?.close(); this.p = null; }
  /** This computer leaves your computers (unlink, uninstall): its door is ended at the relay. */
  end(): void { this.over = true; this.p?.unpair(); this.p = null; }
}

// ── linking a computer ──────────────────────────────────────────────────────

/**
 * On the computer that joins: a code to show, until one of your other computers types it in (`done` gives the
 * family it joined) or 5 minutes pass, or `cancel` (`done` gives null). This computer keeps its name and id; a family
 * it was in before is left for this one.
 */
export async function showCode(site: string, me: Family['me'], save: (f: Family) => void, o: { open?: Open; ms?: number; rounds?: number } = {}):
  Promise<{ code: string; done: Promise<Family | null>; cancel(): void }> {
  const code = newCode(), at = await codeRoom(code, o.rounds);
  const p = new Pairing({ site, room: at.room, secret: at.secret, pc: randomB64url(16) }, { open: o.open });
  let finish: (f: Family | null) => void = () => {};
  const done = new Promise<Family | null>(res => { finish = res; });
  const timer = setTimeout(() => { p.unpair(); finish(null); }, o.ms ?? CODE_MS);
  p.on('unpaired', () => { clearTimeout(timer); finish(null); });
  p.on('message', (m: DoorMsg) => {
    if (m.t !== 'join' || !/^[\w-]{43}$/.test(m.g) || !Array.isArray(m.list)) return;
    const f: Family = { site, g: m.g, me: { ...me, door: 0 }, list: [] };
    merge(f, m.list);
    if (!f.list.length) return;
    save(f);
    p.post({ t: 'joined', from: meOf(f) });
    clearTimeout(timer);
    setTimeout(() => p.unpair(), 1500);             // the answer leaves first; then the room is ended
    finish(f);
  });
  await p.connect();
  return { code, done, cancel: () => { clearTimeout(timer); p.unpair(); finish(null); } };
}

/** On one of your computers: the code another one shows. That computer, now one of yours; null when the code didn't work. */
export async function enterCode(f: Family, code: string, save: (f: Family) => void, o: { open?: Open; timeoutMs?: number; rounds?: number } = {}): Promise<Computer | null> {
  const at = await codeRoom(code, o.rounds);
  const r = await knock(f.site, at.room, at.secret, randomB64url(16), { t: 'join', g: f.g, list: [meOf(f), ...f.list] }, { timeoutMs: o.timeoutMs ?? 15_000, open: o.open });
  if (r?.t !== 'joined' || !isComputer(r.from) || r.from.id === f.me.id) return null;
  merge(f, [r.from], r.from.id);
  save(f);
  return f.list.find(c => c.id === r.from.id)!;
}
