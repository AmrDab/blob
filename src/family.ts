// Your computers: every Blob linked with a code shares one family secret, kept only on those computers. From it each
// computer's door is derived (door.ts): a room on the relay that only your computers can find, and whose keys only
// they have. Linking is once per computer: Blob shows a code, you type it into Blob on one of your other computers.
// Each computer also has keys of its own. Everything it says through a door is signed, so a computer is who its key
// says. A removed one (lost, stolen, unlinked) is locked out: the others refuse its key and take a new family secret,
// sealed to each of them alone, which it never sees.
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { b64url, randomB64url, unb64url } from './pair-crypto.ts';
import { blobHome } from './settings.ts';

/** door: which of its doors is open (a lost one is replaced). pub: its signing key, box: its key to seal to (P-256, raw). */
export interface Computer { id: string; name: string; door?: number; pub?: string; box?: string }
/** One of your computers saying "this computer is one of us", signed: how the others, not there at the link, know it. */
export interface Intro { c: Computer; by: string; sig: string }
export interface Family {
  site: string;                       // the relay
  g: string;                          // the family secret (32 bytes, base64url)
  epoch?: number;                     // which family secret: one more each time a computer is removed
  me: Computer & { pc: string; pub: string; box: string; priv: JsonWebKey; boxPriv: JsonWebKey; intro?: Intro };
  list: Computer[];                   // the other computers
  revoked?: string[];                 // removed computers: never taken back
  pending?: Record<string, string>;   // computers that don't have the new secret yet, and the secret they have
}

export const familyFile = (home: string = blobHome()) => join(home, 'family.json');
const ID = /^[\w-]{22}$/;
const KEY = /^[\w-]{87}$/;                      // a raw P-256 public key: 65 bytes
const enc = new TextEncoder(), dec = new TextDecoder();
const P256 = { namedCurve: 'P-256' } as const;
const ECDSA = { name: 'ECDSA', hash: 'SHA-256' } as const;
export const isComputer = (c: any): c is Computer => !!c && ID.test(c.id) && typeof c.name === 'string' && KEY.test(c.pub ?? '') && KEY.test(c.box ?? '');

/** This computer's name, as people know it: "Amrs-MacBook-Pro.local" is "Amrs-MacBook-Pro". */
export const computerName = (h: string = hostname()) => h.replace(/\.(local|lan|home)$/i, '') || 'Computer';

export function loadFamily(file: string = familyFile()): Family | null {
  try {
    const f = JSON.parse(readFileSync(file, 'utf8')) as Family;
    if (typeof f.site !== 'string' || !/^[\w-]{43}$/.test(f.g) || !ID.test(f.me?.pc) || !isComputer(f.me) || !f.me.priv || !f.me.boxPriv || !Array.isArray(f.list)) return null;
    f.list = f.list.filter(c => isComputer(c) && c.id !== f.me.id);
    return f;
  } catch { return null; }
}

/** Saved for this user only (it is the key to all their computers), whole or not at all. */
export function saveFamily(f: Family, file: string = familyFile()): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(f, null, 2) + '\n', { mode: 0o600 });
  try { chmodSync(tmp, 0o600); } catch { /* Windows: the user's own folder */ }
  renameSync(tmp, file);
}

export const forgetFamily = (file: string = familyFile()) => rmSync(file, { force: true });

/** This computer as the others know it. */
export const meOf = (f: Family): Computer => ({ id: f.me.id, name: f.me.name, door: f.me.door ?? 0, pub: f.me.pub, box: f.me.box });

const rawPub = async (k: CryptoKey) => b64url(new Uint8Array(await crypto.subtle.exportKey('raw', k)));

/** A family of one: this computer, with keys of its own, before it is linked to any other. */
export async function newFamily(site: string, name: string = computerName()): Promise<Family> {
  const s = await crypto.subtle.generateKey({ name: 'ECDSA', ...P256 }, true, ['sign', 'verify']);
  const b = await crypto.subtle.generateKey({ name: 'ECDH', ...P256 }, true, ['deriveBits']);
  return {
    site, g: randomB64url(32), epoch: 0, list: [],
    me: {
      id: randomB64url(16), name, pc: randomB64url(16),
      pub: await rawPub(s.publicKey), priv: await crypto.subtle.exportKey('jwk', s.privateKey),
      box: await rawPub(b.publicKey), boxPriv: await crypto.subtle.exportKey('jwk', b.privateKey),
    },
  };
}

/**
 * The list with `more` added; this computer is never in its own list, and a removed one never comes back. A computer's
 * name and door number change only when it says so itself (`from` is its id): another computer's list can add a
 * computer, never rename one. A computer's keys never change.
 */
export function merge(f: Family, more: Computer[], from?: string): boolean {
  let changed = false;
  for (const c of more) {
    if (!isComputer(c) || c.id === f.me.id || f.revoked?.includes(c.id)) continue;
    const name = c.name.slice(0, 64), had = f.list.find(x => x.id === c.id);
    const door = Number.isInteger(c.door) && c.door! >= 0 ? c.door! : 0;
    if (!had) { f.list.push({ id: c.id, name, door, pub: c.pub, box: c.box }); changed = true; continue; }
    if (c.id !== from) continue;
    if (had.name !== name) { had.name = name; changed = true; }
    if (door > (had.door ?? 0)) { had.door = door; changed = true; }
  }
  return changed;
}

/** A computer is removed: out of the list for good. Never this one (it leaves by forgetting the family). */
export function revoke(f: Family, id: unknown): boolean {
  if (typeof id !== 'string' || !ID.test(id) || id === f.me.id || f.revoked?.includes(id)) return false;
  f.revoked = [...(f.revoked ?? []), id];
  f.list = f.list.filter(c => c.id !== id);
  if (f.pending) delete f.pending[id];
  return true;
}

/** Removes a computer here: a new family secret, which the others still have to be given (`pending`, door.ts). */
export function removeComputer(f: Family, id: string): void {
  const old = f.g;
  revoke(f, id);
  f.g = randomB64url(32);
  f.epoch = (f.epoch ?? 0) + 1;
  f.pending ??= {};
  for (const c of f.list) f.pending[c.id] ??= old;
}

/** A computer by what the user or the AI called it: its exact name first, else the one name that starts with it. */
export function find(f: Family, name: string): Computer | undefined {
  const n = name.trim().toLowerCase();
  if (!n) return undefined;
  const exact = f.list.find(c => c.name.toLowerCase() === n);
  if (exact) return exact;
  const some = f.list.filter(c => c.name.toLowerCase().startsWith(n) || c.name.toLowerCase().includes(n));
  return some.length === 1 ? some[0] : undefined;
}

// ── signatures ──────────────────────────────────────────────────────────────
// What a computer says through a door carries who says it (by), to whom (to), when (ts) and its signature. Only a
// message from one of your computers (or this one), to this one, from the last five minutes, counts.
export const SIGNED_MS = 5 * 60_000;

/** The same text for the same message, whatever order its keys are in. */
export function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().filter(k => o[k] !== undefined).map(k => `${JSON.stringify(k)}:${canon(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

async function sigOf(f: Family, body: object): Promise<string> {
  const key = await crypto.subtle.importKey('jwk', f.me.priv, { name: 'ECDSA', ...P256 }, false, ['sign']);
  return b64url(new Uint8Array(await crypto.subtle.sign(ECDSA, key, enc.encode(canon(body)))));
}

async function verified(pub: string, body: object, sig: unknown): Promise<boolean> {
  if (typeof sig !== 'string') return false;
  try {
    const key = await crypto.subtle.importKey('raw', unb64url(pub), { name: 'ECDSA', ...P256 }, false, ['verify']);
    return await crypto.subtle.verify(ECDSA, key, unb64url(sig), enc.encode(canon(body)));
  } catch { return false; }
}

/** One of your computers that is not removed, or this one. */
const member = (f: Family, id: unknown): Computer | undefined =>
  id === f.me.id ? meOf(f) : f.revoked?.includes(id as string) ? undefined : f.list.find(c => c.id === id);

export async function sign(f: Family, msg: object, to: string, now: number = Date.now()): Promise<object> {
  const body = { ...msg, by: f.me.id, to, ts: now };
  return { ...body, sig: await sigOf(f, body) };
}

/** Who signed the message: one of your computers (or this one), when it is to this computer and fresh. */
export async function signer(f: Family, m: any, now: number = Date.now()): Promise<Computer | null> {
  if (!m || typeof m !== 'object' || m.to !== f.me.id || typeof m.ts !== 'number' || Math.abs(now - m.ts) > SIGNED_MS) return null;
  const who = member(f, m.by);
  if (!who?.pub) return null;
  const { sig, ...body } = m;
  return (await verified(who.pub, body, sig)) ? who : null;
}

export async function introduce(f: Family, c: Computer): Promise<Intro> {
  const card: Computer = { id: c.id, name: c.name, pub: c.pub, box: c.box };
  return { c: card, by: f.me.id, sig: await sigOf(f, { t: 'intro', c: card, by: f.me.id }) };
}

/** The computer an introduction is about, when one of your computers signed it and it is not removed. */
export async function introduced(f: Family, i: any): Promise<Computer | null> {
  if (!i || !isComputer(i.c) || f.revoked?.includes(i.c.id)) return null;
  const by = member(f, i.by);
  const card: Computer = { id: i.c.id, name: i.c.name, pub: i.c.pub, box: i.c.box };
  return by?.pub && (await verified(by.pub, { t: 'intro', c: card, by: i.by }, i.sig)) ? card : null;
}

// ── a new family secret, sealed to one computer ─────────────────────────────
// ECDH with a key made for this one message, so only that computer's own key opens it: not the relay, and not a
// removed computer that still has the old family secret.
async function boxKey(bits: ArrayBuffer, to: string, epoch: number): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: enc.encode('blob-rekey'), info: enc.encode(`${to} ${epoch}`) }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

export async function sealFor(c: Computer, g: string, epoch: number): Promise<string> {
  const e = await crypto.subtle.generateKey({ name: 'ECDH', ...P256 }, true, ['deriveBits']);
  const theirs = await crypto.subtle.importKey('raw', unb64url(c.box!), { name: 'ECDH', ...P256 }, false, []);
  const key = await boxKey(await crypto.subtle.deriveBits({ name: 'ECDH', public: theirs }, e.privateKey, 256), c.id, epoch);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(g)));
  return `${await rawPub(e.publicKey)}.${b64url(iv)}.${b64url(ct)}`;
}

/** The family secret sealed to this computer; null when it isn't one. */
export async function openSealed(f: Family, sealed: unknown, epoch: number): Promise<string | null> {
  try {
    const [e, iv, ct] = String(sealed).split('.');
    const mine = await crypto.subtle.importKey('jwk', f.me.boxPriv, { name: 'ECDH', ...P256 }, false, ['deriveBits']);
    const theirs = await crypto.subtle.importKey('raw', unb64url(e), { name: 'ECDH', ...P256 }, false, []);
    const key = await boxKey(await crypto.subtle.deriveBits({ name: 'ECDH', public: theirs }, mine, 256), f.me.id, epoch);
    const g = dec.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64url(iv) }, key, unb64url(ct)));
    return /^[\w-]{43}$/.test(g) ? g : null;
  } catch { return null; }
}

async function hkdf(g: string, info: string, bytes: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', enc.encode(g), 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: enc.encode('blob-family'), info: enc.encode(info) }, key, bytes * 8));
}

/** A computer's door: its room, the room's secret, and the id every one of your computers knocks with. */
export async function doorOf(g: string, id: string, door = 0): Promise<{ room: string; secret: string; dev: string }> {
  const n = door ? ` ${door}` : '';
  return {
    room: b64url(await hkdf(g, `door-room ${id}${n}`, 16)),
    secret: b64url(await hkdf(g, `door-secret ${id}${n}`, 32)),
    dev: b64url(await hkdf(g, `door-dev ${id}${n}`, 16)),
  };
}

// ── the link code ───────────────────────────────────────────────────────────
// 10 characters from 30 that can't be mistaken for each other (no 0/O, 1/I/L, U): about 49 bits. The room and its
// secret come from it through 600 000 rounds of PBKDF2, so the relay (which sees the room) can't try codes offline.
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ';
export const CODE_MS = 5 * 60_000;

export function newCode(): string {
  const out: string[] = [];
  while (out.length < 10) {
    for (const b of crypto.getRandomValues(new Uint8Array(16))) if (b < 240 && out.length < 10) out.push(ALPHABET[b % 30]);
  }
  return `${out.slice(0, 5).join('')}-${out.slice(5).join('')}`;
}

/** The code as typed: case, spaces and dashes don't matter. Null when it can't be one. */
export function readCode(typed: string): string | null {
  const c = typed.toUpperCase().replace(/[\s-]/g, '');
  return c.length === 10 && [...c].every(x => ALPHABET.includes(x)) ? c : null;
}

export async function codeRoom(code: string, rounds = 600_000): Promise<{ room: string; secret: string }> {
  const c = readCode(code);
  if (!c) throw new Error('not a code');
  const key = await crypto.subtle.importKey('raw', enc.encode(c), 'PBKDF2', false, ['deriveBits']);
  const k = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode('blob-link'), iterations: rounds }, key, 48 * 8));
  return { room: b64url(k.slice(0, 16)), secret: b64url(k.slice(16)) };
}
