import { JobBuffer } from '../src/buffer.js';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';

function tmpDb() {
    return path.join(os.tmpdir(), `test-buffer-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
}

describe('JobBuffer', () => {
    let buf;
    let dbPath;

    beforeEach(async () => {
        dbPath = tmpDb();
        buf = await JobBuffer.create(dbPath);
    });

    afterEach(() => {
        buf.close();
        fs.rmSync(dbPath, { force: true });
    });

    const job = () => ({ job_id: 'abc-123', payload_b64: 'AABB', driver: 'network_escpos' });

    test('prunes old terminal uncertain markers but keeps buffered ones across restart', async () => {
        buf.enqueue(job());
        buf.markUncertain('abc-123');
        buf.markUncertain('terminal');
        buf.db.run('UPDATE uncertain_jobs SET marked_at = 1');
        buf._persist();
        buf.close();
        buf = await JobBuffer.create(dbPath);
        expect(buf.isUncertain('abc-123')).toBe(true);
        expect(buf.isUncertain('terminal')).toBe(false);
        buf.remove('abc-123');
        expect(buf.isUncertain('abc-123')).toBe(true);
    });

    test('caps terminal uncertain markers and retains buffered markers', () => {
        buf.enqueue(job());
        buf.markUncertain('abc-123');
        const now = Date.now();
        for (let i = 0; i < 5001; i++) {
            buf.db.run('INSERT INTO uncertain_jobs (job_id, marked_at) VALUES (?, ?)', [`terminal-${i}`, now + i]);
        }
        buf.markUncertain('latest');
        expect(buf._get('SELECT COUNT(*) AS n FROM uncertain_jobs').n).toBe(5001);
        expect(buf.isUncertain('abc-123')).toBe(true);
        expect(buf.isUncertain('terminal-0')).toBe(false);
    });

    test('migrates existing uncertain records without immediately expiring them', async () => {
        buf.db.run('DROP TABLE uncertain_jobs');
        buf.db.run('CREATE TABLE uncertain_jobs (job_id TEXT PRIMARY KEY)');
        buf.db.run("INSERT INTO uncertain_jobs VALUES ('legacy')");
        buf._persist();
        buf.close();
        buf = await JobBuffer.create(dbPath);
        expect(buf.isUncertain('legacy')).toBe(true);
    });

    test('enqueue persists job', () => {
        buf.enqueue(job());
        const due = buf.dueJobs();
        expect(due).toHaveLength(1);
        expect(due[0].job_id).toBe('abc-123');
    });

    test('enqueue is idempotent', () => {
        buf.enqueue(job());
        buf.enqueue(job());
        expect(buf.dueJobs()).toHaveLength(1);
    });

    test('remove deletes job', () => {
        buf.enqueue(job());
        buf.remove('abc-123');
        expect(buf.dueJobs()).toHaveLength(0);
    });

    test('recordFailure increments attempt count', () => {
        buf.enqueue(job());
        buf.recordFailure('abc-123');
        // After first failure backoff is 2^1 * 1000 = 2 s — not immediately due
        expect(buf.dueJobs()).toHaveLength(0);
    });

    test('job becomes abandoned after MAX_ATTEMPTS', () => {
        buf.enqueue(job());
        for (let i = 0; i < 30; i++) buf.recordFailure('abc-123');
        expect(buf.abandonedJobs()).toHaveLength(1);
        expect(buf.dueJobs()).toHaveLength(0);
    });

    test('removeAbandoned cleans abandoned job', () => {
        buf.enqueue(job());
        for (let i = 0; i < 30; i++) buf.recordFailure('abc-123');
        buf.removeAbandoned('abc-123');
        expect(buf.abandonedJobs()).toHaveLength(0);
    });

    test('job becomes abandoned after TTL exceeded', () => {
        buf.enqueue(job());
        const old = Date.now() - 25 * 60 * 60 * 1000; // 25 h ago
        buf.db.run('UPDATE jobs SET received_at = ? WHERE job_id = ?', [old, 'abc-123']);
        buf.recordFailure('abc-123');
        expect(buf.abandonedJobs()).toHaveLength(1);
    });

    test('1000 writes all persist after close and reopen', async () => {
        const jobs = Array.from({ length: 1000 }, (_, i) => ({
            job_id:      `persist-${i}`,
            payload_b64: 'AABB',
            driver:      'network_escpos',
        }));

        for (const j of jobs) buf.enqueue(j);
        buf.close();

        const buf2 = await JobBuffer.create(dbPath);
        // All 1000 enqueued with next_retry_at = 0 (initial insert) → all due
        const due = buf2.dueJobs();
        expect(due).toHaveLength(1000);
        const ids = new Set(due.map(j => j.job_id));
        expect(ids.size).toBe(1000);
        buf2.close();
    });
});
