import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

// Runs scripts from src/ as the browser does, as plain scripts sharing one global scope, which here is the
// test file's own: `node --test` gives each file its own process.
export function load(...files) {
    globalThis.self ??= globalThis;
    for (const file of files) {
        const full = path.join(import.meta.dirname, '../src', file);
        vm.runInThisContext(fs.readFileSync(full, 'utf8'), { filename: full });
    }
}

// what a chrome.* event is to the scripts that listen to it
export const event = () => ({ addListener() {}, removeListener() {} });
