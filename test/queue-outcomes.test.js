import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { jest } from '@jest/globals';
import { JobBuffer } from '../src/buffer.js';
import { PrintHistory } from '../src/history.js';
import { createJobHandler } from '../src/job-handler.js';

const spawn = jest.fn();
const reportResult = jest.fn();
jest.unstable_mockModule('node:child_process', () => ({ spawn }));
jest.unstable_mockModule('../src/backend.js', () => ({ reportResult }));
const { processJob } = await import('../src/worker.js');
const original = Object.getOwnPropertyDescriptor(process, 'platform');
let dir; let buffer; let history;
beforeEach(async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-outcomes-'));
    buffer = await JobBuffer.create(path.join(dir, 'buffer.db'));
    history = await PrintHistory.create(path.join(dir, 'history.db'));
    spawn.mockReset(); reportResult.mockReset(); reportResult.mockResolvedValue(true);
});
afterEach(() => {
    Object.defineProperty(process, 'platform', original);
    buffer.close(); history.close(); fs.rmSync(dir, { recursive: true, force: true });
});

test.each([[3, 'queue_missing', true], [4, 'queue_offline', true], [6, 'queue_refused', true], [1, 'queue_uncertain', false]])('exit %i reports %s and definite=%s', async (code, reason, retryable) => {
    spawn.mockImplementation(() => {
        const child = new EventEmitter();
        child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
        process.nextTick(() => child.emit('close', code));
        return child;
    });
    const queued = { job_id: 'outcome', driver: 'agent_queue', connection_config: { queue: 'receipt' }, payload_b64: 'eA==' };
    const jobs = createJobHandler({ buffer, history, processJob, reportResult });
    await jobs.handle(queued);
    expect(reportResult).toHaveBeenCalledWith('outcome', 'fail', reason);
    expect(buffer.isUncertain('outcome')).toBe(!retryable);
    if (retryable) buffer._resetRetryForTest('outcome');
    await jobs.retryBuffered();
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(buffer.activeCount()).toBe(0);
});
