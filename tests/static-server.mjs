#!/usr/bin/env node
// Minimal static server for browser verification. Serves the repo root under
// /aiu-dj-player/ (the GitHub Pages base path). Usage: node tests/static-server.mjs [port]
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, normalize, extname } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const port = Number(process.argv[2] || process.env.PORT || 8765);
const BASE = '/aiu-dj-player/';
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.jpg': 'image/jpeg'
};

createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (!url.pathname.startsWith(BASE)) { res.writeHead(404); res.end('not found'); return; }
    // Blank same-origin page the harness uses to seed localStorage before a load.
    if (url.pathname === BASE + '__seed') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<!doctype html><title>seed</title><link rel="icon" href="data:,">'); return; }
    const rel = decodeURIComponent(url.pathname.slice(BASE.length)) || 'index.html';
    const file = normalize(join(root, rel));
    if (!file.startsWith(root) || /(^|\/)(\.git|scratch|node_modules)(\/|$)/.test(rel)) { res.writeHead(403); res.end('forbidden'); return; }
    const st = await stat(file).catch(() => null);
    if (!st || !st.isFile()) { res.writeHead(404); res.end('not found'); return; }
    const body = await readFile(file);
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(body);
  } catch (err) {
    res.writeHead(500); res.end('error');
  }
}).listen(port, '127.0.0.1', () => console.log('static server on http://127.0.0.1:' + port + BASE));
