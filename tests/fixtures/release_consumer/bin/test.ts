import { assert } from '@japa/assert'
import { expectTypeOf } from '@japa/expect-type'
import { configure, processCLIArgs, run } from '@japa/runner'

const peerResolution = process.argv.includes('--peer-resolution')
processCLIArgs(
  process.argv
    .slice(2)
    .filter(
      (argument) => argument !== '--diagnostic-exit-codes' && argument !== '--peer-resolution'
    )
)
configure({
  files: [peerResolution ? 'tests/peer_resolution.spec.ts' : 'tests/consumer.spec.ts'],
  exclude: ['node_modules/**', '.git/**'],
  plugins: [assert(), expectTypeOf()],
  teardown: [
    (runner) => {
      const { passed, failed, regression, skipped, todo } = runner.getSummary().aggregates
      const executed = passed + failed + regression
      if (executed === 0) {
        console.error('No fixture tests executed: check the --files, --tests and --groups filters')
        process.exitCode = 1
      }
      if (skipped > 0 || todo > 0) {
        console.error(`Unexpected test results: ${skipped} skipped, ${todo} todo`)
        process.exitCode = 1
      }
    },
  ],
})

await run()

if (!peerResolution) {
  const { getConsumerResult } = await import('../consumer.ts')
  const result = getConsumerResult()
  if (typeof result === 'number') {
    await Promise.all([
      new Promise<void>((resolve) => process.stdout.write('', () => resolve())),
      new Promise<void>((resolve) => process.stderr.write('', () => resolve())),
    ])
    process.exit(process.argv.includes('--diagnostic-exit-codes') ? result : 1)
  }

  if (process.exitCode === undefined || process.exitCode === 0) {
    if (result !== 'passed') {
      console.error('The installed consumer runtime check did not run to completion.')
      process.exitCode = 1
    } else if (process.env.DB_CLIENT === 'pg') {
      console.log('Packed consumer PostgreSQL migration and runtime checks passed.')
    } else {
      console.log('Packed consumer SQLite migration and runtime checks passed.')
    }
  }
}
