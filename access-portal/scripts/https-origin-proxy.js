import https from 'node:https';
import http from 'node:http';
import fs from 'node:fs';

const cert = fs.readFileSync('/root/home/Apps/access-portal/certs/origin.crt');
const key = fs.readFileSync('/root/home/Apps/access-portal/certs/origin.key');

const server = https.createServer({ cert, key }, (req, res) => {
  const opts = {
    hostname: '127.0.0.1',
    port: 80,
    path: req.url,
    method: req.method,
    headers: { ...req.headers, host: req.headers.host || 'stratagemfinance.tech' },
  };
  const upstream = http.request(opts, (up) => {
    res.writeHead(up.statusCode || 502, up.headers);
    up.pipe(res);
  });
  upstream.on('error', () => {
    if (!res.headersSent) res.writeHead(502);
    res.end('Bad gateway');
  });
  req.pipe(upstream);
});

server.listen(443, '0.0.0.0', () => console.log('https origin proxy on :443 -> :80'));
