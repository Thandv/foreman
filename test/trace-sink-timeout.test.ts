import { scratchDir } from './env.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/queue.ts';
import { Tracer } from '../src/trace.ts';

test('a trace sink that accepts the post and never answers is dropped within its bound, with no unhandled rejection', async (t) => {
  const dir = scratchDir('foreman-trace-sink-');
  const rejections: unknown[] = [];
  const onRejection = (e: unknown) => rejections.push(e);
  process.on('unhandledRejection', onRejection);

  let seen!: () => void;
  const accepted = new Promise<void>((r) => (seen = r));
  let dropped!: (ms: number) => void;
  const clientGaveUp = new Promise<number>((r) => (dropped = r));
  let acceptedAt = 0;
  const server = http.createServer((req) => {
    req.resume();
    acceptedAt = Date.now();
    seen();
    // Never answer; the client closing the connection is how we learn it gave up.
    req.socket.on('close', () => dropped(Date.now() - acceptedAt));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;

  const prevSink = process.env['FOREMAN_TRACE_SINK'];
  process.env['FOREMAN_TRACE_SINK'] = `http://127.0.0.1:${port}/`;
  const store = new Store(':memory:');
  const tracer = new Tracer(store, { dir, sinkTimeoutMs: 300 });
  tracer.start();
  t.after(async () => {
    tracer.stop();
    store.close();
    if (prevSink === undefined) delete process.env['FOREMAN_TRACE_SINK'];
    else process.env['FOREMAN_TRACE_SINK'] = prevSink;
    process.off('unhandledRejection', onRejection);
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  store.record({ type: 'status', message: 'sink never answers' });
  await accepted;
  const guard = new Promise<number>((r) => setTimeout(() => r(Infinity), 4_500).unref());
  const waited = await Promise.race([clientGaveUp, guard]);
  // The injected bound is 300 ms and the default is 5 s: under 4.5 s still tells them apart, with load headroom.
  assert.ok(waited < 4_500, `the post was dropped after ${waited} ms`);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(rejections, [], 'the timeout is swallowed');
});
