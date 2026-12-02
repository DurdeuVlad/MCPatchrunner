import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { pathToFileURL } from 'node:url';

test('mock overview renders project, release and delivery context', async () => {
  await build({ entryPoints: ['web/App.tsx'], outfile: 'web-dist/app-test.mjs', bundle: true, jsx: 'automatic', platform: 'node', format: 'esm', packages: 'external' });
  const { App } = await import(pathToFileURL(process.cwd() + '/web-dist/app-test.mjs').href);
  const markup = renderToStaticMarkup(createElement(App));
  for (const text of ['Mock mode', 'HeapHammer', 'v1.2.1', 'Delivered', 'Needs review', 'no accounts or provider connections']) assert.ok(markup.includes(text));
  assert.match(markup, /<select/);
  assert.match(markup, /<style[^>]*data-emotion="css [^"]+"[^>]*>[^<]*background:#e2f2e7/);
});
