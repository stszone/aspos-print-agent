import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { childEnv, listQueues, sendToQueue } from '../src/queue-printer.js';

const enabled = process.env.ASPOS_REAL_QUEUE === '1';
const realTest = enabled ? test : test.skip;

function powershell(command) {
    const encoded = Buffer.from(command, 'utf16le').toString('base64');
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { encoding: 'utf8', env: childEnv() });
    if (result.status !== 0) throw new Error(result.stderr || `PowerShell exit ${result.status}`);
    return result.stdout.trim();
}

// Windows has cmdlets to pause a job but none to pause a printer.
function printerMethod(method) {
    const code = powershell(`(Get-CimInstance Win32_Printer -Filter "Name='ASPOS Till 1'" | Invoke-CimMethod -MethodName ${method}).ReturnValue`);
    if (code !== '0') throw new Error(`${method} returned ${code}`);
}

async function waitForFile(file, bytes) {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
        if (fs.existsSync(file)) {
            let actual;
            try { actual = fs.readFileSync(file); }
            catch (err) {
                if (!['EBUSY', 'EACCES', 'EPERM'].includes(err.code)) throw err;
                await new Promise(resolve => setTimeout(resolve, 250));
                continue;
            }
            if (actual.length >= bytes.length) {
                expect(actual).toEqual(bytes);
                return;
            }
        }
        await new Promise(resolve => setTimeout(resolve, 250));
    }
    throw new Error(`Port file did not complete within 60 seconds: ${file}`);
}

realTest('real Windows queue proof (skipped unless ASPOS_REAL_QUEUE=1)', async () => {
    expect(process.platform).toBe('win32');
    const ports = [process.env.ASPOS_QUEUE_PORT_1, process.env.ASPOS_QUEUE_PORT_2, process.env.ASPOS_QUEUE_PORT_3];
    expect(ports.every(Boolean)).toBe(true);
    const names = ['ASPOS Till 1', 'طابعة الكاشير', '-Till $1'];
    const policy = powershell('Get-ExecutionPolicy -List | ConvertTo-Json -Compress');
    try {
        const queues = await listQueues();
        for (const name of names) expect(queues.some(queue => queue.name === name)).toBe(true);
        const bytes = Buffer.alloc(220_000);
        for (let i = 0; i < bytes.length; i++) bytes[i] = i % 256;
        for (let i = 0; i < names.length; i++) {
            const started = Date.now();
            await sendToQueue(names[i], bytes);
            process.stdout.write(`queue ${i + 1}: handed over in ${Date.now() - started} ms\n`);
            await waitForFile(ports[i], bytes);
        }
        const jobCounts = "@(@(Get-PrintJob -PrinterName 'ASPOS Till 1').Count; @(Get-PrintJob -PrinterName 'طابعة الكاشير').Count) -join ','";
        const drainDeadline = Date.now() + 60_000;
        while (powershell(jobCounts) !== '0,0') {
            if (Date.now() >= drainDeadline) throw new Error('Print queues did not drain within 60 seconds');
            await new Promise(resolve => setTimeout(resolve, 500));
        }
        let definite = false;
        await expect(sendToQueue('ASPOS queue does not exist', bytes, { onDefinite: () => { definite = true; } })).rejects.toThrow('queue_missing');
        expect(definite).toBe(true);
        expect(powershell(jobCounts)).toBe('0,0');
        for (const file of ports) expect(fs.readFileSync(file)).toEqual(bytes);

        printerMethod('Pause');
        try {
            expect((await listQueues()).find(queue => queue.name === names[0]).status).toBe('offline');
            definite = false;
            await expect(sendToQueue(names[0], bytes, { onDefinite: () => { definite = true; } })).rejects.toThrow('queue_offline');
            expect(definite).toBe(true);
            expect(Number(powershell("@(Get-PrintJob -PrinterName 'ASPOS Till 1').Count"))).toBe(0);
            expect(fs.readFileSync(ports[0])).toEqual(bytes);
        } finally {
            printerMethod('Resume');
        }
    } finally {
        expect(powershell('Get-ExecutionPolicy -List | ConvertTo-Json -Compress')).toBe(policy);
    }
}, 240_000);
