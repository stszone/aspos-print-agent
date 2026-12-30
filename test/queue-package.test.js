import fs from 'node:fs';

test('update package and clone installers include the spool script', () => {
    const build = fs.readFileSync('scripts/build-package.sh', 'utf8');
    expect(build).toContain('cp -r "$ROOT/src"');
    expect(build).toContain('$STAGE/src/queue-printer.ps1');
    for (const installer of ['install/linux/install.sh', 'install/macos/install.sh', 'install/raspberry-pi/install.sh']) {
        expect(fs.readFileSync(installer, 'utf8')).toContain('git clone');
    }
    expect(fs.readFileSync('install/windows/install.ps1', 'utf8')).toContain('Expand-AsposPackage -Archive');
    const script = fs.readFileSync('src/queue-printer.ps1', 'utf8');
    expect(script).toMatch(/while \(\$offset -lt \$bytes.Length\)/);
    expect(script).toMatch(/\$written -le 0/);
    expect(script).toContain('$RawSpool::AbortPrinter');
    // Add-Type needs a working C# compiler on the cashier's computer.
    expect(script).not.toMatch(/^\s*Add-Type/m);
});
