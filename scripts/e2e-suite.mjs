// Runs sets of scripts/e2e.mjs checks, each its own browser, and fails if any of them does. CI runs these on
// the packaged builds (see .github/workflows/test.yml).
//   downloads   the ways a download gets merged, converted and saved, for every build
//   failures    a panel that can't start or whose terms aren't accepted yet, stalled, cancelled and closed
//               downloads, and pages it can't download from
//   updater     the chrome build's update checker (Chromium only)
//   youtube     the chrome-store build's refusal to download from YouTube (Chromium only)
//
// Usage: node scripts/e2e-suite.mjs <downloads|failures|updater|youtube>... [--browser chromium|firefox] [--root <dir>]
//                                   [--jobs <n>] [--logs <dir>]
//
// --browser and --root go to e2e.mjs: --root is the build to test, e.g. dist/firefox, or src/ if not given
// (dist/chrome for updater, dist/chrome-store for youtube). --jobs runs that many at once. A failed check's output is shown; --logs saves
// every check's, along with the browser's console, which isn't shown.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

const SUITES = {
    downloads: {
        merge: ['--video', 'default', '--output', 'default', '--formats', '--embed', 'metadata,thumbnail,subtitles'],
        'hls-to-mp3': ['--media', 'hls', '--output', 'mp3'],
        // re-encodes to AAC, with the bundled encoder where the browser has none. Not from HLS: Mediabunny
        // can't read Opus from its MPEG-TS segments.
        'opus-to-m4a': ['--source-audio', 'libopus', '--output', 'm4a'],
    },
    failures: {
        'break-worker-script': ['--break', 'worker-script'],
        // needs a build whose stdlib is still a .zip, so not edge-store or opera-store
        'break-pyodide': ['--break', 'pyodide'],
        'break-bridge': ['--break', 'bridge'],
        'accept-terms': ['--agree'],
        cancel: ['--cancel'],
        close: ['--close'],
        'stall-headers': ['--stall', 'headers'],
        // from another origin, so the worker's own request stalls rather than the page's
        'stall-body-cross': ['--stall', 'body', '--cross'],
        playlist: ['--media', 'playlist', '--formats'],
        'no-video': ['--media', 'none'],
    },
    updater: Object.fromEntries(['newer', 'same', 'rc-tag', 'bad-digest', 'no-asset', 'rate-limited', 'replace', 'reload']
        .map((name) => [`updater-${name}`, ['--updater', name]])),
    youtube: {
        'youtube-page': ['--youtube', 'page'],
        'youtube-embed': ['--youtube', 'embed', '--formats'],
    },
};

const { values: opts, positionals: suites } = parseArgs({
    allowPositionals: true,
    options: {
        browser: { type: 'string', default: 'chromium' },
        root: { type: 'string' },
        jobs: { type: 'string', default: '1' },
        logs: { type: 'string' },
    },
});
const unknown = suites.filter((name) => !Object.hasOwn(SUITES, name));
if (unknown.length || !suites.length) {
    throw new Error(`${unknown.length ? `unknown suite ${unknown.join(', ')}` : 'no suite given'}, expected some of ${Object.keys(SUITES).join(', ')}`);
}
const jobs = Number(opts.jobs);
if (!Number.isInteger(jobs) || jobs < 1) throw new Error(`--jobs takes a whole number from 1, not ${opts.jobs}`);
if (opts.logs) fs.mkdirSync(opts.logs, { recursive: true });

function check(name, args) {
    const logs = opts.logs && path.join(opts.logs, `${opts.browser}-${name}`);
    const child = spawn(process.execPath, [
        path.join(import.meta.dirname, 'e2e.mjs'), '--quiet', '--browser', opts.browser,
        ...(opts.root ? ['--root', opts.root] : []),
        ...(logs ? ['--log', `${logs}.console.log`] : []),
        ...args,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    const started = performance.now();
    let output = '';
    for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding('utf8');
        stream.on('data', (text) => { output += text; });
    }
    return new Promise((resolve, reject) => {
        child.on('error', reject);
        child.on('close', (code, signal) => {
            if (logs) fs.writeFileSync(`${logs}.log`, output);
            const ok = code === 0;
            console.log(`${ok ? 'PASS' : 'FAIL'} ${name} (${((performance.now() - started) / 1000).toFixed(0)}s)`);
            if (!ok) console.log(`  e2e.mjs ${args.join(' ')} exited with ${signal ?? code}:\n${output.replace(/^/gm, '  ')}`);
            resolve({ name, ok });
        });
    });
}

const queue = suites.flatMap((suite) => Object.entries(SUITES[suite]));
const results = [];
console.log(`${queue.length} checks in ${opts.browser}${opts.root ? ` on ${opts.root}` : ''}`);
await Promise.all(Array.from({ length: jobs }, async () => {
    while (queue.length) results.push(await check(...queue.shift()));
}));
const failed = results.filter(({ ok }) => !ok).map(({ name }) => name);
console.log(failed.length ? `${failed.length} of ${results.length} failed: ${failed.join(', ')}` : `all ${results.length} passed`);
process.exitCode = failed.length ? 1 : 0;
