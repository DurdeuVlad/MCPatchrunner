import { build } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';
await mkdir('web-dist', { recursive: true });
await build({ entryPoints: ['web/main.tsx'], bundle: true, jsx: 'automatic', minify: true, outfile: 'web-dist/app.js' });
await copyFile('web/index.html', 'web-dist/index.html');
