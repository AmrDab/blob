// Builds into dist/: the UI (the React bundles, the pages, onnxruntime-web's wasm, served locally, not from a CDN),
// the files, self and desk MCP servers that Claude Code starts with Node, the desk's PowerShell bridge, and the pill
// relay that clawdcursor starts with Node.
import { build } from 'esbuild';
import { cpSync, mkdirSync } from 'node:fs';

mkdirSync('dist/ort', { recursive: true });
// The MCP servers carry their own SDK and zod, so the npm package (scripts/pack.mjs) needs no node_modules for them.
// koffi is a native addon: npm installs it per platform. CommonJS inside an ES module bundle needs a real require.
const SERVER = {
  external: ['koffi'],
  banner: { js: "import { createRequire as __blobRequire } from 'node:module'; const require = __blobRequire(import.meta.url);" },
};
await build({
  entryPoints: ['src/ui/main.tsx', 'src/ui/pill.tsx'],   // the bubble, and clawdcursor's pill
  outdir: 'dist',
  bundle: true,
  splitting: true,          // speech (transformers + onnxruntime) loads only when Speak is first used
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  minify: true,
  logLevel: 'warning',
});
await build({
  stdin: { contents: "import { serve } from './src/files-mcp.ts'; void serve();", resolveDir: import.meta.dirname, loader: 'ts' },
  outfile: 'dist/files-mcp.mjs',
  bundle: true,
  ...SERVER,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  logLevel: 'warning',
});
// Blob's self server ("blob"): Claude Code starts it with Node, like the files server.
await build({
  stdin: { contents: "import { serve } from './src/self-mcp.ts'; void serve();", resolveDir: import.meta.dirname, loader: 'ts' },
  outfile: 'dist/self-mcp.mjs',
  bundle: true,
  ...SERVER,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  logLevel: 'warning',
});
// Blob's desk server ("desk"): it passes each call on to the main process, which runs the bridge beside it.
await build({
  stdin: { contents: "import { serve } from './src/desk-mcp.ts'; void serve();", resolveDir: import.meta.dirname, loader: 'ts' },
  outfile: 'dist/desk-mcp.mjs',
  bundle: true,
  ...SERVER,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  logLevel: 'warning',
});
cpSync('src/desk-bridge.ps1', 'dist/desk-bridge.ps1');
// Blob as a portal (computers-mcp.ts): the server Blob adds to Claude Code and Codex to reach your other computers.
await build({
  stdin: { contents: "import { serve } from './src/computers-mcp.ts'; void serve();", resolveDir: import.meta.dirname, loader: 'ts' },
  outfile: 'dist/computers.mjs',
  bundle: true,
  ...SERVER,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  logLevel: 'warning',
});
// The pill relay clawdcursor starts with Node in place of its own pill (brain.ts): Node built-ins only.
await build({
  stdin: { contents: "import { main } from './src/pill-host.ts'; main();", resolveDir: import.meta.dirname, loader: 'ts' },
  outfile: 'dist/pill-host.mjs',
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  logLevel: 'warning',
});
cpSync('src/ui/index.html', 'dist/index.html');
cpSync('src/ui/pill.html', 'dist/pill.html');
cpSync('src/ui/style.css', 'dist/style.css');
cpSync('site/fonts', 'dist/fonts', { recursive: true });   // Fraunces, Geist, Geist Mono (latin + latin-ext) and their licence: the website's own
for (const f of ['ort-wasm-simd-threaded.asyncify.mjs', 'ort-wasm-simd-threaded.asyncify.wasm']) {
  cpSync(`node_modules/onnxruntime-web/dist/${f}`, `dist/ort/${f}`);
}
