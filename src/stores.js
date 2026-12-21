// The directories in the Origin Private File System that panels download into, one each, and clearing out
// those of panels that have closed. For the panel's worker (see worker.js) and the background.
(function (global) {
    'use strict';

    const PREFIX = '_yt_dlp_OPFS_store';
    // A panel holds this file, next to its directory, open for as long as it lives, and an open file can't be
    // removed, which is how others tell. Not a Web Lock: Firefox only shows those to frames on the same site,
    // so a panel on one site looked closed from another's, and from the background.
    const HELD = '.held';
    // How long the files of a finished download stay. The browser reads them on its own time while it saves
    // them, without saying when it's done, but by then it has long started.
    const KEEP_FOR = 10 * 60_000;

    const newName = () => `${PREFIX}_${crypto.randomUUID()}`;

    let held; // for good, as letting go of it would close it

    /** Marks `name` as in use until this worker ends. Only a dedicated worker can. */
    async function claim(root, name) {
        for (let tries = 3; ; tries--) {
            try {
                const file = await root.getFileHandle(name + HELD, { create: true });
                held = await file.createSyncAccessHandle();
                return;
            } catch (e) {
                // removed by someone's cleanup before it was open
                if (tries <= 1) throw e;
            }
        }
    }

    async function inUse(root, name) {
        try {
            await root.removeEntry(name + HELD);
            return false;
        } catch (e) {
            if (e.name === 'NotFoundError') return false;
            return true; // NoModificationAllowedError: its panel has it open
        }
    }

    // whether the browser may still be saving something from it
    async function isRecent(root, name) {
        const dir = await root.getDirectoryHandle(name);
        for await (const handle of dir.values()) {
            if (handle.kind === 'file' && Date.now() - (await handle.getFile()).lastModified < KEEP_FOR) return true;
        }
        return false;
    }

    /** Removes the directories nothing needs any more, and returns how many are left. */
    async function removeStale(root) {
        const names = new Set();
        for await (const name of root.keys()) {
            if (name.startsWith(PREFIX)) names.add(name.endsWith(HELD) ? name.slice(0, -HELD.length) : name);
        }
        let left = 0;
        for (const name of names) {
            try {
                if (await inUse(root, name) || await isRecent(root, name)) left++;
                else await root.removeEntry(name, { recursive: true });
            } catch (e) {
                if (e.name === 'NotFoundError') continue; // gone already
                console.warn(`could not remove ${name}`, e);
                left++;
            }
        }
        return left;
    }

    global.Stores = { KEEP_FOR, newName, claim, removeStale };
})(self);
