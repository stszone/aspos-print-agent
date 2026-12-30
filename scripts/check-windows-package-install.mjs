import { readFileSync } from 'node:fs';
const script = readFileSync('install/windows/install.ps1', 'utf8');
const expand = script.slice(script.indexOf('function Expand-AsposPackage'), script.indexOf('function Install-AsposPackageFiles'));
const install = script.slice(script.indexOf('function Install-AsposAgent'));
if (expand.indexOf('Get-FileHash') < 0 || expand.indexOf('Get-FileHash') > expand.indexOf('& $tar')) throw new Error('Package hash must be checked before extraction');
if (install.indexOf('Expand-AsposPackage -Archive') < 0 || install.indexOf('Expand-AsposPackage -Archive') > install.indexOf("Stop-Service -Name 'AsposAgent'")) throw new Error('Package verification must precede service stop');
