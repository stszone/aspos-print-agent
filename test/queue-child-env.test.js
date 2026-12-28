import { childEnv } from '../src/queue-printer.js';

test('the inherited PowerShell module path never reaches the child, whatever its case', () => {
    const env = childEnv({ PATH: '/bin', PSModulePath: 'x', PSMODULEPATH: 'y' });
    expect(env).toEqual({ PATH: '/bin', LC_ALL: 'C' });
});
