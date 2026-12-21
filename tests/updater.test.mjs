import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { load } from './load.mjs';

const RELEASES = 'https://github.com/devofthedark/AnyDownload/releases';
const MINUTE = 60_000;
const NOW = Date.UTC(2026, 0, 1);

let stored;    // chrome.storage.local
let requests;  // what GitHub was asked, by headers
let answer;    // what it says: a Response, or an error to fail with
globalThis.chrome = {
    runtime: { getManifest: () => ({ version: '1.2.3' }) },
    storage: { local: {
        get: async (key) => (key in stored ? { [key]: structuredClone(stored[key]) } : {}),
        set: async (items) => { Object.assign(stored, structuredClone(items)); },
    } },
};
globalThis.fetch = async (url, { headers }) => {
    assert.equal(url, 'https://api.github.com/repos/devofthedark/AnyDownload/releases/latest');
    requests.push(headers);
    if (answer instanceof Error) throw answer;
    return answer;
};
console.warn = () => {};
load('updater/check.js');

beforeEach((t) => {
    stored = {};
    requests = [];
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
});

const respond = (status, body, headers = {}) => { answer = new Response(body && JSON.stringify(body), { status, headers }); };
const zip = (version) => ({
    name: `anydownload-${version}-chrome.zip`,
    browser_download_url: `${RELEASES}/download/${version}/anydownload-${version}-chrome.zip`,
    size: 1000,
    digest: `sha256:${'ab'.repeat(32)}`,
});
const release = (version, changes) => ({
    tag_name: version, html_url: `${RELEASES}/tag/${version}`, body_html: '<p>Notes</p>', published_at: '2026-01-01T00:00:00Z',
    assets: [zip(version)], ...changes,
});

test('versions compare by number, part by part', () => {
    const sign = (a, b) => Updater.compareVersions(a, b);
    assert.equal(sign('1.10.0', '1.9.9'), 1);
    assert.equal(sign('1.2.3', '1.2.4'), -1);
    assert.equal(sign('2', '1.99.99.99'), 1);
    // a missing part is 0
    assert.equal(sign('1.2', '1.2.0'), 0);
    assert.equal(sign('1.2.0.1', '1.2'), 1);
});

test('a newer release is offered, with its zip', async () => {
    respond(200, release('1.3.0'), { etag: '"one"' });
    const state = await Updater.check();
    assert.equal(state.error, null);
    assert.equal(state.etag, '"one"');
    assert.deepEqual(Updater.available(state), {
        version: '1.3.0', page: `${RELEASES}/tag/1.3.0`, notesHtml: '<p>Notes</p>', published: '2026-01-01T00:00:00Z',
        asset: { name: 'anydownload-1.3.0-chrome.zip', url: zip('1.3.0').browser_download_url, size: 1000, sha256: 'ab'.repeat(32) },
    });
    assert.deepEqual(stored.updateCheck, state);
});

test('this version, an older one or one that isn\'t a version is not offered', async () => {
    for (const tag of ['1.2.3', '1.2.2', '1.3.0rc1', 'v1.3.0', '1.2.3.4.5']) {
        respond(200, release(tag));
        assert.equal(Updater.available(await Updater.check({ force: true })), null, tag);
    }
    assert.equal(Updater.available(undefined), null);
});

test('only a zip from this repository\'s releases is taken', async () => {
    const assetFor = async (changes) => {
        respond(200, release('1.3.0', { assets: [{ ...zip('1.3.0'), ...changes }] }));
        return (await Updater.check({ force: true })).latest.asset;
    };
    assert.equal(await assetFor({ browser_download_url: 'https://example.com/anydownload-1.3.0-chrome.zip' }), null);
    assert.equal(await assetFor({ name: 'anydownload-1.3.0-firefox.zip' }), null);
    // GitHub has no checksum for older uploads
    assert.equal((await assetFor({ digest: null })).sha256, null);
    respond(200, release('1.3.0', { html_url: 'https://example.com/' }));
    assert.equal((await Updater.check({ force: true })).latest.page, RELEASES);
});

test('it waits 12 hours between checks, unless told to', async (t) => {
    respond(200, release('1.3.0'));
    const first = await Updater.check();
    assert.equal(first.nextCheck, NOW + 12 * 60 * MINUTE);
    t.mock.timers.setTime(first.nextCheck - 1);
    assert.deepEqual(await Updater.check(), first);
    assert.equal(requests.length, 1);
    respond(200, release('1.4.0'));
    assert.equal((await Updater.check({ force: true })).latest.version, '1.4.0');
    assert.equal(requests.length, 2);
    t.mock.timers.setTime(NOW + 25 * 60 * MINUTE);
    respond(200, release('1.5.0'));
    assert.equal((await Updater.check()).latest.version, '1.5.0');
});

test('"unchanged" keeps what the last check found', async () => {
    respond(200, release('1.3.0'), { etag: '"one"' });
    await Updater.check();
    respond(304);
    const state = await Updater.check({ force: true });
    assert.equal(requests[0]['If-None-Match'], undefined);
    assert.equal(requests[1]['If-None-Match'], '"one"');
    assert.equal(state.error, null);
    assert.equal(state.latest.version, '1.3.0');
});

test('no releases yet is not an error', async () => {
    respond(404);
    const state = await Updater.check();
    assert.equal(state.error, null);
    assert.equal(state.latest, null);
});

test('after a refusal it waits as long as GitHub says, or an hour', async () => {
    const nextCheck = async (headers) => {
        respond(403, {}, headers);
        const state = await Updater.check({ force: true });
        assert.match(state.error, /HTTP 403/);
        return state.nextCheck - NOW;
    };
    const reset = (ms) => ({ 'x-ratelimit-reset': String((NOW + ms) / 1000) });
    assert.equal(await nextCheck({ 'retry-after': '90' }), 90_000);
    assert.equal(await nextCheck(reset(20 * MINUTE)), 20 * MINUTE);
    assert.equal(await nextCheck(reset(-MINUTE)), 60 * MINUTE);
    assert.equal(await nextCheck({}), 60 * MINUTE);
});

test('a failed check keeps the release found before it', async () => {
    respond(200, release('1.3.0'));
    await Updater.check();
    answer = new TypeError('Failed to fetch');
    const offline = await Updater.check({ force: true });
    assert.match(offline.error, /couldn't reach GitHub/);
    assert.equal(offline.nextCheck, NOW + 60 * MINUTE);
    assert.equal(Updater.available(offline).version, '1.3.0');
    answer = new DOMException('timed out', 'TimeoutError');
    assert.match((await Updater.check({ force: true })).error, /didn't answer in time/);
});
