import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { childEnv } from '../src/queue-printer.js';

const script = fileURLToPath(new URL('../src/queue-printer.ps1', import.meta.url)).replace(/'/g, "''");
const windowsTest = process.platform === 'win32' ? test : test.skip;

function runScript(mode, offline, queue = 'receipt', status = 'Normal', state = 0) {
    const command = `function Get-CimInstance { [pscustomobject]@{ Name='receipt'; WorkOffline=$${offline}; Default=$true; PrinterState=${state} } }; function Get-Printer { [pscustomobject]@{ Name='receipt'; PrinterStatus='${status}' } }; $env:ASPOS_QUEUE_NAME = '${queue}'; & '${script}' -Mode '${mode}'; exit $LASTEXITCODE`;
    return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command], { encoding: 'utf8', input: 'eA==', env: childEnv() });
}

windowsTest('Win32 WorkOffline makes a normal printer offline for listing and printing', () => {
    const listing = runScript('list', 'true');
    expect(listing.status).toBe(0);
    expect(JSON.parse(listing.stdout.replace(/^\uFEFF/, ''))).toEqual([{ name: 'receipt', status: 'offline', is_default: true }]);
    expect(runScript('print', 'true').status).toBe(4);
});

windowsTest('spaced statuses and the Win32 paused bit are offline', () => {
    expect(runScript('print', 'false', 'receipt', 'Paper Out').status).toBe(4);
    expect(runScript('print', 'false', 'receipt', 'Normal', 1).status).toBe(4);
});

windowsTest('a paused printer is offline and a missing queue is definite', () => {
    expect(runScript('print', 'false', 'receipt', 'Paused').status).toBe(4);
    expect(runScript('print', 'false', 'missing').status).toBe(3);
});
