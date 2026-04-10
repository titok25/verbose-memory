const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const rootDir = __dirname;
const createPixHandler = require('./api/create-pix');

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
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
  '.eot': 'application/vnd.ms-fontobject',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.pdf': 'application/pdf'
};

function sendJson(res, statusCode, data) {
  const payload = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload)
  });
  res.end(payload);
}

function enhanceResponse(res) {
  res.status = function status(code) {
    res.statusCode = code;
    return res;
  };

  res.json = function json(data) {
    const payload = JSON.stringify(data);
    if (!res.headersSent) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Length', Buffer.byteLength(payload));
    }
    res.end(payload);
    return res;
  };

  return res;
}

async function parseBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error('invalid_json_body'));
      }
    });
    req.on('error', reject);
  });
}

function isPathInsideRoot(targetPath) {
  const relative = path.relative(rootDir, targetPath);
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function resolveStaticPath(urlPath) {
  let pathname = decodeURIComponent(urlPath || '/');
  if (pathname === '/') return path.join(rootDir, 'index.html');

  const cleaned = pathname.replace(/^\/+/, '');
  const candidate = path.join(rootDir, cleaned);

  if (!isPathInsideRoot(candidate) && candidate !== path.join(rootDir, 'index.html')) {
    return null;
  }

  if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;

  if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
    const indexHtml = path.join(candidate, 'index.html');
    const indexHtm = path.join(candidate, 'index.htm');
    if (fs.existsSync(indexHtml)) return indexHtml;
    if (fs.existsSync(indexHtm)) return indexHtm;
  }

  const withHtml = `${candidate}.html`;
  const withHtm = `${candidate}.htm`;
  if (fs.existsSync(withHtml) && fs.statSync(withHtml).isFile()) return withHtml;
  if (fs.existsSync(withHtm) && fs.statSync(withHtm).isFile()) return withHtm;

  return null;
}

function serveStatic(req, res, urlPath) {
  const filePath = resolveStaticPath(urlPath);
  if (!filePath) {
    res.statusCode = 404;
    res.end('Not found');
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = mimeTypes[ext] || 'application/octet-stream';

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.statusCode = 500;
      res.end('Internal server error');
      return;
    }

    res.writeHead(200, { 'Content-Type': contentType });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = parsedUrl.pathname;
  enhanceResponse(res);

  try {
    if (pathname === '/health' || pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, service: 'dias-moveis', uptime: process.uptime() });
    }

    if (pathname === '/api/freepay-webhook') {
      let body = {};
      try {
        body = await parseBody(req);
      } catch (err) {
        body = { raw: 'invalid_or_empty_body' };
      }
      console.log('freepay webhook received:', JSON.stringify(body));
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/create-pix') {
      if (req.method === 'POST') {
        try {
          req.body = await parseBody(req);
        } catch (err) {
          return sendJson(res, 400, { error: 'invalid_json_body' });
        }
      } else {
        req.body = {};
      }
      return createPixHandler(req, res);
    }

    return serveStatic(req, res, pathname);
  } catch (err) {
    console.error('server error:', err && err.stack ? err.stack : err);
    return sendJson(res, 500, { error: 'internal_server_error' });
  }
});

const port = Number(process.env.PORT || 3000);
server.listen(port, '0.0.0.0', () => {
  console.log(`Servidor iniciado na porta ${port}`);
});
