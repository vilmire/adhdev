import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineConfig } from 'vitest/config'
import base from './vitest.responsive.config'
type Fixture = ReturnType<typeof import('../daemon-core/test/helpers/project-bootstrap-fixture').projectBootstrapFixture>
let fixture: Fixture | undefined
let startup: string | undefined
const previous = process.env.ADHDEV_CONFIG_DIR

function cleanup() {
    fixture?.close()
    fixture = undefined
    if (previous === undefined) delete process.env.ADHDEV_CONFIG_DIR
    else process.env.ADHDEV_CONFIG_DIR = previous
    if (startup) rmSync(startup, { recursive: true, force: true })
    startup = undefined
}
export default defineConfig({
    ...base,
    test: {
        ...base.test,
        include: ['test-browser/components/project-bootstrap.browser.test.tsx'],
        browser: {
            ...base.test?.browser,
            commands: {
                projectBootstrap: async (_context, action: string, args: Record<string, unknown> = {}) => {
                    if (action === 'init') {
                        startup = mkdtempSync(join(tmpdir(), 'project-bootstrap-browser-'))
                        process.env.ADHDEV_CONFIG_DIR = startup
                        try {
                            const { projectBootstrapFixture } = await import('../daemon-core/test/helpers/project-bootstrap-fixture')
                            fixture = projectBootstrapFixture()
                            return await fixture.tool('propose')
                        } catch (error) {
                            cleanup()
                            throw error
                        }
                    }
                    if (!fixture) throw new Error('Project bootstrap fixture is closed')
                    if (action === 'owner') return fixture.owner(args)
                    if (action === 'status') return fixture.tool('status')
                    if (action === 'reconnect') { fixture.reconnect(); return }
                    if (action === 'evidence') return fixture.evidence()
                    if (action === 'close') { cleanup(); return }
                    throw new Error('Unknown project bootstrap fixture action')
                },
            },
        },
    },
})
