import { jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JobBuffer } from '../src/buffer.js';
import { PrintHistory } from '../src/history.js';

let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-test-')); });
afterEach(() => { jest.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });

describe.each([['buffer', JobBuffer], ['history', PrintHistory]])('%s store', (name, Store) => {
    const file = () => path.join(dir, `${name}.db`);
    const add = store => name === 'buffer' ? store.enqueue({ job_id: 'one' }) : store.markPrinted('one');
    const has = store => name === 'buffer' ? store.activeCount() === 1 : store.wasPrinted('one');

    test('preserves healthy rows on reopen', async () => {
        let store = await Store.create(file());
        add(store);
        store.close();
        store = await Store.create(file());
        expect(has(store)).toBe(true);
        store.close();
    });

    test.each(['garbage', 'truncated'])('moves %s aside and starts empty', async kind => {
        let bytes = Buffer.from('not a database');
        if (kind === 'truncated') {
            const store = await Store.create(file());
            add(store);
            store.close();
            bytes = fs.readFileSync(file()).subarray(0, 100);
        }
        fs.writeFileSync(file(), bytes);
        const store = await Store.create(file());
        expect(has(store)).toBe(false);
        const aside = fs.readdirSync(dir).find(n => n.startsWith(`${name}.db.corrupt-`));
        expect(fs.readFileSync(path.join(dir, aside))).toEqual(bytes);
        store.close();
    });

    test('opens an empty file', async () => {
        fs.writeFileSync(file(), '');
        const store = await Store.create(file());
        expect(has(store)).toBe(false);
        store.close();
    });

    test('propagates read errors', async () => {
        const error = Object.assign(new Error('read failed'), { code: 'EACCES' });
        jest.spyOn(fs, 'readFileSync').mockImplementation(() => { throw error; });
        await expect(Store.create(file())).rejects.toBe(error);
    });

    test('failed temporary write leaves old file intact', async () => {
        const store = await Store.create(file());
        add(store);
        const old = fs.readFileSync(file());
        const write = fs.writeFileSync;
        jest.spyOn(fs, 'writeFileSync').mockImplementation((target, ...args) => {
            if (typeof target === 'number') throw new Error('interrupted');
            return write(target, ...args);
        });
        if (name === 'buffer') expect(() => store.enqueue({ job_id: 'two' })).toThrow('interrupted');
        else store.markPrinted('two');
        expect(fs.readFileSync(file())).toEqual(old);
        expect(fs.readdirSync(dir).filter(n => n.endsWith('.tmp'))).toHaveLength(0);
        jest.restoreAllMocks();
        store.close();
    });

    test('retains only the three newest corrupt files', async () => {
        for (let i = 0; i < 4; i++) {
            fs.writeFileSync(file(), `bad-${i}`);
            const store = await Store.create(file());
            store.close();
        }
        const files = fs.readdirSync(dir).filter(n => n.startsWith(`${name}.db.corrupt-`));
        expect(files).toHaveLength(3);
        expect(files.map(n => fs.readFileSync(path.join(dir, n), 'utf8'))).toEqual(expect.arrayContaining(['bad-1', 'bad-2', 'bad-3']));
    });
});
