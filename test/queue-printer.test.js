import { jest } from '@jest/globals';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

const spawn = jest.fn();
jest.unstable_mockModule('node:child_process', () => ({ spawn }));
const { listQueues, sendToQueue } = await import('../src/queue-printer.js');

function childResult(output = '', code = 0, error = null) {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
    child.kill = jest.fn();
    process.nextTick(() => {
        if (error) child.emit('error', error);
        else { child.stdout.write(output); child.emit('close', code); }
    });
    return child;
}
beforeEach(() => spawn.mockReset());

test('no CUPS returns an empty list', async () => {
    spawn.mockImplementation(() => childResult('', 0, Object.assign(new Error('missing'), { code: 'ENOENT' })));
    await expect(listQueues()).resolves.toEqual([]);
});

test.each(['a b', 'quotes"x', 'q;touch', '$(whoami)', 'طابعة'])('queue %s goes as a single argument without shell', async queue => {
    // CUPS queue names cannot contain whitespace; use Windows JSON here by replacing platform temporarily.
    const original = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    spawn.mockImplementationOnce(() => childResult(JSON.stringify([{ name: queue, status: 'ready', is_default: false }])))
        .mockImplementationOnce(() => childResult())
        .mockImplementationOnce(() => childResult());
    try {
        await sendToQueue(queue, Buffer.from('bytes'));
        const [command, args, options] = spawn.mock.calls[2];
        expect(command).toBe('powershell.exe');
        expect(args[args.indexOf('-Queue') + 1]).toBe(queue);
        expect(options.shell).toBe(false);
        expect(args).toContain('-NonInteractive');
    } finally { Object.defineProperty(process, 'platform', original); }
});

test('missing and offline queues are refused before submission', async () => {
    spawn.mockImplementationOnce(() => childResult('printer other is idle.\n'))
        .mockImplementationOnce(() => childResult('', 1));
    await expect(sendToQueue('missing', Buffer.from('x'))).rejects.toThrow('queue_missing');
    expect(spawn).toHaveBeenCalledTimes(2);
    spawn.mockReset();
    spawn.mockImplementationOnce(() => childResult('printer receipt disabled since today\n'))
        .mockImplementationOnce(() => childResult('', 1));
    await expect(sendToQueue('receipt', Buffer.from('x'))).rejects.toThrow('queue_offline');
    expect(spawn).toHaveBeenCalledTimes(2);
});

test('lp receives raw bytes via stdin and a nonzero exit is refused', async () => {
    let submission;
    spawn.mockImplementationOnce(() => childResult('printer receipt is idle.\n'))
        .mockImplementationOnce(() => childResult('', 1))
        .mockImplementationOnce(() => { submission = childResult('', 1); return submission; });
    await expect(sendToQueue('receipt', Buffer.from('abc'))).rejects.toThrow('queue_refused');
    expect(spawn.mock.calls[2][1]).toEqual(['-d', 'receipt', '-o', 'raw']);
    expect(submission.stdin.read().toString()).toBe('abc');
});

test('a timed-out submission is killed and reported as refused', async () => {
    let child;
    spawn.mockImplementationOnce(() => childResult('printer receipt is idle.\n'))
        .mockImplementationOnce(() => childResult('', 1))
        .mockImplementationOnce(() => {
            jest.useFakeTimers();
            child = new EventEmitter();
            child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
            child.kill = jest.fn();
            return child;
        });
    try {
        let signal;
        const handed = new Promise(resolve => { signal = resolve; });
        const handover = jest.fn(signal);
        const result = sendToQueue('receipt', Buffer.from('x'), { onHandover: handover });
        const assertion = expect(result).rejects.toThrow('queue_refused');
        await handed;
        expect(handover).toHaveBeenCalledTimes(1);
        await jest.advanceTimersByTimeAsync(15_000);
        await assertion;
        expect(child.kill).toHaveBeenCalled();
    } finally { jest.useRealTimers(); }
});
