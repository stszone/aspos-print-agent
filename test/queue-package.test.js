import fs from 'node:fs';

test('update package and clone installers include the spool script', () => {
    const build = fs.readFileSync('scripts/build-package.sh', 'utf8');
    expect(build).toContain('cp -r "$ROOT/src"');
    expect(build).toContain('$STAGE/src/queue-printer.ps1');
    for (const installer of ['install/windows/install.ps1', 'install/linux/install.sh', 'install/macos/install.sh', 'install/raspberry-pi/install.sh']) {
        expect(fs.readFileSync(installer, 'utf8')).toContain('git clone');
    }
    const script = fs.readFileSync('src/queue-printer.ps1', 'utf8');
    expect(script).toMatch(/while \(\$offset -lt \$bytes.Length\)/);
    expect(script).toMatch(/\$written -le 0/);
    expect(script).toContain('[RawSpool]::AbortPrinter');
});
