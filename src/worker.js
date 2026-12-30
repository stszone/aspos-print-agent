/**
 * Job worker — processes a single print job.
 *
 * Called both for live jobs (received from Reverb) and buffered retries.
 * Returns true on success, false on failure.
 */

import { sendToPrinter } from './printer.js';
import { sendToQueue } from './queue-printer.js';
import { reportResult } from './backend.js';
import logger from './logger.js';

const queueTails = new Map();
async function withQueue(queue, fn) {
    const previous = queueTails.get(queue) ?? Promise.resolve();
    const task = previous.catch(() => {}).then(fn);
    queueTails.set(queue, task);
    try { return await task; } finally { if (queueTails.get(queue) === task) queueTails.delete(queue); }
}

/**
 * @param {object} job - The PrintJobReady event data from Reverb
 * @param {{onPrinted?: (job: object) => void}} [hooks] onPrinted runs right after the
 *        printer accepted the bytes, BEFORE the (slow) result report, so a crash while
 *        reporting cannot cause a duplicate print after restart.
 * @returns {Promise<boolean>}
 */
export async function processJob(job, { onPrinted, onHandover, onDefinite, onFailure, onFailureReported } = {}) {
    const { job_id, printer_id, driver, connection, payload_b64 } = job;

    async function fail(reason) {
        if (driver === 'agent_queue') onFailure?.(reason);
        const delivered = await reportResult(job_id, 'fail', reason);
        if (driver === 'agent_queue' && delivered) onFailureReported?.();
    }

    logger.info('worker: processing job', { job_id, printer_id, driver });

    if (driver !== 'network_escpos' && driver !== 'agent_queue') {
        logger.warn('worker: unsupported driver — skipping', { job_id, driver });
        await reportResult(job_id, 'fail', `Unsupported driver: ${driver}`);
        return false;
    }

    if (driver === 'network_escpos' && (!connection?.host || !connection?.port)) {
        logger.error('worker: missing connection config', { job_id, connection });
        await reportResult(job_id, 'fail', 'Missing printer connection config');
        return false;
    }

    let bytes;
    try {
        if (!payload_b64 ||
            payload_b64.length % 4 !== 0 ||
            !/^[A-Za-z0-9+/]*={0,2}$/.test(payload_b64)) {
            throw new Error('invalid base64 format');
        }
        bytes = Buffer.from(payload_b64, 'base64');
        if (bytes.toString('base64') !== payload_b64) {
            throw new Error('base64 round-trip mismatch');
        }
    } catch (err) {
        logger.error('worker: invalid base64 payload', { job_id, err: err.message });
        await fail('Invalid base64 payload');
        return false;
    }

    try {
        if (driver === 'agent_queue') {
            const queue = job.connection_config?.queue;
            await withQueue(queue, () => sendToQueue(queue, bytes, { onHandover, onDefinite }));
        } else {
            await sendToPrinter(connection.host, connection.port, bytes);
        }
        try { onPrinted?.(job); } catch (err) { logger.warn('worker: onPrinted hook failed', { err: err.message }); }
        logger.info('worker: print sent successfully', { job_id, host: connection?.host, port: connection?.port });
        await reportResult(job_id, 'ok');
        return true;
    } catch (err) {
        logger.error('worker: print failed', { job_id, host: connection?.host, port: connection?.port, queue: job.connection_config?.queue, stderr: err.stderr, exitCode: err.exitCode, err: err.message });
        await fail(err.message);
        return false;
    }
}
