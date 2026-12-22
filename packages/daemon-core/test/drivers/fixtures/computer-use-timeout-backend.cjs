// Runs the macOS driver's error handling with a harmless child and synthetic pixels.
const { existsSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { create } = require(join(process.env.ADHDEV_DRIVER_PACKAGE_DIR, 'bin/backends/darwin.js'));
const { runProcess } = require(join(process.env.ADHDEV_DRIVER_PACKAGE_DIR, 'bin/run.js'));
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const runtimeDir = process.env.ADHDEV_DRIVER_STATE_DIR;
writeFileSync(join(runtimeDir, 'fixture-pid'), String(process.pid));
let calls = 0;
const { screenInfo } = create({
    async runProcess(file) {
        if (file !== 'osascript') throw new Error('Unexpected fixture operation');
        const result = await runProcess(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { timeoutMs: 50 });
        if (!result.timedOut || (process.platform !== 'win32' && result.signal !== 'SIGKILL')) {
            throw new Error('The fixture helper did not time out and exit');
        }
        if (++calls === 2) {
            const finish = join(runtimeDir, 'finish-helper');
            for (let i = 0; i < 250 && !existsSync(finish); i++) await sleep(20);
            if (!existsSync(finish)) throw new Error('The fixture did not release the helper result');
        }
        return result;
    },
});

module.exports = { screenInfo, async screenshot() { return { png, width: 1, height: 1 }; } };
