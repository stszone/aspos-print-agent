import { jest } from '@jest/globals';
const listQueues = jest.fn();
jest.unstable_mockModule('../src/queue-printer.js', () => ({ listQueues }));
const { refreshQueues, reportHeartbeat } = await import('../src/backend.js');

test('heartbeat sends last list while a listing fails without waiting for it', async () => {
    const originalFetch = global.fetch;
    global.fetch = jest.fn(async () => ({ ok: true, status: 200 }));
    jest.useFakeTimers();
    try {
        listQueues.mockResolvedValueOnce([{ name: 'طابعة', status: 'ready', is_default: true }]);
        refreshQueues();
        await jest.advanceTimersByTimeAsync(0);
        listQueues.mockRejectedValueOnce(new Error('unavailable'));
        await jest.advanceTimersByTimeAsync(60_000);
        refreshQueues();
        await jest.advanceTimersByTimeAsync(0);
        await reportHeartbeat();
        const body = JSON.parse(global.fetch.mock.calls[0][1].body);
        expect(body.queues).toEqual([{ name: 'طابعة', status: 'ready', is_default: true }]);
        expect(body.capabilities).toEqual(['agent_queue']);
        await jest.advanceTimersByTimeAsync(0);
    } finally { jest.useRealTimers(); global.fetch = originalFetch; }
});
