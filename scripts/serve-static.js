#!/usr/bin/env node
'use strict';

/* Serves dist/ exactly like GitHub Pages would: a static host with no API. */

const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', 'dist');
const PORT = Number(process.env.PORT) || 4173;

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

http
  .createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    let relative = decodeURIComponent(url.pathname).replace(/^\/+/, '') || 'index.html';
    let file = path.join(ROOT, relative);

    // Directory-style URLs and unknown routes fall back to the app.
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      const indexFile = path.join(file, 'index.html');
      file = fs.existsSync(indexFile) ? indexFile : path.join(ROOT, '404.html');
      if (!fs.existsSync(file)) file = path.join(ROOT, 'index.html');
    }

    if (file === path.join(ROOT, '404.html')) res.statusCode = 404;
    const body = fs.readFileSync(file);
    res.setHeader('Content-Type', TYPES[path.extname(file)] || 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.end(body);
  })
  .listen(PORT, '0.0.0.0', () => {
    console.log(`Static build on http://0.0.0.0:${PORT} (serving dist/)`);
  });
