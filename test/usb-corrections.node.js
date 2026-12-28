import "./setup.js";
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JobBuffer } from '../src/buffer.js';
import { PrintHistory } from '../src/history.js';
import { createJobHandler } from '../src/job-handler.js';
import { processJob } from '../src/worker.js';
import { reportResult, queueRefreshInterval, refreshQueues } from '../src/backend.js';
import { sendToQueue } from '../src/queue-printer.js';
import logger from '../src/logger.js';

test('USB definite failure persists only its report, survives restart, and accepts a later same-id job or force', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usb-test-'));
    const oldFetch = global.fetch;
    let buffer = await JobBuffer.create(path.join(dir, 'buffer.db'));
    const history = await PrintHistory.create(path.join(dir, 'history.db'));
    let requests = 0;
    global.fetch = async () => { requests++; if (requests === 1) throw Error('offline'); return { ok: true, status: 200 }; };
    const job = { job_id: 'j', driver: 'agent_queue', payload_b64: 'eA==', connection_config: {} };
    let calls = 0;
    const worker = async (...args) => { calls++; return processJob(...args); };
    try {
        let handler = createJobHandler({ buffer, history, processJob: worker, reportResult });
        await handler.handle(job);
        assert.equal(buffer.pendingFailure('j'), 'queue_missing');
        buffer.close();
        buffer = await JobBuffer.create(path.join(dir, 'buffer.db'));
        handler = createJobHandler({ buffer, history, processJob: worker, reportResult });
        await handler.retryBuffered();
        assert.equal(calls, 1);
        assert.equal(requests, 2);
        assert.equal(buffer.activeCount(), 0);
        await handler.handle(job);
        assert.equal(calls, 2);
        await handler.handle(job, { force: true });
        assert.equal(calls, 3);
    } finally { global.fetch = oldFetch; buffer.close(); history.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('USB uncertain marker reports queue_uncertain and force still prints', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usb-uncertain-'));
    const buffer = await JobBuffer.create(path.join(dir, 'b'));
    const history = await PrintHistory.create(path.join(dir, 'h'));
    let prints = 0; const reports = [];
    const job = { job_id: 'u', driver: 'agent_queue' };
    const handler = createJobHandler({ buffer, history, processJob: async (_job, hooks) => { prints++; hooks.onHandover(); return false; }, reportResult: async (...args) => { reports.push(args); return true; } });
    try {
        await handler.handle(job);
        await handler.handle(job);
        assert.equal(prints, 1);
        assert.deepEqual(reports[0], ['u', 'fail', 'queue_uncertain']);
        await handler.handle(job, { force: true });
        assert.equal(prints, 2);
    } finally { buffer.close(); history.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('queue refresh interval follows startup and most recent USB activity boundaries', () => {
    const hour = 3600000, day = 24 * hour, start = 1000000;
    assert.equal(queueRefreshInterval(start + hour - 1, start, null), 60000);
    assert.equal(queueRefreshInterval(start + hour, start, null), 300000);
    assert.equal(queueRefreshInterval(start + day + hour - 1, start, start + hour), 60000);
    assert.equal(queueRefreshInterval(start + day + hour, start, start + hour), 300000);
});


test('Windows queue names beginning with a dash and special characters travel as data', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usb-env-'));
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    const oldPath = process.env.PATH, oldOutput = process.env.USB_TEST_OUTPUT;
    fs.writeFileSync(path.join(dir, 'powershell.exe'), '#!/bin/sh\nprintf "%s" "$ASPOS_QUEUE_NAME" > "$USB_TEST_OUTPUT"\ncat > "$USB_TEST_OUTPUT.bytes"\n', { mode: 0o755 });
    process.env.PATH = `${dir}:${oldPath}`; process.env.USB_TEST_OUTPUT = path.join(dir, 'output');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
        const name = '-طابعة "’ $`';
        await sendToQueue(name, Buffer.from('bytes'));
        assert.equal(fs.readFileSync(process.env.USB_TEST_OUTPUT, 'utf8'), name);
        assert.equal(fs.readFileSync(`${process.env.USB_TEST_OUTPUT}.bytes`, 'utf8'), Buffer.from('bytes').toString('base64'));
    } finally {
        Object.defineProperty(process, 'platform', platform); process.env.PATH = oldPath;
        if (oldOutput === undefined) delete process.env.USB_TEST_OUTPUT; else process.env.USB_TEST_OUTPUT = oldOutput;
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('listing failures log once until a successful listing resets the warning', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usb-list-'));
    const oldPath = process.env.PATH, oldFlag = process.env.USB_TEST_FLAG, oldNow = Date.now, oldWarn = logger.warn;
    const flag = path.join(dir, 'success');
    fs.writeFileSync(path.join(dir, 'lpstat'), '#!/bin/sh\n[ -f "$USB_TEST_FLAG" ] || exit 1\nexit 0\n', { mode: 0o755 });
    process.env.PATH = `${dir}:${oldPath}`; process.env.USB_TEST_FLAG = flag;
    let now = oldNow(), warnings = 0;
    Date.now = () => now;
    logger.warn = () => { warnings++; };
    const refresh = async () => { now += 60000; refreshQueues(); await new Promise(resolve => setTimeout(resolve, 100)); };
    try {
        await refresh(); await refresh(); assert.equal(warnings, 1);
        fs.writeFileSync(flag, ''); await refresh();
        fs.unlinkSync(flag); await refresh(); assert.equal(warnings, 2);
    } finally {
        Date.now = oldNow; logger.warn = oldWarn; process.env.PATH = oldPath;
        if (oldFlag === undefined) delete process.env.USB_TEST_FLAG; else process.env.USB_TEST_FLAG = oldFlag;
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('worker imports precede executable declarations', () => {
    const source = fs.readFileSync(new URL('../src/worker.js', import.meta.url), 'utf8');
    const firstDeclaration = source.search(/^const queueTails\b/m);
    const imports = [...source.matchAll(/^import\s/gm)];
    assert.ok(imports.length > 0);
    assert.ok(imports.every(match => match.index < firstDeclaration));
});

test('a failure report the server keeps refusing backs off and expires, so self-update is not blocked for ever', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usb-report-'));
    const buffer = await JobBuffer.create(path.join(dir, 'b'));
    const history = await PrintHistory.create(path.join(dir, 'h'));
    const realNow = Date.now; let clock = realNow(); let prints = 0; let reports = 0;
    Date.now = () => clock;
    const handler = createJobHandler({ buffer, history, reportResult: async () => { reports++; return undefined; },
        processJob: async (_job, hooks) => { prints++; hooks.onHandover(); hooks.onDefinite(); hooks.onFailure('queue_offline'); return false; } });
    try {
        await handler.handle({ job_id: 'r', driver: 'agent_queue' });
        await handler.retryBuffered();
        assert.equal(reports, 1);
        await handler.retryBuffered();
        assert.equal(reports, 1, 'the next report waits for its back-off');
        for (let i = 0; i < 40; i++) { clock += 6 * 60 * 1000; await handler.retryBuffered(); }
        assert.equal(handler.isBusy(), false);
        assert.equal(prints, 1);
        assert.ok(reports <= 31, `${reports} reports`);
    } finally { Date.now = realNow; buffer.close(); history.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
