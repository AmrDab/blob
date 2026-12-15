// Your computers: every Blob linked with a code shares one family secret, kept only on those computers. From it each
// computer's door is derived (door.ts): a room on the relay that only your computers can find, and whose keys only
// they have. Linking is once per computer: Blob shows a code, you type it into Blob on one of your other computers.
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { b64url, randomB64url } from './pair-crypto.ts';
import { blobHome } from './settings.ts';

export interface Computer { id: string; name: string; door?: number }   // door: which of its doors is open (a lost one is replaced)
export interface Family {
  site: string;                       // the relay
  g: string;                          // the family secret (32 bytes, base64url)
  me: Computer & { pc: string };      // this computer, and its token as its own door's PC (only it has it)
  list: Computer[];                   // the other computers
}

export const familyFile = (home: string = blobHome()) => join(home, 'family.json');
const ID = /^[\w-]{22}$/;
const enc = new TextEncoder();

/** This computer's name, as people know it: "Amrs-MacBook-Pro.local" is "Amrs-MacBook-Pro". */
export const computerName = (h: string = hostname()) => h.replace(/\.(local|lan|home)$/i, '') || 'Computer';

export function loadFamily(file: string = familyFile()): Family | null {
  try {
    const f = JSON.parse(readFileSync(file, 'utf8')) as Family;
    if (typeof f.site !== 'string' || !/^[\w-]{43}$/.test(f.g) || !ID.test(f.me?.id) || !ID.test(f.me?.pc) || !Array.isArray(f.list)) return null;
    f.list = f.list.filter(c => ID.test(c?.id) && typeof c.name === 'string' && c.id !== f.me.id);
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
export const meOf = (f: Family): Computer => ({ id: f.me.id, name: f.me.name, door: f.me.door ?? 0 });

/** A family of one: this computer, before it is linked to any other. */
export const newFamily = (site: string, name: string = computerName()): Family =>
  ({ site, g: randomB64url(32), me: { id: randomB64url(16), name, pc: randomB64url(16) }, list: [] });

/**
 * The list with `more` added; this computer is never in its own list. A computer's name and door number change only
 * when it says so itself (`from` is its id): another computer's list can add a computer, never rename one.
 */
export function merge(f: Family, more: Computer[], from?: string): boolean {
  let changed = false;
  for (const c of more) {
    if (!c || !ID.test(c.id) || typeof c.name !== 'string' || c.id === f.me.id) continue;
    const name = c.name.slice(0, 64), had = f.list.find(x => x.id === c.id);
    const door = Number.isInteger(c.door) && c.door! >= 0 ? c.door! : 0;
    if (!had) { f.list.push({ id: c.id, name, door }); changed = true; continue; }
    if (c.id !== from) continue;
    if (had.name !== name) { had.name = name; changed = true; }
    if (door > (had.door ?? 0)) { had.door = door; changed = true; }
  }
  return changed;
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
