// The entry the user opens Blob from (launcher.ts): Blob.app on macOS, the Start menu on Windows, the app menu on Linux.
// Everything that touches the system is a fake here.
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  APP_ID, MIC_REASON, handedOn, linuxDesktopEntry, linuxInstall, linuxLauncherScript, macAppNode, macInfoPlist, macInstall, macLauncher, macOpenArgs, macStart,
  winInstall, winShortcut, winShortcutPath, type LauncherDeps,
  UNINSTALL_KEY, linuxFootprint, macAppRemoved, macFootprint, macForget, posixUninstallScript, winFootprint, winUninstallArgv, winUninstallCommand, winUninstallScript,
} from '../src/launcher.ts';

describe('uninstall: everything of Blob\'s goes, so a new install starts at the first run again', () => {
  const appData = join('H', 'AppData', 'Roaming'), blob = join('H', '.blob');

  it("removes Blob's state and the system's entries; the user's AI and clawdcursor are not touched", () => {
    expect(winFootprint(blob, appData)).toEqual({ files: [blob, winShortcutPath(appData)], tcc: false, registry: true });
    expect(macFootprint('H', blob)).toEqual({
      files: [blob, join('H', 'Applications', 'Blob.app'), join('H', 'Library', 'LaunchAgents', 'com.blob.start.plist')], tcc: true, registry: false,
    });
    expect(linuxFootprint('H', blob).files).toEqual([blob, join('H', '.local', 'share', 'applications', 'blob.desktop')]);
    // a Blob with BLOB_HOME has no entries of its own: only its folder goes
    expect(macFootprint('H', '/tmp/b', false)).toEqual({ files: ['/tmp/b'], tcc: false, registry: false });
    for (const text of [winUninstallScript(winFootprint(blob, appData), blob), posixUninstallScript(macFootprint('H', blob), blob), posixUninstallScript(linuxFootprint('H', blob), blob)])
      expect(text).not.toMatch(/\.claude|\.codex|\.clawdcursor|npm (un|rm)/);
    expect(winUninstallArgv('C:/a b/u.ps1').at(-1)).toBe('C:/a b/u.ps1');   // a path with a space stays one argument
    expect(winUninstallCommand('C:/a b/u.ps1')).toBe('powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "C:/a b/u.ps1"');
  });

  it('Windows: asks Blob to close, waits for it, then removes the sign-in value, the Apps entry and every file', () => {
    const s = winUninstallScript(winFootprint("H\\it's", appData), "H\\it's", 47615);
    expect(s).toContain("$body = @{ home = 'H\\it''s' } | ConvertTo-Json");
    expect(s).toMatch(/Invoke-RestMethod -Method Post -Uri 'http:\/\/127\.0\.0\.1:47615\/quit' -Headers @\{ 'x-blob-show' = '1' \}/);
    expect(s.indexOf('/quit')).toBeLessThan(s.indexOf('reg delete'));
    expect(s).toContain('reg delete "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run" /v Blob /f');
    expect(s).toContain(`reg delete "${UNINSTALL_KEY}" /f`);
    expect(s).toContain(`foreach ($p in @('H\\it''s', '${winShortcutPath(appData).replace(/'/g, "''")}'))`);
  });

  it('macOS: forgets the permissions while Blob.app is still there, then removes it', () => {
    const f = macFootprint('/Users/a', '/Users/a/.blob'), s = posixUninstallScript(f, '/Users/a/.blob', 47615);
    expect(s).toContain(`curl -s -m 3 -o /dev/null -X POST -H 'x-blob-show: 1' --data-binary '{"home":"/Users/a/.blob"}' http://127.0.0.1:47615/quit`);
    expect(s.indexOf('tccutil reset All com.blob.app')).toBeGreaterThan(s.indexOf('/quit'));
    expect(s.indexOf('tccutil')).toBeLessThan(s.indexOf('rm -rf'));
    expect(s).toContain(`rm -rf ${f.files.map(x => `'${x}'`).join(' ')}\n`);
    expect(posixUninstallScript(linuxFootprint('/home/a', '/home/a/.blob'), '/home/a/.blob')).not.toContain('tccutil');
  });

  it('macOS: Blob.app dragged to the Trash makes the next start a new install', async () => {
    const has = (...f: string[]) => (p: string) => f.includes(p);
    const app = join('H', 'Applications', 'Blob.app'), put = join(blob, 'blob-launch.installed');
    expect(macAppRemoved('H', blob, has(put))).toBe(true);
    expect(macAppRemoved('H', blob, has(put, app))).toBe(false);    // still there
    expect(macAppRemoved('H', blob, has())).toBe(false);            // never put in: a first start
    const ran: string[] = [];
    await macForget({ home: 'H', run: async (c, a) => { ran.push([c, ...a].join(' ')); return true; } });
    expect(ran.at(-1)).toBe('tccutil reset All com.blob.app');
    expect(ran[0]).toMatch(/lsregister -f /);
  });
});

const COMMAND = { exe: '/opt/homebrew/bin/node', args: ['--import', 'file:///Users/a/blob/node_modules/tsx/loader.mjs', "/Users/a/it's/src/main.ts"], cwd: "/Users/a/it's" };

// Homebrew's Node: the link on PATH leads to the Cellar, with libnode in the Cellar's lib folder
const CELLAR = join('/opt/homebrew/Cellar/node/25.0.0', 'bin', 'node'), CELLAR_LIB = join('/opt/homebrew/Cellar/node/25.0.0', 'lib');

function fake(): LauncherDeps & { files: Map<string, string>; modes: Map<string, number>; ran: { cmd: string; args: string[]; env?: Record<string, string> }[]; broken: Set<string> } {
  const files = new Map<string, string>(), modes = new Map<string, number>(), broken = new Set<string>();
  const ran: { cmd: string; args: string[]; env?: Record<string, string> }[] = [];
  return {
    files, modes, ran, broken,
    home: 'H', blobHome: join('H', '.blob'), command: COMMAND, path: '/opt/homebrew/bin:/usr/bin', assets: 'A',
    read: f => files.get(f),
    write: (f, t, mode) => { files.set(f, t); if (mode) modes.set(f, mode); },
    copy: (from, to) => files.set(to, `copy of ${from}`),
    same: (a, b) => files.get(b) === `copy of ${a}`,
    remove: f => files.delete(f),
    exists: f => files.has(f),
    real: f => (f === COMMAND.exe ? CELLAR : f),
    list: dir => (dir === join(CELLAR, '..', '..', 'lib') ? ['libnode.141.dylib', 'node_modules'] : [...files.keys()].filter(f => join(f, '..') === dir).map(f => f.slice(dir.length + 1))),
    runs: f => files.has(f) && !broken.has(f),
    run: async (cmd, args, env) => { ran.push({ cmd, args, env }); return true; },
  };
}

describe('Blob.app (macOS)', () => {
  const app = join('H', 'Applications', 'Blob.app');

  it('names Blob, has no Dock icon, says why it asks for the microphone, and carries no version (an update leaves it alone)', () => {
    const p = macInfoPlist();
    expect(p).toContain('<key>CFBundleName</key><string>Blob</string>');
    expect(p).toContain('<key>CFBundleExecutable</key><string>blob-launch</string>');
    expect(p).toContain('<key>LSUIElement</key><true/>');
    expect(p).toContain(`<key>NSMicrophoneUsageDescription</key><string>${MIC_REASON}</string>`);
    expect(p).not.toMatch(/Version/);
    expect(MIC_REASON).not.toMatch(/clawdcursor|node|terminal/i);
  });

  it('its program is the one built once and shipped in assets/, the same for every user and version', () => {
    expect(macLauncher('A')).toBe(join('A', 'mac', 'blob-launch'));
  });

  it("the start command runs the app's copy of Node with this same start, quoted for sh, and Node itself when the copy can't run", () => {
    const s = macStart(COMMAND, '/opt/homebrew/bin:/usr/bin', '/H/.blob/logs/blob-app.log', '/H/Applications/Blob.app/Contents/MacOS/Blob');
    expect(s).toContain("cd '/Users/a/it'\\''s' || exit 1");
    expect(s).toContain("export PATH='/opt/homebrew/bin:/usr/bin'");
    expect(s).toContain("export BLOB_APP=1 BLOB_NODE='/opt/homebrew/bin/node'\n");
    expect(s).toContain("node='/H/Applications/Blob.app/Contents/MacOS/Blob'\n\"$node\" -e 0 2>/dev/null || node=\"$BLOB_NODE\"\n");
    // a first start has no logs folder yet: without it the redirect fails and the app ends with nothing said
    expect(s).toContain("mkdir -p '/H/.blob/logs'\nexec ");
    expect(s).toContain("exec \"$node\" '--import' 'file:///Users/a/blob/node_modules/tsx/loader.mjs' '/Users/a/it'\\''s/src/main.ts' >> '/H/.blob/logs/blob-app.log' 2>&1");
  });

  it('is written once with its own Node (and libnode), signed ad hoc, and left alone while nothing changed (a new signature would ask for the microphone again)', async () => {
    const f = fake(), node = macAppNode('H'), lib = join(app, 'Contents', 'lib', 'libnode.141.dylib');
    expect(node).toBe(join(app, 'Contents', 'MacOS', 'Blob'));
    await macInstall(f);
    expect(f.files.get(join(app, 'Contents', 'Info.plist'))).toBe(macInfoPlist());
    expect(f.files.get(join(app, 'Contents', 'MacOS', 'blob-launch'))).toBe(`copy of ${join('A', 'mac', 'blob-launch')}`);
    expect(f.files.get(join('H', '.blob', 'launch.sh'))).toContain('export BLOB_APP=1');
    expect(f.files.get(join(app, 'Contents', 'Resources', 'blob.icns'))).toBe(`copy of ${join('A', 'blob.icns')}`);
    expect(f.files.get(node)).toBe(`copy of ${CELLAR}`);                     // the real file, not the link
    expect(f.files.get(lib)).toBe(`copy of ${join(CELLAR_LIB, 'libnode.141.dylib')}`);
    expect(f.ran.map(r => r.args)).toEqual([                                 // the parts first, then the app
      ['--force', '--sign', '-', lib],
      ['--force', '--sign', '-', '--identifier', 'com.blob.app', node],
      ['--force', '--sign', '-', app],
    ]);
    await macInstall(f);
    expect(f.ran).toHaveLength(3);
  });

  it("is not put in again when signing changed the app's copy of its program (the signature is written into it)", async () => {
    const f = fake(), launch = join(app, 'Contents', 'MacOS', 'blob-launch');
    await macInstall(f);
    f.files.set(launch, 'the program, with the app signature in it');
    await macInstall(f);
    expect(f.ran).toHaveLength(3);
    expect(f.files.get(launch)).toBe('the program, with the app signature in it');
  });

  it('an update changes only ~/.blob/launch.sh: the app is not written or signed again, so macOS keeps its permissions', async () => {
    const f = fake(), inApp = () => [...f.files].filter(([k]) => k.startsWith(app)).sort().join();
    await macInstall(f);
    const before = inApp();
    f.command = { ...COMMAND, args: ['/Users/a/.blob/app/0.2.0/node_modules/theblob/cli.js'] };
    await macInstall(f);
    expect(f.files.get(join('H', '.blob', 'launch.sh'))).toContain("'/Users/a/.blob/app/0.2.0/node_modules/theblob/cli.js'");
    expect(inApp()).toBe(before);
    expect(f.ran).toHaveLength(3);
  });

  it('keeps its copy of Node through upgrades (a new copy would lose the permissions), and copies it again only when it no longer runs', async () => {
    const f = fake();
    await macInstall(f);
    f.files.set(join(app, 'Contents', 'lib', 'libnode.140.dylib'), 'old');
    await macInstall(f);
    expect(f.ran).toHaveLength(3);
    f.broken.add(macAppNode('H'));                // an upgrade removed a library the copy needs
    await macInstall(f);
    expect(f.ran).toHaveLength(6);
    expect(f.files.has(join(app, 'Contents', 'lib', 'libnode.140.dylib'))).toBe(false);
  });

  it("never copies the app's own Node onto itself", async () => {
    const f = fake();
    f.command = { ...COMMAND, exe: macAppNode('H') };
    await macInstall(f);
    expect(f.files.has(macAppNode('H'))).toBe(false);
    expect(f.ran.map(r => r.args)).toEqual([['--force', '--sign', '-', app]]);
  });

  it('opens with Blob\'s and clawdcursor\'s variables handed on, and nothing else', () => {
    const env = { BLOB_CLAWDCURSOR: 'node /x/cli.js mcp', CLAWD_X: '1', BLOB_APP: '1', HOME: '/H', PATH: '/bin' };
    expect(handedOn(env)).toEqual(['BLOB_CLAWDCURSOR=node /x/cli.js mcp', 'CLAWD_X=1']);
    expect(macOpenArgs('H', env)).toEqual(['-a', app, '--env', 'BLOB_CLAWDCURSOR=node /x/cli.js mcp', '--env', 'CLAWD_X=1']);
  });
});

describe('the Start menu (Windows)', () => {
  const appData = join('H', 'AppData', 'Roaming');
  const lnk = join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Blob.lnk');

  it('a "Blob" shortcut that starts ~/.blob/launch.cmd hidden, with Blob\'s icon', () => {
    expect(winShortcutPath(appData)).toBe(lnk);
    const s = winShortcut('C:\\Users\\a\\.blob\\launch.cmd', 'C:\\blob\\assets');
    expect(s.target).toBe('powershell.exe');
    expect(s.args).toBe(`-NoProfile -WindowStyle Hidden -Command "Start-Process -WindowStyle Hidden -FilePath 'C:\\Users\\a\\.blob\\launch.cmd'"`);
    expect(s.icon).toBe(join('C:\\blob\\assets', 'blob.ico'));
    expect(s.id).toBe(APP_ID);                                     // the taskbar ties Blob's window to the shortcut by this
  });

  it('is made once, its fields passed in the environment, and made again only when they change', async () => {
    const f = fake();
    await winInstall(f, appData);
    expect(f.files.get(join('H', '.blob', 'launch.cmd'))).toContain('cd /d');
    expect(f.ran).toHaveLength(1);
    expect(f.ran[0].cmd).toBe('powershell.exe');
    expect(f.ran[0].args.join(' ')).not.toContain('H');           // no path in the command line itself
    expect(f.ran[0].env).toMatchObject({ BLOB_LNK: lnk, BLOB_LNK_TARGET: 'powershell.exe', BLOB_LNK_ICON: join('A', 'blob.ico'), BLOB_LNK_ID: APP_ID });
    f.files.set(lnk, 'made');                                      // the shortcut now exists
    await winInstall(f, appData);
    expect(f.ran).toHaveLength(1);
    f.command = { ...COMMAND, cwd: '/elsewhere' };                 // Blob moved: the shortcut follows
    await winInstall(f, appData);
    expect(f.ran).toHaveLength(2);
  });

  it('puts Blob in Settings > Apps, whose Uninstall runs ~/.blob/uninstall.ps1', async () => {
    const f = fake();
    await winInstall(f, appData, 47615);
    const script = join('H', '.blob', 'uninstall.ps1');
    expect(f.ran[0].env).toMatchObject({ BLOB_UNINSTALL_KEY: `HKCU:\\${UNINSTALL_KEY.slice(5)}`, BLOB_UNINSTALL: winUninstallCommand(script) });
    expect(f.ran[0].args.at(-1)).toMatch(/DisplayName Blob.*UninstallString \$env:BLOB_UNINSTALL/);
    expect(f.files.get(script)).toBe(winUninstallScript(winFootprint(join('H', '.blob'), appData), join('H', '.blob'), 47615));
  });

  it('a failed shortcut is tried again at the next start', async () => {
    const f = fake();
    f.run = async () => false;
    await winInstall(f, appData);
    expect(f.files.has(join('H', '.blob', 'launcher.json'))).toBe(false);
  });
});

describe('the app menu (Linux)', () => {
  it('a desktop entry that runs ~/.blob/launch.sh, quoted as the spec asks', () => {
    expect(linuxDesktopEntry('/home/a b/.blob/launch.sh', '/x/blob.png')).toContain('Exec="/home/a b/.blob/launch.sh"\n');
    expect(linuxDesktopEntry('/h/$x`y"z\\.sh', '/i.png')).toContain('Exec="/h/\\$x\\`y\\"z\\\\.sh"\n');
    const e = linuxDesktopEntry('/s', '/i.png');
    expect(e).toContain('Name=Blob\n');
    expect(e).toContain('Terminal=false\n');
    expect(e).toContain('Icon=/i.png\n');
  });

  it('writes the launcher (runnable) and the entry, and nothing when they are as they should be', async () => {
    const f = fake();
    await linuxInstall(f);
    const script = join('H', '.blob', 'launch.sh'), entry = join('H', '.local', 'share', 'applications', 'blob.desktop');
    expect(f.files.get(script)).toBe(linuxLauncherScript(COMMAND, f.path));
    expect(f.modes.get(script)).toBe(0o755);
    expect(f.files.get(entry)).toBe(linuxDesktopEntry(script, join('A', 'blob.png')));
    f.modes.clear();
    await linuxInstall(f);
    expect(f.modes.size).toBe(0);
  });
});

describe('blob-launch, the app\'s program (macOS)', () => {
  it('is shipped built, for Apple silicon and Intel, and is a program', async () => {
    const { readFileSync } = await import('node:fs');
    const { execFileSync } = await import('node:child_process');
    const { ASSETS } = await import('../src/launcher.ts');
    const file = join(ASSETS, 'mac', 'blob-launch'), bytes = readFileSync(file);
    expect(bytes.readUInt32BE(0)).toBe(0xcafebabe);                          // a universal Mach-O
    // its mode as git keeps it (a checkout on Windows has no execute bit to look at)
    expect(execFileSync('git', ['ls-files', '-s', file], { encoding: 'utf8' })).toMatch(/^100755 /);
  });

  it('starts Blob as its child, passes on reopen and quit, and shows nothing', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(join(import.meta.dirname, '..', 'macos', 'blob-launch.swift'), 'utf8');
    expect(src).toContain('posix_spawn(');                                   // a child: its permissions are the app's
    expect(src).not.toMatch(/execv|responsibility_spawnattrs_setdisclaim/);
    expect(src).toContain('passOn(SIGUSR2)');
    expect(src).toContain('passOn(SIGTERM)');
  });
});
