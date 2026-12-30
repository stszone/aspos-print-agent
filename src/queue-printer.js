import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { StringDecoder } from 'node:string_decoder';

const script = fileURLToPath(new URL('./queue-printer.ps1', import.meta.url));
const LIST_TIMEOUT = 20_000;
const PRINT_TIMEOUT = 45_000;

// Started from PowerShell 7, the inherited module path makes Windows PowerShell 5.1 load
// modules it cannot run (no Get-Printer): without the variable it builds its own path.
export function childEnv(env = process.env) {
    const kept = Object.entries(env).filter(([name]) => name.toLowerCase() !== 'psmodulepath');
    return { ...Object.fromEntries(kept), LC_ALL: 'C' };
}

function run(command, args, input, timeout = LIST_TIMEOUT, extraEnv = {}) {
    return new Promise((resolve, reject) => {
        let child;
        try { child = spawn(command, args, { shell: false, windowsHide: true, env: { ...childEnv(), ...extraEnv } }); }
        catch (err) { reject(err); return; }
        let stdout = '';
        let stderr = '';
        const outDecoder = new StringDecoder('utf8');
        const errDecoder = new StringDecoder('utf8');
        const timer = setTimeout(() => {
            if (process.platform === 'win32' && child.pid) {
                try {
                    const killer = spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
                    killer.on('error', () => child.kill());
                } catch (_) { child.kill(); }
            } else child.kill();
            reject(Object.assign(new Error('timeout'), { timedOut: true }));
        }, timeout);
        child.stdout.on('data', data => { stdout += outDecoder.write(data); });
        child.stderr.on('data', data => { stderr += errDecoder.write(data); });
        child.on('error', err => { clearTimeout(timer); reject(err); });
        child.on('close', code => {
            clearTimeout(timer);
            stdout += outDecoder.end(); stderr += errDecoder.end();
            if (code !== 0) reject(Object.assign(new Error(stderr || `exit ${code}`), { exitCode: code, stderr: stderr.slice(0, 300) }));
            else resolve(stdout);
        });
        child.stdin.on('error', () => {});
        child.stdin.end(input);
    });
}

const psArgs = (...args) => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, ...args];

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

export async function sendToQueue(queue, bytes, { onHandover = () => {}, onDefinite = () => {} } = {}) {
    if (typeof queue !== 'string' || !queue) throw new Error('queue_missing');
    if (process.platform !== 'win32') {
        let queues;
        try { queues = await getQueues(); } catch (_) { throw new Error('queue_refused'); }
        const found = queues.find(q => q.name === queue);
        if (!found) throw new Error('queue_missing');
        if (found.status === 'offline') throw new Error('queue_offline');
    }
    onHandover();
    try {
        if (process.platform === 'win32') {
            await run('powershell.exe', psArgs('-Mode', 'print'), bytes.toString('base64'), PRINT_TIMEOUT, { ASPOS_QUEUE_NAME: queue });
        } else {
            await run('lp', ['-d', queue, '-o', 'raw'], bytes, PRINT_TIMEOUT);
        }
    } catch (err) {
        const reasons = { 3: 'queue_missing', 4: 'queue_offline', 6: 'queue_refused' };
        const reason = process.platform === 'win32' ? reasons[err.exitCode] : undefined;
        // The print command itself never started: nothing can have been handed over.
        const neverStarted = String(err.syscall ?? '').startsWith('spawn') || err.code === 'ENOENT';
        if (reason || neverStarted) onDefinite();
        throw Object.assign(new Error(reason || (neverStarted ? 'queue_refused' : 'queue_uncertain')), { stderr: err.stderr, exitCode: err.exitCode });
    }
}
