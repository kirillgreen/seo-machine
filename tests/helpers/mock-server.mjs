// Local node:http mock server for HTTP-boundary tests.
// Records every request (method, url, headers, raw body, parsed JSON body)
// and answers through a handler: a function (record) => response, or an
// array of responses served in order (the last one repeats).
// A response is { status, body, headers }; an object body is sent as JSON,
// a string body as-is, an undefined body as empty.

import http from 'node:http';

export async function startMockServer(handler) {
  const requests = [];
  const queue = Array.isArray(handler) ? [...handler] : null;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let json;
      try {
        json = raw ? JSON.parse(raw) : undefined;
      } catch {
        json = undefined;
      }
      const record = { method: req.method, url: req.url, headers: req.headers, raw, json };
      requests.push(record);

      let response;
      if (queue) {
        response = queue.length > 1 ? queue.shift() : queue[0];
      } else {
        response = handler(record);
      }
      const { status = 200, body, headers = {} } = response ?? {};
      let payload = '';
      const outHeaders = { ...headers };
      if (body !== undefined && typeof body !== 'string') {
        payload = JSON.stringify(body);
        outHeaders['content-type'] ??= 'application/json';
      } else if (typeof body === 'string') {
        payload = body;
      }
      res.writeHead(status, outHeaders);
      res.end(status === 204 ? undefined : payload);
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  return {
    base: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
