import { jest } from '@jest/globals';
const sendToQueue = jest.fn();
const sendToPrinter = jest.fn();
const reportResult = jest.fn();
jest.unstable_mockModule('../src/queue-printer.js', () => ({ sendToQueue }));
jest.unstable_mockModule('../src/printer.js', () => ({ sendToPrinter }));
jest.unstable_mockModule('../src/backend.js', () => ({ reportResult }));
const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
jest.unstable_mockModule('../src/logger.js', () => ({ default: logger }));
const { processJob } = await import('../src/worker.js');
const job = (id, queue = 'q') => ({ job_id: id, driver: 'agent_queue', connection_config: { queue }, payload_b64: 'eA==' });
beforeEach(() => { sendToQueue.mockReset(); sendToPrinter.mockReset(); reportResult.mockReset(); });

test('selects queue by driver and preserves network driver', async () => {
    await processJob(job('q'));
    expect(sendToQueue).toHaveBeenCalledWith('q', Buffer.from('x'), expect.any(Object));
    await processJob({ ...job('n'), driver: 'network_escpos', connection: { host: 'host', port: 9100 } });
    expect(sendToPrinter).toHaveBeenCalledWith('host', 9100, Buffer.from('x'));
});

test('serializes jobs per queue without blocking network printers or other queues', async () => {
    let release;
    sendToQueue.mockImplementationOnce(() => new Promise(resolve => { release = resolve; })).mockResolvedValue();
    const first = processJob(job('a'));
    await Promise.resolve();
    const second = processJob(job('b'));
    await processJob(job('c', 'other'));
    await processJob({ ...job('n'), driver: 'network_escpos', connection: { host: 'host', port: 9100 } });
    expect(sendToQueue).toHaveBeenCalledTimes(2);
    expect(sendToPrinter).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([first, second]);
    expect(sendToQueue).toHaveBeenCalledTimes(3);
});


test('logs queue failure details while reporting the unchanged reason', async () => {
    sendToQueue.mockRejectedValueOnce(Object.assign(new Error('queue_refused'), { stderr: 'Win32 error 5', exitCode: 6 }));
    await processJob(job('failure', 'receipt'));
    expect(logger.error).toHaveBeenCalledWith('worker: print failed', expect.objectContaining({ queue: 'receipt', err: 'queue_refused', stderr: 'Win32 error 5', exitCode: 6 }));
    expect(reportResult).toHaveBeenCalledWith('failure', 'fail', 'queue_refused');
});
