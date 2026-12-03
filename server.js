const http = require('http');
const fs = require('fs');
const path = require('path');

// Load local environment variables from .env files if present
function loadEnvFiles() {
  for (const envName of ['.env.local', '.env']) {
    const envPath = path.join(__dirname, envName);
    if (!fs.existsSync(envPath)) continue;
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx === -1) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!process.env[key]) {
        process.env[key] = val;
      }
    }
  }
}

loadEnvFiles();

const PORT = parseInt(process.env.PORT, 10) || 3000;
const API_DIR = path.join(__dirname, 'api');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8'
};

function attachResponseHelpers(res) {
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (obj) => {
    if (!res.headersSent) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
    }
    res.end(JSON.stringify(obj));
    return res;
  };
  res.send = (payload) => {
    if (payload === undefined || payload === null) {
      res.end();
      return res;
    }
    if (typeof payload === 'object' && !Buffer.isBuffer(payload)) {
      return res.json(payload);
    }
    res.end(payload);
    return res;
  };
}

function handleApiRoute(req, res, parsedUrl) {
  const endpointName = parsedUrl.pathname.slice('/api/'.length).replace(/\/+$/, '');
  // Reject nested paths, empty names, or private helpers like _security
  if (!endpointName || endpointName.includes('/') || endpointName.startsWith('_') || !/^[a-zA-Z0-9_-]+$/.test(endpointName)) {
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: `API endpoint not found: ${parsedUrl.pathname}` }));
    return;
  }

  const handlerPath = path.join(API_DIR, `${endpointName}.js`);
  if (!fs.existsSync(handlerPath)) {
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: `API endpoint not found: ${parsedUrl.pathname}` }));
    return;
  }

  const queryObj = {};
  for (const [k, v] of parsedUrl.searchParams.entries()) {
    queryObj[k] = v;
  }
  req.query = queryObj;

  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', async () => {
    const rawBody = Buffer.concat(chunks).toString('utf8');
    try {
      req.body = rawBody ? JSON.parse(rawBody) : {};
    } catch (e) {
      req.body = rawBody;
    }

    attachResponseHelpers(res);

    try {
      // Clear require cache in local dev so edits to api/*.js apply immediately without restart
      delete require.cache[require.resolve(handlerPath)];
      const handler = require(handlerPath);
      await handler(req, res);
    } catch (err) {
      console.error(`[API Error] ${parsedUrl.pathname}:`, err);
      if (!res.headersSent) {
        res.status(500).json({ error: err.message || 'Internal Server Error' });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });
}

function resolveStaticFile(pathname) {
  // Handle vercel.json rewrites
  if (pathname === '/' || pathname === '') {
    return path.join(__dirname, 'index.html');
  }
  if (pathname === '/giga/chain/admin' || pathname === '/giga/chain/admin/') {
    return path.join(__dirname, 'giga', 'chain', 'admin', 'index.html');
  }

  const decoded = decodeURIComponent(pathname);
  const candidate = path.resolve(__dirname, decoded.replace(/^\/+/, ''));
  if (!candidate.startsWith(__dirname + path.sep) && candidate !== __dirname) {
    return null;
  }

  if (fs.existsSync(candidate)) {
    if (fs.statSync(candidate).isDirectory()) {
      const idx = path.join(candidate, 'index.html');
      return fs.existsSync(idx) ? idx : null;
    }
    return candidate;
  }

  // Support Vercel cleanUrls (e.g. /dashboard -> dashboard.html)
  if (!path.extname(candidate) && fs.existsSync(candidate + '.html')) {
    return candidate + '.html';
  }

  return null;
}

const server = http.createServer((req, res) => {
  const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (parsedUrl.pathname.startsWith('/api/')) {
    handleApiRoute(req, res, parsedUrl);
    return;
  }

  let filePath = null;
  try {
    filePath = resolveStaticFile(parsedUrl.pathname);
  } catch (e) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }

  if (!filePath) {
    res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<h1>404 Not Found</h1><p>File does not exist.</p>');
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';

  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(err.code === 'ENOENT' ? 404 : 500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(err.code === 'ENOENT' ? '404 Not Found' : `Server Error: ${err.code}`);
      return;
    }
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-cache, no-store, must-revalidate'
    });
    res.end(content);
  });
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n[ERROR] Port ${PORT} is already in use. Close the existing server or set PORT=3001.\n`);
    process.exit(1);
  }
  throw err;
});

server.listen(PORT, () => {
  console.log(`\n==================================================`);
  console.log(`  GIGACHAIN LOCAL SERVER IS ACTIVE`);
  console.log(`  Home:      http://localhost:${PORT}/`);
  console.log(`  Dashboard: http://localhost:${PORT}/dashboard`);
  console.log(`  Admin:     http://localhost:${PORT}/giga/chain/admin`);
  console.log(`  Press Ctrl + C in terminal to stop.`);
  console.log(`==================================================\n`);
});
