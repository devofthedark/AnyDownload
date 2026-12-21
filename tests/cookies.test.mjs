import assert from 'node:assert/strict';
import { test } from 'node:test';
import { event, load } from './load.mjs';

let store, asked;
globalThis.chrome = {
    action: { onClicked: event() },
    alarms: { onAlarm: event() },
    runtime: { onStartup: event(), onConnect: event(), onInstalled: event() },
    cookies: {
        getAll: async (query) => { asked = query; return store; },
        getAllCookieStores: async () => [{ id: '0', tabIds: [1, 2] }, { id: '1', tabIds: [3] }],
    },
};
console.warn = () => {}; // it says it has no importScripts, as in Firefox
load('background.js');

const cookie = (changes) => ({ domain: 'example.com', path: '/', secure: false, name: 'a', value: 'b', ...changes });
// the lines after the header, which has to be there for yt-dlp to take the file
function lines(text) {
    assert.match(text, /^# Netscape HTTP Cookie File\n/);
    assert.ok(text.endsWith('\n'));
    return text.split('\n').filter((line) => line && !line.startsWith('#'));
}

test('cookies are written as yt-dlp reads them', async () => {
    store = [
        cookie({ domain: '.example.com', path: '/watch', secure: true, expirationDate: 1893456000.75, name: 'SID', value: 'x=y; z' }),
        // for one host only, and until the browser closes
        cookie({ domain: 'www.example.com', value: '' }),
    ];
    assert.deepEqual(lines(await cookies('https://www.example.com/')), [
        '.example.com\tTRUE\t/watch\tTRUE\t1893456001\tSID\tx=y; z',
        'www.example.com\tFALSE\t/\tFALSE\t0\ta\t',
    ]);
});

test('a page without cookies gets an empty file', async () => {
    store = [];
    assert.deepEqual(lines(await cookies('https://example.com/')), []);
});

test('cookies come from the tab\'s own store', async () => {
    store = [];
    const url = 'https://example.com/';
    await cookies(url, { id: 3 }); // incognito
    assert.deepEqual(asked, { url, storeId: '1' });
    await cookies(url, { id: 1, cookieStoreId: 'firefox-container-2' });
    assert.deepEqual(asked, { url, storeId: 'firefox-container-2' });
    await cookies(url, { id: 9 }); // in none of them
    assert.deepEqual(asked, { url });
});
