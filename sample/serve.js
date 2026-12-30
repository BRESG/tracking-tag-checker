// Serves the sample page with deliberate mistakes: http://localhost:4311/thank-you
import http from 'node:http';
import { readFile } from 'node:fs/promises';
http.createServer(async (q, s) => { s.setHeader('content-type', 'text/html'); s.end(await readFile(new URL('./index.html', import.meta.url))); })
  .listen(4311, '127.0.0.1', () => console.log('Sample page: http://localhost:4311/thank-you'));
