import assert from 'node:assert/strict';
import { test } from 'node:test';
import { load } from './load.mjs';

console.debug = () => {}; // the nodes' chatter
load('rpc.js');

const quiet = { onError: () => {} };

// two nodes with a channel between them, closed after the test so it can end
function pair(t, a = createNode('a', quiet), b = createNode('b', quiet)) {
    const { port1, port2 } = new MessageChannel();
    a.connect(b.id, messagePortLink(port1));
    b.connect(a.id, messagePortLink(port2));
    t.after(() => { a.disconnect(b.id); b.disconnect(a.id); });
    return [a, b];
}

test('a call gets its handler\'s answer', async (t) => {
    const [a, b] = pair(t);
    b.handle('add', async ({ x, y }, { from }) => ({ sum: x + y, from }));
    assert.deepEqual(await a.call('b', 'add', { x: 2, y: 3 }), { sum: 5, from: 'a' });
});

test('calls at once each get their own answer, in whatever order', async (t) => {
    const [a, b] = pair(t);
    b.handle('wait', (ms) => new Promise((resolve) => setTimeout(resolve, ms, ms)));
    assert.deepEqual(await Promise.all([40, 1, 20].map((ms) => a.call('b', 'wait', ms))), [40, 1, 20]);
});

test('an error keeps its name and message', async (t) => {
    const [a, b] = pair(t);
    // dl.py retries on the name (see FetchRH there)
    b.handle('fail', async () => { throw new DOMException('no response after 20s', 'TimeoutError'); });
    await assert.rejects(a.call('b', 'fail'), { name: 'TimeoutError', message: 'no response after 20s' });
});

test('a call to a method nobody handles fails', async (t) => {
    const [a] = pair(t);
    await assert.rejects(a.call('b', 'nothing'), /no handler for "nothing"/);
});

test('a call to a node nobody knows fails', async () => {
    await assert.rejects(createNode('a', quiet).call('c', 'anything'), /no route to "c"/);
});

test('a call without an answer times out', async (t) => {
    const [a, b] = pair(t);
    b.handle('hang', () => new Promise(() => {}));
    await assert.rejects(a.call('b', 'hang', null, { timeout: 20 }), /"hang" -> b timed out after 20ms/);
});

test('aborting a call fails it and tells its handler', async (t) => {
    const [a, b] = pair(t);
    const started = Promise.withResolvers();
    const stopped = Promise.withResolvers();
    b.handle('download', (params, { signal }) => new Promise(() => {
        signal.addEventListener('abort', stopped.resolve);
        started.resolve();
    }));
    const abort = new AbortController();
    const call = a.call('b', 'download', null, { signal: abort.signal });
    await started.promise;
    abort.abort();
    await assert.rejects(call, { name: 'AbortError' });
    await stopped.promise;
});

test('a call goes through the node in between, both ways', async (t) => {
    // as from the worker to the page, through the panel
    const [worker, panel] = pair(t, createNode('worker', quiet), createNode('iframe', quiet));
    const [, content] = pair(t, panel, createNode('content', quiet));
    worker.route('content', 'iframe');
    content.route('worker', 'iframe');
    content.handle('cur_url', async () => 'https://example.com/');
    assert.equal(await worker.call('content', 'cur_url'), 'https://example.com/');
    // and where the one in between can't pass it on
    await assert.rejects(worker.call('iframe', 'cur_url'), /no handler/);
    panel.disconnect('content');
    await assert.rejects(worker.call('content', 'cur_url'), /\[iframe\] no route to "content"/);
});

test('a message going round in circles is dropped', async () => {
    const dropped = Promise.withResolvers();
    const [a, b] = ['a', 'b'].map((id) => createNode(id, { onError: dropped.resolve }));
    // each hands straight to the other, and gives up in case they never do
    let sent = 0;
    const receivers = {};
    const link = (from, to) => ({
        listen: (fn) => { receivers[from] = fn; },
        send: (env) => {
            if (++sent > 100) dropped.reject(new Error('still going after 100 hops'));
            else queueMicrotask(() => receivers[to](env));
        },
    });
    a.connect('b', link('a', 'b')).route('c', 'b');
    b.connect('a', link('b', 'a')).route('c', 'a');
    a.notify('c', 'anything');
    assert.match((await dropped.promise).message, /dropping looping envelope to "c"/);
});

test('losing a connection fails the calls waiting on it', async (t) => {
    const [a, b] = pair(t);
    b.handle('hang', () => new Promise(() => {}));
    const call = a.call('b', 'hang');
    a.disconnect('b');
    await assert.rejects(call, /"hang" -> b failed: lost the connection to "b"/);
    await assert.rejects(a.call('b', 'hang'), /no route to "b"/);
});

test('an extension port that disconnects takes its link down', async () => {
    let disconnected;
    const port = {
        postMessage() {}, disconnect() {},
        onMessage: { addListener() {}, removeListener() {} },
        onDisconnect: { addListener: (fn) => { disconnected = fn; } },
    };
    const content = createNode('content', quiet).connect('sw', portLink(port));
    const call = content.call('sw', 'cookies');
    disconnected(); // the browser stopped the background
    await assert.rejects(call, /lost the connection to "sw"/);
});

test('an answer\'s buffers are moved, not copied', async (t) => {
    const [a, b] = pair(t);
    const data = new Uint8Array([1, 2, 3]).buffer;
    b.handle('read', async (params, { transfer }) => {
        transfer.push(data);
        return data;
    });
    assert.deepEqual(new Uint8Array(await a.call('b', 'read')), new Uint8Array([1, 2, 3]));
    assert.equal(data.byteLength, 0);
});

test('waiting for a link or a direct route', async (t) => {
    const a = createNode('a', quiet);
    await assert.rejects(a.waitForLink('b', { timeout: 20, interval: 5 }), /no link to "b" after 20ms/);
    const link = a.waitForLink('b', { timeout: 1000, interval: 5 });
    pair(t, a);
    await link;
    a.route('worker', 'b');
    await assert.rejects(a.waitForDirect('worker', { timeout: 20, interval: 5 }), /no direct route to "worker" after 20ms/);
    a.route('worker', 'worker');
    await a.waitForDirect('worker');
});
