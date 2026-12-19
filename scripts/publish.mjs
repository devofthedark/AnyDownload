// Uploads a store build to its store and submits it for review, for .github/workflows/publish.yml.
//
// Usage: node scripts/publish.mjs <chrome|edge|firefox> <zip>   (needs `unzip` on the PATH)
//
// Each store's credentials come from the environment, see publish.yml. It stops once the store has taken
// the submission: review can take days, and the store emails its result.

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function env(name) {
    const value = process.env[name];
    if (!value) throw new Error(`${name} isn't set`);
    return value;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function jwt(header, claims, sign) {
    const b64url = (json) => Buffer.from(JSON.stringify(json)).toString('base64url');
    const body = `${b64url(header)}.${b64url(claims)}`;
    return `${body}.${sign(body).toString('base64url')}`;
}

// fetch, failing on an error status with the store's explanation, which is in the body
async function request(what, url, options = {}) {
    const res = await fetch(url, options);
    const text = await res.text();
    if (!res.ok) throw new Error(`${what} failed: HTTP ${res.status} ${text}`);
    let json = {};
    try {
        json = text ? JSON.parse(text) : {};
    } catch {}
    return { res, json };
}

// calls `check` until it returns something
async function poll(what, check, { interval = 5000, timeout = 15 * 60_000 } = {}) {
    for (const end = Date.now() + timeout; Date.now() < end; await sleep(interval)) {
        const result = await check();
        if (result !== undefined) return result;
    }
    throw new Error(`${what} didn't finish in ${timeout / 60_000} minutes`);
}

// Chrome Web Store API v2: https://developer.chrome.com/docs/webstore/using-api
async function chrome(zip, manifest) {
    // a service account's access token, from a JWT signed with its key
    const key = JSON.parse(env('CHROME_SERVICE_ACCOUNT_KEY'));
    const now = Math.floor(Date.now() / 1000);
    const assertion = jwt(
        { alg: 'RS256', typ: 'JWT', kid: key.private_key_id },
        { iss: key.client_email, scope: 'https://www.googleapis.com/auth/chromewebstore', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 },
        (body) => crypto.sign('sha256', Buffer.from(body), key.private_key),
    );
    const { json: token } = await request('Signing in', 'https://oauth2.googleapis.com/token', {
        method: 'POST',
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
    });
    const headers = { Authorization: `Bearer ${token.access_token}` };
    const api = 'https://chromewebstore.googleapis.com';
    const item = `publishers/${env('CHROME_PUBLISHER_ID')}/items/${env('CHROME_ITEM_ID')}`;

    const { json: upload } = await request('Uploading', `${api}/upload/v2/${item}:upload`, { method: 'POST', headers, body: zip });
    let state = upload.uploadState;
    if (state === 'IN_PROGRESS') {
        state = await poll('Processing the upload', async () => {
            const { json: status } = await request('Checking the upload', `${api}/v2/${item}:fetchStatus`, { headers });
            if (status.lastAsyncUploadState !== 'IN_PROGRESS') return status.lastAsyncUploadState;
        });
    }
    if (state !== 'SUCCEEDED') throw new Error(`Uploading failed: ${state} ${JSON.stringify(upload)}`);
    if (upload.crxVersion && upload.crxVersion !== manifest.version) {
        throw new Error(`The store has version ${upload.crxVersion}, not ${manifest.version}`);
    }

    const { json: submission } = await request('Submitting', `${api}/v2/${item}:publish`, { method: 'POST', headers });
    for (const warning of submission.warningInfo?.warnings ?? []) {
        console.log(`::warning::Chrome Web Store: ${warning.reason}: ${warning.description}`);
    }
    console.log(`Chrome Web Store: submitted ${manifest.version}, ${submission.state}`);
}

// Edge Add-ons API v1.1: https://learn.microsoft.com/microsoft-edge/extensions/update/api/using-addons-api
async function edge(zip, manifest) {
    const headers = { Authorization: `ApiKey ${env('EDGE_API_KEY')}`, 'X-ClientID': env('EDGE_CLIENT_ID') };
    const submissions = `https://api.addons.microsoftedge.microsoft.com/v1/products/${env('EDGE_PRODUCT_ID')}/submissions`;

    // both steps are asynchronous: the Location header names an operation to wait for
    async function operation(what, url, options, statusUrl) {
        const { res } = await request(what, url, { method: 'POST', ...options, headers: { ...headers, ...options.headers } });
        const id = res.headers.get('location')?.split('/').pop();
        if (!id) throw new Error(`${what} failed: no operation in the response`);
        const status = await poll(what, async () => {
            const { json } = await request(what, `${statusUrl}/${id}`, { headers });
            if (json.status !== 'InProgress') return json;
        });
        if (status.status !== 'Succeeded') {
            const errors = (status.errors ?? []).map((e) => (typeof e === 'string' ? e : e.message ?? JSON.stringify(e)));
            throw new Error(`${what} failed: ${[status.errorCode, status.message, ...errors].filter(Boolean).join(': ')}`);
        }
    }

    await operation('Uploading', `${submissions}/draft/package`,
        { headers: { 'Content-Type': 'application/zip' }, body: zip }, `${submissions}/draft/package/operations`);
    // notes for certification, which only Microsoft's reviewers see
    const notes = process.env.EDGE_NOTES || `AnyDownload ${manifest.version}.${process.env.RELEASE_URL ? ` What changed: ${process.env.RELEASE_URL}` : ''}`;
    await operation('Submitting', submissions,
        { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ notes }) }, `${submissions}/operations`);
    console.log(`Edge Add-ons: submitted ${manifest.version}`);
}

// AMO API v5: https://mozilla.github.io/addons-server/topics/api/addons.html
async function firefox(zip, manifest, zipPath) {
    const api = 'https://addons.mozilla.org/api/v5/addons';
    // a new JWT for each request, as one lasts at most five minutes
    function auth() {
        const now = Math.floor(Date.now() / 1000);
        const token = jwt(
            { alg: 'HS256', typ: 'JWT' },
            { iss: env('AMO_JWT_ISSUER'), jti: crypto.randomUUID(), iat: now, exp: now + 60 },
            (body) => crypto.createHmac('sha256', env('AMO_JWT_SECRET')).update(body).digest(),
        );
        return { Authorization: `JWT ${token}` };
    }

    const form = new FormData();
    form.set('channel', 'listed');
    form.set('upload', new Blob([zip], { type: 'application/zip' }), path.basename(zipPath));
    const { json: created } = await request('Uploading', `${api}/upload/`, { method: 'POST', headers: auth(), body: form });

    // AMO's linter runs after the upload
    const upload = await poll('Validating', async () => {
        const { json } = await request('Checking the upload', `${api}/upload/${created.uuid}/`, { headers: auth() });
        if (json.processed) return json;
    });
    if (!upload.valid) {
        const errors = (upload.validation?.messages ?? []).filter((m) => m.type === 'error');
        throw new Error(`Validation failed:\n${errors.map((m) => `  ${m.file ?? ''} ${m.message}`).join('\n') || JSON.stringify(upload.validation)}`);
    }
    if (upload.version !== manifest.version) throw new Error(`AMO read version ${upload.version}, not ${manifest.version}`);

    // the license and listing carry over from the previous version
    const addon = encodeURIComponent(manifest.browser_specific_settings.gecko.id);
    const { json: version } = await request('Submitting', `${api}/addon/${addon}/versions/`, {
        method: 'POST',
        headers: { ...auth(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ upload: upload.uuid }),
    });
    console.log(`Firefox Add-ons: submitted ${version.version}, ${version.file?.status ?? 'unknown status'}${version.edit_url ? `, ${version.edit_url}` : ''}`);
}

const STORES = { chrome, edge, firefox };
const [store, zipPath] = process.argv.slice(2);
if (!STORES[store] || !zipPath) {
    console.error(`Usage: node scripts/publish.mjs <${Object.keys(STORES).join('|')}> <zip>`);
    process.exit(1);
}

try {
    const zip = fs.readFileSync(zipPath);
    const manifest = JSON.parse(execFileSync('unzip', ['-p', zipPath, 'manifest.json'], { encoding: 'utf8' }));
    if (process.env.TAG && manifest.version !== process.env.TAG) {
        throw new Error(`${path.basename(zipPath)} is version ${manifest.version}, not ${process.env.TAG}`);
    }
    await STORES[store](zip, manifest, zipPath);
} catch (e) {
    console.error(`::error::${e.message}`);
    process.exit(1);
}
