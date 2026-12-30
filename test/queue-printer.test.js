import { jest } from '@jest/globals';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

const spawn = jest.fn();
jest.unstable_mockModule('node:child_process', () => ({ spawn }));
const { listQueues, sendToQueue } = await import('../src/queue-printer.js');

function childResult(output = '', code = 0, error = null) {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
    child.kill = jest.fn(); child.pid = 123;
    process.nextTick(() => {
        if (error) child.emit('error', error);
        else { child.stdout.write(output); child.emit('close', code); }
    });
    return child;
}
const original = Object.getOwnPropertyDescriptor(process, 'platform');
beforeEach(() => spawn.mockReset());
afterEach(() => { Object.defineProperty(process, 'platform', original); jest.useRealTimers(); });
const windows = () => Object.defineProperty(process, 'platform', { value: 'win32' });

test.each([undefined, null, '', 42])('invalid queue %s is missing before handover', async queue => {
    windows();
    spawn.mockImplementation(() => childResult());
    const onHandover = jest.fn();
    await expect(sendToQueue(queue, Buffer.from('x'), { onHandover })).rejects.toThrow('queue_missing');
    expect(onHandover).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
});

test('no CUPS returns an empty list', async () => {
    spawn.mockImplementation(() => childResult('', 0, Object.assign(new Error('missing'), { code: 'ENOENT' })));
    await expect(listQueues()).resolves.toEqual([]);
});

test.each(['a b', 'quotes"x', 'q;touch', '$(whoami)', 'طابعة', '-receipt', 'a`$b'])('Windows queue %s is passed through the environment and bytes go to stdin', async queue => {
    windows();
    let child;
    spawn.mockImplementation(() => { child = childResult(); return child; });
    const handover = jest.fn();
    await sendToQueue(queue, Buffer.from('bytes'), { onHandover: handover });
    expect(spawn).toHaveBeenCalledTimes(1);
    const [command, args, options] = spawn.mock.calls[0];
    expect(command).toBe('powershell.exe');
    expect(args).toEqual(['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', fileURLToPath(new URL('../src/queue-printer.ps1', import.meta.url)), '-Mode', 'print']);
    expect(options.env.ASPOS_QUEUE_NAME).toBe(queue);
    expect(options.shell).toBe(false);
    expect(child.stdin.read().toString()).toBe(Buffer.from('bytes').toString('base64'));
    expect(handover).toHaveBeenCalledTimes(1);
});

test.each([[3, 'queue_missing', true], [4, 'queue_offline', true], [6, 'queue_refused', true], [1, 'queue_uncertain', false]])('Windows exit %i maps to %s, definite=%s', async (code, reason, definite) => {
    windows();
    spawn.mockImplementation(() => childResult('misleading text', code));
    const onDefinite = jest.fn();
    await expect(sendToQueue('receipt', Buffer.from('x'), { onDefinite })).rejects.toThrow(reason);
    expect(onDefinite).toHaveBeenCalledTimes(definite ? 1 : 0);
});

test('missing and offline CUPS queues are refused before submission', async () => {
    spawn.mockImplementationOnce(() => childResult('printer other is idle.\n')).mockImplementationOnce(() => childResult('', 1));
    await expect(sendToQueue('missing', Buffer.from('x'))).rejects.toThrow('queue_missing');
    spawn.mockReset();
    spawn.mockImplementationOnce(() => childResult('printer receipt disabled since today\n')).mockImplementationOnce(() => childResult('', 1));
    await expect(sendToQueue('receipt', Buffer.from('x'))).rejects.toThrow('queue_offline');
    expect(spawn).toHaveBeenCalledTimes(2);
});

test.each([['ENOENT', true], ['EACCES', true], [null, false]])('lp failure %s has definite=%s', async (code, definite) => {
    let child;
    spawn.mockImplementationOnce(() => childResult('printer receipt is idle.\n'))
        .mockImplementationOnce(() => childResult('', 1))
        .mockImplementationOnce(() => { child = childResult('', 1, code && Object.assign(new Error('failure'), { code, syscall: 'spawn lp' })); return child; });
    const onDefinite = jest.fn();
    await expect(sendToQueue('receipt', Buffer.from('abc'), { onDefinite })).rejects.toThrow(definite ? 'queue_refused' : 'queue_uncertain');
    expect(spawn.mock.calls[2][1]).toEqual(['-d', 'receipt', '-o', 'raw']);
    expect(child.stdin.read().toString()).toBe('abc');
    expect(onDefinite).toHaveBeenCalledTimes(definite ? 1 : 0);
});

test('Windows timeout kills the process tree after 45 seconds and stays uncertain', async () => {
    windows(); jest.useFakeTimers();
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough(); child.kill = jest.fn(); child.pid = 123;
    const killer = new EventEmitter();
    spawn.mockReturnValueOnce(child).mockReturnValueOnce(killer);
    const onDefinite = jest.fn();
    const result = sendToQueue('q', Buffer.from('x'), { onDefinite });
    const assertion = expect(result).rejects.toThrow('queue_uncertain');
    await jest.advanceTimersByTimeAsync(44_999);
    expect(spawn).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    await assertion;
    expect(spawn.mock.calls[1][0]).toBe('taskkill.exe');
    expect(spawn.mock.calls[1][1]).toEqual(['/pid', '123', '/t', '/f']);
    expect(onDefinite).not.toHaveBeenCalled();
});

test('listing times out after 20 seconds', async () => {
    jest.useFakeTimers();
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough(); child.kill = jest.fn();
    spawn.mockReturnValue(child);
    const result = listQueues();
    const assertion = expect(result).rejects.toThrow('timeout');
    await jest.advanceTimersByTimeAsync(19_999);
    expect(child.kill).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    await assertion;
    expect(child.kill).toHaveBeenCalled();
});

test('Windows refusal retains bounded stderr and exit code without changing the reported reason', async () => {
    windows();
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough(); child.kill = jest.fn();
    spawn.mockReturnValue(child);
    const result = sendToQueue('receipt', Buffer.from('x'));
    child.stderr.write('Windows error 5: ' + 'x'.repeat(400));
    child.emit('close', 6);
    await expect(result).rejects.toMatchObject({ message: 'queue_refused', stderr: ('Windows error 5: ' + 'x'.repeat(400)).slice(0, 300), exitCode: 6 });
});
