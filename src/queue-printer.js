import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StringDecoder } from 'node:string_decoder';

const script = fileURLToPath(new URL('./queue-printer.ps1', import.meta.url));
const TIMEOUT = 15_000;

function run(command, args, input) {
    return new Promise((resolve, reject) => {
        let child;
        try { child = spawn(command, args, { shell: false, windowsHide: true, env: { ...process.env, LC_ALL: 'C' } }); }
        catch (err) { reject(err); return; }
        let stdout = '';
        let stderr = '';
        const outDecoder = new StringDecoder('utf8');
        const errDecoder = new StringDecoder('utf8');
        let timedOut = false;
        const timer = setTimeout(() => { timedOut = true; child.kill(); reject(new Error('timeout')); }, TIMEOUT);
        child.stdout.on('data', data => { stdout += outDecoder.write(data); });
        child.stderr.on('data', data => { stderr += errDecoder.write(data); });
        child.on('error', err => { clearTimeout(timer); reject(err); });
        child.on('close', code => {
            clearTimeout(timer);
            stdout += outDecoder.end(); stderr += errDecoder.end();
            if (timedOut || code !== 0) reject(new Error(timedOut ? 'timeout' : stderr || `exit ${code}`));
            else resolve(stdout);
        });
        child.stdin.on('error', () => {});
        child.stdin.end(input);
    });
}

const psArgs = (...args) => ['-NoProfile', '-NonInteractive', '-File', script, ...args];

async function getQueues() {
    let queues;
    if (process.platform === 'win32') {
        const output = await run('powershell.exe', psArgs('-Mode', 'list'));
        queues = JSON.parse(output.replace(/^\uFEFF/, ''));
        if (!Array.isArray(queues)) queues = [queues];
    } else {
        let output;
        try { output = await run('lpstat', ['-p']); }
        catch (err) { if (err.code === 'ENOENT') return []; throw err; }
        let defaultName = '';
        try { defaultName = (await run('lpstat', ['-d'])).match(/: (.*)\s*$/)?.[1]?.trim() ?? ''; } catch (_) { /* no default */ }
        queues = output.split(/\r?\n/).map(line => {
            const match = line.match(/^printer (\S+) (.*)$/);
            if (!match) return null;
            return { name: match[1], status: /disabled|paused|offline/i.test(match[2]) ? 'offline' : /\bidle\b|\bprinting\b/i.test(match[2]) ? 'ready' : 'unknown', is_default: match[1] === defaultName };
        }).filter(Boolean);
    }
    return queues.filter(q => typeof q?.name === 'string' && q.name.length > 0 && q.name.length <= 200)
        .map(q => ({ name: q.name, status: ['ready', 'offline', 'unknown'].includes(q.status) ? q.status : 'unknown', is_default: q.is_default === true }));
}

export async function listQueues() {
    return (await getQueues()).slice(0, 50);
}

export async function sendToQueue(queue, bytes, { onHandover = () => {} } = {}) {
    let queues;
    try { queues = await getQueues(); } catch (_) { throw new Error('queue_refused'); }
    const found = queues.find(q => q.name === queue);
    if (!found) throw new Error('queue_missing');
    if (found.status === 'offline') throw new Error('queue_offline');
    let dir;
    try {
        if (process.platform === 'win32') {
            dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aspos-print-'));
            await run('powershell.exe', psArgs('-Mode', 'secure', '-Directory', dir));
            const file = path.join(dir, 'job.bin');
            await fs.writeFile(file, bytes, { mode: 0o600 });
            onHandover();
            await run('powershell.exe', psArgs('-Mode', 'print', '-Queue', queue, '-File', file));
        } else {
            onHandover();
            await run('lp', ['-d', queue, '-o', 'raw'], bytes);
        }
    } catch (_) { throw new Error('queue_refused'); }
    finally { if (dir) await fs.rm(dir, { recursive: true, force: true }); }
}
