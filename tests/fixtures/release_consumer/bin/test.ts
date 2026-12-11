import { assert } from '@japa/assert'
import { expectTypeOf } from '@japa/expect-type'
import { configure, processCLIArgs, run } from '@japa/runner'
import { getConsumerResult } from '../consumer.ts'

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
      if (runner.getSummary().aggregates.total > 0) return
      console.error('No fixture tests executed: check the --files, --tests and --groups filters')
      process.exitCode = 1
    },
  ],
})

await run()

if (peerResolution) {
  process.exitCode = process.exitCode ?? 0
} else {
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
