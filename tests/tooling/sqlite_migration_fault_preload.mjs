import { existsSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, join } from 'node:path'
import { fixtureCanaries } from './consumer_failure_canaries.ts'

const appRoot = process.cwd()
const packageRoot = join(appRoot, 'node_modules', '@kevinjohn', 'adonisjs-request-deduplication')

// Node options reach package-manager and compiler children too. Limit the injected fault to the
// actual installed consumer runtime, after the package has been installed in its disposable app.
if (
  basename(process.argv[1] ?? '') === 'test.ts' &&
  process.argv.includes('--diagnostic-exit-codes') &&
  process.env.DB_CLIENT === 'better-sqlite3' &&
  existsSync(join(packageRoot, 'package.json'))
) {
  const requireFromApp = createRequire(join(appRoot, 'package.json'))
  const Database = requireFromApp('better-sqlite3')
  const prepare = Database.prototype.prepare

  Database.prototype.prepare = function (sql, ...args) {
    if (typeof sql === 'string' && /create\s+table\s+["'`]?request_receipts\b/i.test(sql)) {
      console.log('INSTALLED_FIXTURE_STDOUT_CANARY', ...fixtureCanaries)
      console.error('INSTALLED_FIXTURE_STDERR_CANARY', ...fixtureCanaries)
      writeFileSync(process.env.FAULT_MARKER_PATH, 'sqlite-migration-fault-preload-v1')
      setInterval(() => {}, 1_000)
      const exitWatchdog = setTimeout(() => process.exit(97), 5_000)
      exitWatchdog.unref()
      throw new Error('injected installed SQLite migration fault')
    }
    return Reflect.apply(prepare, this, [sql, ...args])
  }
}
