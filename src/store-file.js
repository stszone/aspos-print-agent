import fs from 'node:fs';
import path from 'node:path';
import logger from './logger.js';

// Read errors are deliberately outside the database recovery path.
export function openStore(SQL, dbPath, Store) {
    let stored;
    try {
        stored = fs.readFileSync(dbPath);
    } catch (err) {
        if (err.code !== 'ENOENT') throw err;
    }

    let db;
    try {
        db = new SQL.Database(stored?.length ? stored : undefined);
        const result = db.exec('PRAGMA quick_check');
        if (result.length !== 1 || result[0].values.length !== 1 || result[0].values[0][0] !== 'ok') {
            throw new Error('PRAGMA quick_check failed');
        }
        const store = new Store(db, dbPath);
        store._migrate();
        return store;
    } catch (err) {
        if (db) db.close();
        if (!stored) throw err;
        logger.error(`corrupt database: ${dbPath}`, { err: err.message });
        const prefix = `${path.basename(dbPath)}.corrupt-`;
        const dir = path.dirname(dbPath);
        let stamp = Date.now();
        let aside;
        do {
            aside = path.join(dir, `${prefix}${stamp++}`);
        } while (fs.existsSync(aside));
        fs.renameSync(dbPath, aside);
        const files = fs.readdirSync(dir).filter(name => name.startsWith(prefix))
            .sort((a, b) => Number(b.slice(prefix.length)) - Number(a.slice(prefix.length)));
        for (const file of files.slice(3)) fs.unlinkSync(path.join(dir, file));
        db = new SQL.Database();
        const store = new Store(db, dbPath);
        store._migrate();
        return store;
    }
}

export function writeStore(dbPath, data) {
    const temp = `${dbPath}.${process.pid}-${Math.random().toString(36).slice(2)}.tmp`;
    let fd;
    try {
        fd = fs.openSync(temp, 'wx');
        fs.writeFileSync(fd, data);
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fd = undefined;
        for (let attempt = 0; ; attempt++) {
            try {
                fs.renameSync(temp, dbPath);
                break;
            } catch (err) {
                if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
                if (attempt === 3) {
                    fs.writeFileSync(dbPath, data);
                    break;
                }
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
            }
        }
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
        // Best effort: a leftover temp file (e.g. held by a virus scanner) must not fail a write that succeeded.
        try { fs.unlinkSync(temp); } catch { /* already renamed, or still held */ }
    }
}
