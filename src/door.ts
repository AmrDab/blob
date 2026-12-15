// Each Blob that is linked to your other computers keeps a door open on the relay (family.ts: doorOf): a room that
// only your computers can find and talk in. Another of your computers knocks to swap the list of your computers
// ('sync'), to ask for a session ('open': this Blob makes a fresh session room, and remote-host.ts asks the person here
// Yes first), to leave ('remove'), or to hand over a new family secret after a computer was removed ('rekey'). Every
// message both ways is signed by the computer that sends it (family.ts: sign / signer); anything else is dropped.
// Linking a new computer goes through a room of its own, found with the code it shows.
import { Pairing, type Socket } from './pair.ts';
import { isHello, pairKeys, randomB64url } from './pair-crypto.ts';
import {
  CODE_MS, codeRoom, doorOf, introduce, introduced, isComputer, merge, meOf, newCode, openSealed, removeComputer, revoke,
  sealFor, sign, signer, type Computer, type Family,
} from './family.ts';
import { Joiner, split } from './remote-proto.ts';

export type Open = (url: string) => Socket;
type Knock = { timeoutMs?: number; open?: Open };
const DELIVER_MS = 5 * 60_000;
const BACK_MS = 60 * 60_000;                      // the back door's longest life: two removals at once settle in minutes

/**
 * Knocks once, as the room's phone: sends one message when the room's PC is there and gives back the first message
 * it answers with (or, with `then`, sends what `then` makes of that answer and gives back the next one). Null when
 * nobody is there (`timeoutMs`), or the room is gone or refuses.
 */
export async function knock(site: string, room: string, secret: string, dev: string, msg: object,
  o: Knock & { then?: (reply: any) => Promise<object | null> } = {}): Promise<any | null> {
  const keys = await pairKeys(secret, room, 'phone');
  const url = `${site.replace(/^http/, 'ws')}/room/${room}?role=phone&auth=${keys.auth}&dev=${dev}`;
  let then = o.then;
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
    const send = async (m: object) => { for (const part of split(m, randomB64url(9))) ws.send(await ch!.seal(part)); };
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
          await send(msg);
          return;
        }
        if (!ch) return;
        const m = joiner.add(await ch.open(data));
        if (!m) return;
        const step = then;
        then = undefined;
        const next = step ? await step(m) : null;
        if (next) await send(next); else finish(m);
      }).catch(() => { /* not from that room's PC */ });
    };
  });
}

/** Knocks on one of your computers' doors, signed; its answer only when that computer signed it. */
export async function knockOn(f: Family, c: Computer, msg: object, o: Knock & { g?: string } = {}): Promise<any | null> {
  const d = await doorOf(o.g ?? f.g, c.id, c.door ?? 0);
  const r = await knock(f.site, d.room, d.secret, d.dev, await sign(f, { ...msg, intro: f.me.intro }, c.id), o);
  return (await signer(f, r))?.id === c.id ? r : null;
}

/**
 * What a computer's message tells: itself, the computers it knows and, only with a new family secret (`rekey`), the ones
 * removed. A list swap never removes anyone. True when any of it is new.
 */
function learn(f: Family, m: any, from: string, removals = false): boolean {
  let changed = false;
  if (removals) for (const id of Array.isArray(m.revoked) ? m.revoked : []) changed = revoke(f, id) || changed;
  const said = [m.me?.id === from ? m.me : null, ...(Array.isArray(m.list) ? m.list : [])].filter(Boolean);
  return merge(f, said, from) || changed;
}

const syncMsg = (f: Family) => ({ t: 'sync', me: meOf(f), list: f.list });

/** Swaps lists with each of your computers that is on: they learn of a new computer, this one of theirs. The ones that answered. */
export async function syncAll(f: Family, save: (f: Family) => void, o: Knock = {}): Promise<Computer[]> {
  const on: Computer[] = [];
  await Promise.all([...f.list].map(async c => {
    const r = await knockOn(f, c, syncMsg(f), o);
    if (r?.t !== 'synced') return;
    on.push(c);
    if (learn(f, r, c.id)) save(f);
  }));
  return on;
}

/** "Unlink this computer": asks your other computers, one at a time, to remove it. The one that did, or null. */
export async function leave(f: Family, o: Knock = {}): Promise<Computer | null> {
  for (const c of f.list) if ((await knockOn(f, c, { t: 'remove' }, { timeoutMs: 6000, ...o }))?.t === 'removed') return c;
  return null;
}

export interface DoorDeps {
  family(): Family | null;
  save(f: Family): void;
  /** One of your computers asks for a session here: the session room's address, or null (one is going already). */
  open(from: Computer): { room: string; secret: string } | null;
  /** The family changed under this door: a computer left, or a new family secret came. */
  changed?(): void;
  open_?: Open;
  log?(line: string): void;
  deliverMs?: number;
}

/** This computer's door: open while Blob runs. */
export class Door {
  private p: Pairing | null = null;
  // the door at the secret before the last switch, open (for new secrets only) while this computer still has secrets to
  // hand out, for an hour at most: another of yours that switched at the same time can only reach this one there
  private back: Pairing | null = null;
  private backTimer: ReturnType<typeof setTimeout> | undefined;
  private over = false;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private d: DoorDeps) {}

  async start(): Promise<void> {
    const f = this.d.family();
    if (this.over || !f) return;
    const door = await doorOf(f.g, f.me.id, f.me.door ?? 0);
    const p = this.p = new Pairing({ site: f.site, room: door.room, secret: door.secret, pc: f.me.pc }, { open: this.d.open_ });
    p.on('message', m => void this.got(p, m).catch(e => this.d.log?.(`door: ${(e as Error).message}`)));
    p.on('unpaired', why => { if (this.p === p) void this.lost(why); });
    await p.connect();
    // A room no phone joined dies in 10 minutes: this computer knocks on its own door first, so the room stays.
    for (let i = 0; i < 6 && !this.over && this.p === p; i++) {
      if (await knock(f.site, door.room, door.secret, door.dev, await sign(f, syncMsg(f), f.me.id), { timeoutMs: 5000, open: this.d.open_ })) break;
      await new Promise(r => setTimeout(r, 1000 * (i + 1)));
    }
    if (!this.timer && !this.over) {
      this.timer = setInterval(() => void this.deliver(), this.d.deliverMs ?? DELIVER_MS);
      this.timer.unref?.();
    }
    void this.deliver();
  }

  private async got(p: Pairing, m: any): Promise<void> {
    const f = this.d.family();
    if (!f) return;
    let who = await signer(f, m);
    if (!who && m?.intro) {                         // a computer linked while this one was away: one of yours vouches for it
      const c = await introduced(f, m.intro);
      if (c && c.id === m.by && merge(f, [c])) { this.d.save(f); who = await signer(f, m); }
    }
    if (!who || (this.p !== p && this.back !== p) || (this.back === p && m.t !== 'rekey')) return;
    const reply = async (r: object) => p.post(await sign(f, r, who.id));
    if (who.id === f.me.id) { if (m.t === 'sync') await reply({ t: 'synced' }); return; }   // its own knock
    if (m.t === 'sync') {
      if (learn(f, m, who.id)) this.d.save(f);
      await reply({ ...syncMsg(f), t: 'synced' });
    } else if (m.t === 'open') {
      const r = this.d.open(who);                   // the name the person here sees is the one saved here
      await reply(r ? { t: 'room', room: r.room, secret: r.secret } : { t: 'busy' });
    } else if (m.t === 'remove') {                  // a computer leaves (unlink): the one that signed, never another
      await reply({ t: 'removed' });
      this.d.log?.(`${who.name} left your computers`);
      setTimeout(() => void this.remove(who.id), 1500);   // the answer leaves first
    } else if (m.t === 'rekey' && Number.isInteger(m.epoch)) {
      const out = Array.isArray(m.revoked) ? m.revoked : [];
      if (out.includes(who.id) || out.includes(f.me.id)) return;   // a removal names neither its sender nor this computer
      const g = await openSealed(f, m.key, m.epoch), was = f.epoch ?? 0;
      // a newer secret (several newer, for a computer that was off); at the same number (two removals at once) the
      // smaller one, so all end on the same
      if (!g) return;
      const take = m.epoch > was || (m.epoch === was && g < f.g);
      if (take) {
        const old = f.g;
        f.g = g;
        f.epoch = m.epoch;
        f.pending ??= {};
        for (const id of Array.isArray(m.pending) ? m.pending : []) if (f.list.some(c => c.id === id)) f.pending[id] ??= old;
        this.d.log?.(`a new family secret from ${who.name}`);
      }
      // its removals count even when its secret is not the one kept (two removals at once: both computers go)
      if (learn(f, m, who.id, true) || take) {
        this.d.save(f);
        this.d.changed?.();                         // a session from a removed computer stops now
      }
      await reply({ t: 'rekeyed' });
      if (take) setTimeout(() => void this.restart(), 1500);   // the answer leaves first
    }
  }

  /** Removes one of your computers: a new family secret, this door moves to it, and the others are given it. */
  async remove(id: string): Promise<void> {
    const f = this.d.family();
    if (!f) return;
    removeComputer(f, id);
    this.d.save(f);
    this.d.changed?.();
    await this.restart();
  }

  /** The new family secret to each computer that doesn't have it yet, at the door it has now. */
  async deliver(): Promise<void> {
    const f = this.d.family();
    if (this.over || !f?.pending) return;
    await Promise.all(Object.entries(f.pending).map(async ([id, g]) => {
      const c = f.list.find(x => x.id === id);
      const msg = c && { t: 'rekey', epoch: f.epoch ?? 0, key: await sealFor(c, f.g, f.epoch ?? 0), revoked: f.revoked ?? [], pending: Object.keys(f.pending!), me: meOf(f) };
      // at the door it had; else it may have it from another computer already, and be at the new one
      const at = (key: string) => knockOn(f, c!, msg!, { g: key, open: this.d.open_, timeoutMs: 6000 }).then(r => r?.t === 'rekeyed');
      const ok = !!c && ((await at(g)) || (await at(f.g)));
      if (!c || ok) {
        const now = this.d.family();
        if (now?.pending?.[id] === g) { delete now.pending[id]; this.d.save(now); }
      }
    }));
    if (this.back && !Object.keys(this.d.family()?.pending ?? {}).length) this.closeBack();
  }

  private closeBack(): void { clearTimeout(this.backTimer); this.back?.unpair(); this.back = null; }

  /** The door at the family secret there is now; the old one stays as the back door until all is handed out. */
  private async restart(): Promise<void> {
    this.closeBack();
    this.back = this.p;
    this.p = null;
    this.backTimer = setTimeout(() => this.closeBack(), BACK_MS);
    this.backTimer.unref?.();
    await this.start();
  }

  /** The door's room is gone (this computer was off for a month): a new door, and the others are told of it. */
  private async lost(why: string): Promise<void> {
    if (this.over) return;
    this.d.log?.(`door lost (${why}): opening a new one`);
    const f = this.d.family();
    if (!f) return;
    f.me.door = (f.me.door ?? 0) + 1;
    f.me.pc = randomB64url(16);
    this.d.save(f);
    this.p = null;
    await this.start();
    await syncAll(f, this.d.save, { open: this.d.open_ });
  }

  stop(): void { this.over = true; clearInterval(this.timer); clearTimeout(this.backTimer); this.p?.close(); this.back?.close(); this.p = this.back = null; }
  /** This computer leaves your computers (unlink, uninstall): its doors are ended at the relay. */
  end(): void { this.over = true; clearInterval(this.timer); clearTimeout(this.backTimer); this.p?.unpair(); this.back?.unpair(); this.p = this.back = null; }
}

// ── linking a computer ──────────────────────────────────────────────────────

/**
 * On the computer that joins: a code to show, until one of your other computers types it in (`done` gives the
 * family it joined) or 5 minutes pass, or `cancel` (`done` gives null). This computer keeps its name, id and keys; a
 * family it was in before is left for this one.
 */
export async function showCode(site: string, me: Family['me'], save: (f: Family) => void, o: { open?: Open; ms?: number; rounds?: number } = {}):
  Promise<{ code: string; done: Promise<Family | null>; cancel(): void }> {
  const code = newCode(), at = await codeRoom(code, o.rounds);
  const p = new Pairing({ site, room: at.room, secret: at.secret, pc: randomB64url(16) }, { open: o.open });
  let finish: (f: Family | null) => void = () => {};
  const done = new Promise<Family | null>(res => { finish = res; });
  const timer = setTimeout(() => { p.unpair(); finish(null); }, o.ms ?? CODE_MS);
  let f: Family | null = null;
  p.on('unpaired', () => { clearTimeout(timer); finish(null); });
  p.on('message', (m: any) => void (async () => {
    if (m.t === 'join' && !f && /^[\w-]{43}$/.test(m.g) && Array.isArray(m.list)) {
      const joined: Family = { site, g: m.g, epoch: Number.isInteger(m.epoch) ? m.epoch : 0, me: { ...me, door: 0, intro: undefined }, list: [] };
      for (const id of Array.isArray(m.revoked) ? m.revoked : []) revoke(joined, id);
      merge(joined, m.list);
      if (!joined.list.length) return;
      f = joined;
      save(f);
      p.post({ t: 'joined', me: meOf(f) });
    } else if (m.t === 'intro' && f) {
      // the computer that typed the code vouches for this one, so the others know it even if they are off now
      if ((await introduced(f, m.intro))?.id !== f.me.id) return;
      f.me.intro = m.intro;
      save(f);
      p.post({ t: 'welcome' });
      clearTimeout(timer);
      setTimeout(() => p.unpair(), 1500);           // the answer leaves first; then the room is ended
      finish(f);
    }
  })());
  await p.connect();
  return { code, done, cancel: () => { clearTimeout(timer); p.unpair(); finish(null); } };
}

/** On one of your computers: the code another one shows. That computer, now one of yours; null when the code didn't work. */
export async function enterCode(f: Family, code: string, save: (f: Family) => void, o: { open?: Open; timeoutMs?: number; rounds?: number } = {}): Promise<Computer | null> {
  const at = await codeRoom(code, o.rounds);
  let them: Computer | null = null;
  const join = { t: 'join', g: f.g, epoch: f.epoch ?? 0, revoked: f.revoked ?? [], list: [meOf(f), ...f.list] };
  const r = await knock(f.site, at.room, at.secret, randomB64url(16), join, {
    timeoutMs: o.timeoutMs ?? 15_000, open: o.open,
    then: async m => {
      if (m?.t !== 'joined' || !isComputer(m.me) || m.me.id === f.me.id || f.revoked?.includes(m.me.id)) return null;
      them = m.me;
      return { t: 'intro', intro: await introduce(f, m.me) };
    },
  });
  if (!them || r?.t !== 'welcome') return null;
  merge(f, [them], (them as Computer).id);
  save(f);
  return f.list.find(c => c.id === them!.id) ?? null;
}
