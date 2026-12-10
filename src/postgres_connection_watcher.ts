import type { TransactionClientContract } from '@adonisjs/lucid/types/database'
import type { DriverConnection, KnexClient, KnexQuery } from './connection_watcher.ts'

type Lease = 'open' | 'unknown' | 'lost'
type Observation = {
  lease: Lease
  transactionId?: string
  savepoints: string[]
  failed?: boolean
  confirmOwner?: boolean
  confirmationInherited?: boolean
  lastQuery?: {
    sql: string
    commands: TransactionCommand[]
    hasEnd: boolean
    protocol?: { next: number; mayHaveEnded: boolean }
  }
}

type TransactionCommand = {
  kind: 'begin' | 'end' | 'rollback_to' | 'savepoint' | 'release'
  savepoint?: string
}

function responseCommandTags(response: unknown): string[] | undefined {
  const results = Array.isArray(response) ? response : [response]
  if (results.length === 0) return undefined
  const tags: string[] = []
  for (const result of results) {
    if (typeof result !== 'object' || result === null || !('command' in result)) return undefined
    const command = (result as { command?: unknown }).command
    if (typeof command !== 'string') return undefined
    tags.push(command.toUpperCase())
  }
  return tags
}

function commandTagMatches(kind: TransactionCommand['kind'], tag: string) {
  if (kind === 'begin') return tag === 'BEGIN'
  if (kind === 'savepoint') return tag === 'SAVEPOINT'
  if (kind === 'release') return tag === 'RELEASE'
  if (kind === 'rollback_to') return tag === 'ROLLBACK'
  return (
    tag === 'COMMIT' ||
    tag === 'ROLLBACK' ||
    tag === 'END' ||
    tag === 'PREPARE TRANSACTION' ||
    tag.startsWith('COMMIT ') ||
    tag.startsWith('ROLLBACK ')
  )
}

function isTransactionCommandTag(tag: string) {
  return (
    tag === 'BEGIN' ||
    tag === 'COMMIT' ||
    tag === 'ROLLBACK' ||
    tag === 'END' ||
    tag === 'SAVEPOINT' ||
    tag === 'RELEASE' ||
    tag === 'PREPARE TRANSACTION' ||
    tag.startsWith('COMMIT ') ||
    tag.startsWith('ROLLBACK ') ||
    tag.startsWith('PREPARE TRANSACTION ')
  )
}

/** Read transaction statements without treating comments or quoted SQL text as commands. */
export function transactionCommands(sql: string): TransactionCommand[] {
  const commands: TransactionCommand[] = []
  const tokens: Array<string | { identifier: string }> = []
  let index = 0
  let blockDepth = 0
  let dollarQuote = ''
  let parentheses = 0
  let atomicDepth = 0
  let caseDepth = 0
  let previousWord = ''
  const isRoutine = (token: (typeof tokens)[number] | undefined) =>
    token === 'function' || token === 'procedure'
  const finish = () => {
    const [first, second, third, fourth, fifth] = tokens
    const name = (token: (typeof tokens)[number] | undefined) =>
      typeof token === 'string' ? token : token?.identifier
    if (first === 'commit' || first === 'end' || first === 'abort') {
      commands.push({ kind: 'end' })
    } else if (first === 'rollback') {
      const target = name(
        second === 'to'
          ? third === 'savepoint'
            ? fourth
            : third
          : (second === 'work' || second === 'transaction') && third === 'to'
            ? fourth === 'savepoint'
              ? fifth
              : fourth
            : undefined
      )
      commands.push({ kind: target ? 'rollback_to' : 'end', savepoint: target })
    } else if (first === 'begin' || (first === 'start' && second === 'transaction')) {
      commands.push({ kind: 'begin' })
    } else if (first === 'prepare' && second === 'transaction') {
      commands.push({ kind: 'end' })
    } else if (first === 'savepoint') {
      commands.push({ kind: 'savepoint', savepoint: name(second) })
    } else if (first === 'release') {
      commands.push({ kind: 'release', savepoint: name(second === 'savepoint' ? third : second) })
    }
    tokens.length = 0
    parentheses = 0
    previousWord = ''
  }

  while (index < sql.length) {
    const character = sql[index]
    const next = sql[index + 1]
    if (dollarQuote) {
      if (sql.startsWith(dollarQuote, index)) {
        index += dollarQuote.length
        dollarQuote = ''
      } else index++
      continue
    }
    if (blockDepth > 0) {
      if (character === '/' && next === '*') {
        blockDepth++
        index += 2
      } else if (character === '*' && next === '/') {
        blockDepth--
        index += 2
      } else index++
      continue
    }
    if (character === '-' && next === '-') {
      index += 2
      while (index < sql.length && sql[index] !== '\n' && sql[index] !== '\r') index++
      continue
    }
    if (character === '/' && next === '*') {
      blockDepth = 1
      index += 2
      continue
    }
    if (character === '"') {
      previousWord = ''
      const start = index + 1
      index = start
      let identifier = ''
      while (index < sql.length) {
        if (sql[index] === '"') {
          if (sql[index + 1] === '"') {
            identifier += '"'
            index += 2
          } else {
            index++
            break
          }
        } else identifier += sql[index++]
      }
      if (
        tokens.length > 0 &&
        tokens.length < 5 &&
        (tokens[0] === 'rollback' || tokens[0] === 'savepoint' || tokens[0] === 'release')
      ) {
        tokens.push({ identifier })
      }
      continue
    }
    if (character === "'") {
      previousWord = ''
      const quote = character
      const escapedString =
        (/[Ee]/.test(sql[index - 1] ?? '') &&
          (index < 2 || !/[A-Za-z0-9_$]/.test(sql[index - 2]))) ||
        (sql[index - 1] === '&' &&
          /[Uu]/.test(sql[index - 2] ?? '') &&
          (index < 3 || !/[A-Za-z0-9_$]/.test(sql[index - 3])))
      index++
      while (index < sql.length) {
        if (sql[index] === quote) {
          if (sql[index + 1] === quote) index += 2
          else {
            index++
            break
          }
        } else if (escapedString && sql[index] === '\\' && sql[index + 1] !== undefined) {
          index += 2
        } else index++
      }
      continue
    }
    if (character === '$') {
      const match = sql
        .slice(index)
        .match(/^\$[A-Za-z_\u0080-\u{10FFFF}][A-Za-z_0-9\u0080-\u{10FFFF}]*\$|^\$\$/u)
      if (match) {
        previousWord = ''
        dollarQuote = match[0]
        index += dollarQuote.length
        continue
      }
    }
    if (character === ';') {
      if (atomicDepth === 0) finish()
      else previousWord = ''
      index++
      continue
    }
    const codePoint = String.fromCodePoint(sql.codePointAt(index)!)
    if (/[A-Za-z_]/.test(codePoint) || codePoint.codePointAt(0)! >= 0x80) {
      const start = index
      index += codePoint.length
      while (index < sql.length) {
        const nextCodePoint = String.fromCodePoint(sql.codePointAt(index)!)
        if (!/[A-Za-z_0-9$]/.test(nextCodePoint) && nextCodePoint.codePointAt(0)! < 0x80) break
        index += nextCodePoint.length
      }
      const routine =
        tokens[0] === 'create' &&
        (isRoutine(tokens[1]) ||
          (tokens[1] === 'or' && tokens[2] === 'replace' && isRoutine(tokens[3])))
      if (tokens.length < 5 || routine) {
        const word = sql.slice(start, index).toLowerCase()
        // A SQL-standard routine body is part of CREATE, with one backend completion tag.
        if (routine) {
          if (parentheses === 0 && previousWord === 'begin' && word === 'atomic') atomicDepth++
          else if (atomicDepth > 0) {
            if (word === 'case') caseDepth++
            else if (word === 'end') {
              if (caseDepth > 0) caseDepth--
              else atomicDepth--
            }
          }
          previousWord = word
        }
        if (tokens.length < 5) tokens.push(word)
      }
      continue
    }
    if (character === '(') parentheses++
    else if (character === ')') parentheses--
    if (previousWord && character.trim()) previousWord = ''
    index++
  }
  finish()
  return commands
}

function transactionStatus(connection: DriverConnection) {
  try {
    return connection.getTransactionStatus?.()
  } catch {
    return undefined
  }
}

/** PostgreSQL query events carry Knex's driver connection ID, including before the first bind. */
export class PostgresConnectionWatcher {
  #bindings = new WeakMap<DriverConnection, Observation>()
  #pools = new WeakMap<KnexClient, Map<string, DriverConnection>>()
  #observationsByPool = new WeakMap<KnexClient, Map<string, Observation>>()
  #watchedProtocols = new WeakSet<DriverConnection>()

  /**
   * Knex reports only the error when a batch fails. pg's protocol still reports completion for
   * preceding statements, including a transaction boundary that could have replaced the owner.
   */
  #watchProtocol(connection: DriverConnection) {
    if (!connection.connection || this.#watchedProtocols.has(connection)) return
    this.#watchedProtocols.add(connection)
    connection.connection.on('commandComplete', ({ text }) => {
      const observation = this.#bindings.get(connection)
      if (!observation || observation.lease === 'lost') return
      const pending = observation.lastQuery
      if (!pending?.protocol) return
      const tag = text.toUpperCase()
      if (!isTransactionCommandTag(tag)) return
      const command = pending.commands[pending.protocol.next]
      if (!command || !commandTagMatches(command.kind, tag)) {
        pending.protocol.mayHaveEnded = true
        // The backend can confirm a boundary the lexical scan omitted. Require proof
        // of ownership before any later guard callback or cleanup uses this connection.
        observation.confirmOwner = true
        observation.confirmationInherited = true
        observation.lease = 'unknown'
      } else {
        pending.protocol.next++
        if (command.kind === 'end') pending.protocol.mayHaveEnded = true
      }
    })
  }

  #canConfirmOpen(observation: Observation, connection: DriverConnection | undefined) {
    const status = transactionStatus(connection ?? ({} as DriverConnection))
    return (
      !observation.confirmOwner &&
      (status === 'T' || (status !== 'I' && status !== 'E' && Boolean(observation.transactionId)))
    )
  }

  #applyCommands(
    observation: Observation,
    connection: DriverConnection | undefined,
    commands: TransactionCommand[]
  ) {
    if (observation.lease === 'lost') return
    if (commands.some(({ kind }) => kind === 'end')) {
      observation.lease = 'lost'
      return
    }
    for (const command of commands) {
      if (command.kind === 'rollback_to') {
        // A successful rollback-to clears PostgreSQL's failed transaction state. The query
        // response is authoritative; a preceding query event may only be an optimistic hint.
        observation.failed = false
        const index = command.savepoint ? observation.savepoints.lastIndexOf(command.savepoint) : -1
        if (index >= 0 && index === observation.savepoints.length - 1) {
          observation.lease = this.#canConfirmOpen(observation, connection) ? 'open' : 'unknown'
        } else if (index >= 0) {
          const invalidatesGuard = observation.savepoints
            .slice(index + 1)
            .some((name) => name.startsWith('drg_'))
          observation.lease = invalidatesGuard
            ? 'unknown'
            : this.#canConfirmOpen(observation, connection)
              ? 'open'
              : 'unknown'
          observation.savepoints.length = index + 1
        } else {
          const canConfirmOpen =
            observation.savepoints.length === 0 && this.#canConfirmOpen(observation, connection)
          observation.lease = canConfirmOpen ? 'open' : 'unknown'
          observation.savepoints.length = 0
        }
      } else if (command.kind === 'release') {
        const index = command.savepoint ? observation.savepoints.lastIndexOf(command.savepoint) : -1
        if (index === observation.savepoints.length - 1 && index >= 0) {
          observation.savepoints.length = index
          observation.lease = this.#canConfirmOpen(observation, connection) ? 'open' : 'unknown'
        } else if (index >= 0) {
          const invalidatesGuard = observation.savepoints
            .slice(index)
            .some((name) => name.startsWith('drg_'))
          observation.savepoints.length = index
          observation.lease = invalidatesGuard
            ? 'unknown'
            : this.#canConfirmOpen(observation, connection)
              ? 'open'
              : 'unknown'
        } else {
          observation.lease =
            observation.savepoints.length === 0 && this.#canConfirmOpen(observation, connection)
              ? 'open'
              : 'unknown'
          observation.savepoints.length = 0
        }
      } else if (command.kind === 'savepoint') {
        if (command.savepoint) observation.savepoints.push(command.savepoint)
        observation.lease = this.#canConfirmOpen(observation, connection) ? 'open' : 'unknown'
      } else if (command.kind === 'begin') {
        observation.lease = this.#canConfirmOpen(observation, connection) ? 'open' : 'unknown'
      }
    }
  }

  watch(client: KnexClient) {
    if (this.#pools.has(client)) return
    const connections = new Map<string, DriverConnection>()
    const observations = new Map<string, Observation>()
    this.#pools.set(client, connections)
    this.#observationsByPool.set(client, observations)
    client.pool.on('acquireSuccess', (_id, connection) => {
      this.#bindings.delete(connection)
      this.#watchProtocol(connection)
      const observation = { lease: 'unknown' as const, savepoints: [] }
      observations.set(connection.__knexUid, observation)
      connections.set(connection.__knexUid, connection)
    })
    client.pool.on('release', (connection) => {
      connections.delete(connection.__knexUid)
      const observation = observations.get(connection.__knexUid)
      if (observation) observation.lease = 'lost'
      this.#bindings.set(connection, { lease: 'lost', savepoints: [] })
      observations.delete(connection.__knexUid)
    })

    const queryConnection = (query: KnexQuery) => connections.get(query.__knexUid)
    const observationFor = (query: KnexQuery) => {
      let observation = observations.get(query.__knexUid)
      if (!observation) {
        observation = { lease: 'unknown', savepoints: [] }
        observations.set(query.__knexUid, observation)
      }
      const connection = queryConnection(query)
      if (connection) this.#bindings.set(connection, observation)
      return { observation, connection }
    }

    client.on('query', (query) => {
      if (!query.__knexTxId) return
      const { observation, connection } = observationFor(query)
      if (observation.lease === 'lost') return
      // Lucid/Knex's own owner completion has no queryContext and ends this lease.
      if (!('queryContext' in query) && (query.sql === 'COMMIT;' || query.sql === 'ROLLBACK')) {
        observation.lease = 'lost'
        return
      }
      const commands = transactionCommands(query.sql)
      const hasEnd = commands.some(({ kind }) => kind === 'end')
      observation.lastQuery = {
        sql: query.sql,
        commands,
        hasEnd,
        protocol: connection?.connection ? { next: 0, mayHaveEnded: false } : undefined,
      }
      if (commands.length > 0) {
        if (hasEnd) {
          observation.confirmationInherited = observation.confirmOwner === true
          observation.confirmOwner = true
        }
        const status = transactionStatus(queryConnection(query) ?? ({} as DriverConnection))
        if (
          !('queryContext' in query) &&
          (status === 'T' ||
            ((status === undefined || status === null) && Boolean(observation.transactionId)))
        ) {
          // Knex sends nested transaction SAVEPOINT/RELEASE commands directly through the
          // driver and emits no query-response event for them. A query error will invalidate
          // this optimistic observation before control returns to the caller.
          this.#applyCommands(observation, queryConnection(query), commands)
        } else observation.lease = 'unknown'
      }
    })
    client.on('query-error', (error, query) => {
      if (!query.__knexTxId) return
      const { observation, connection } = observationFor(query)
      if (observation.lease === 'lost') return
      const code = (error as NodeJS.ErrnoException).code
      const status = transactionStatus(connection ?? ({} as DriverConnection))
      const pending = observation.lastQuery
      if (
        pending?.sql === query.sql &&
        pending.hasEnd &&
        pending.protocol?.mayHaveEnded === false
      ) {
        observation.confirmOwner = observation.confirmationInherited
        observation.confirmationInherited = false
      }
      if (code === '25P01' || status === 'I') {
        observation.lease = 'lost'
      } else {
        // pg may report the query error before ReadyForQuery delivers the new status.
        observation.lease = 'unknown'
        observation.failed = true
      }
    })
    client.on('query-response', (response, query) => {
      if (!query.__knexTxId) return
      const { observation, connection } = observationFor(query)
      const pending = observation.lastQuery
      const commands =
        pending?.sql === query.sql ? pending.commands : transactionCommands(query.sql)
      if (commands.length === 0) return
      const tags = responseCommandTags(response)
      if (!tags) return
      const executedCommands: TransactionCommand[] = []
      for (const tag of tags) {
        const next = commands[executedCommands.length]
        if (next && commandTagMatches(next.kind, tag)) executedCommands.push(next)
      }
      if (executedCommands.length > 0) {
        this.#applyCommands(observation, connection, executedCommands)
      } else if (
        observation.confirmOwner &&
        !observation.confirmationInherited &&
        !pending?.protocol?.mayHaveEnded &&
        tags.every((tag) => !isTransactionCommandTag(tag))
      ) {
        // A non-transaction command tag disproves lexical boundaries in constructs such as a
        // SQL-standard CREATE FUNCTION body. Keep the original owner only when the backend still
        // reports a transaction or this lease already has a server-issued XID.
        observation.confirmOwner = false
        observation.confirmationInherited = false
        observation.lease = this.#canConfirmOpen(observation, connection) ? 'open' : 'unknown'
      }
    })
  }

  bind(client: KnexClient, connection: DriverConnection) {
    const observations = this.#observationsByPool.get(client)!
    const observation = observations.get(connection.__knexUid) ?? {
      lease: 'unknown',
      savepoints: [],
    }
    observations.set(connection.__knexUid, observation)
    this.#pools.get(client)!.set(connection.__knexUid, connection)
    this.#bindings.set(connection, observation)
    this.#watchProtocol(connection)
  }

  async verifyTransaction(trx: TransactionClientContract, connection: DriverConnection) {
    let observation = this.#bindings.get(connection)
    if (!observation || observation.lease === 'lost') return false
    const status = transactionStatus(connection)
    if (status === 'I') {
      observation.lease = 'lost'
      return false
    }
    if (status === 'E' || observation.failed) return false
    if (observation.confirmOwner && !observation.transactionId) {
      observation.lease = 'lost'
      return false
    }
    if (observation.lease === 'open' && observation.transactionId) return true
    try {
      const { rows } = (await trx.rawQuery(
        'SELECT pg_catalog.pg_current_xact_id()::text AS transaction_id'
      )) as { rows: { transaction_id: string }[] }
      const transactionId = rows[0]?.transaction_id
      if (
        !transactionId ||
        (observation.transactionId && observation.transactionId !== transactionId)
      ) {
        observation.lease = 'lost'
        return false
      }
      observation.transactionId = transactionId
      observation.confirmOwner = false
      observation.confirmationInherited = false
      observation.lease = 'open'
      return true
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === '25P01') {
        observation.lease = 'lost'
        return false
      }
      if (code === '25P02') {
        observation.lease = 'unknown'
        observation.failed = true
        return false
      }
      throw error
    }
  }

  isOpen(connection: DriverConnection) {
    const status = transactionStatus(connection)
    const observation = this.#bindings.get(connection)
    return observation?.lease === 'open' && !observation.failed && status !== 'I' && status !== 'E'
  }

  isFailedTransaction(connection: DriverConnection) {
    const observation = this.#bindings.get(connection)
    return (
      observation?.lease !== 'lost' &&
      Boolean(observation?.failed || transactionStatus(connection) === 'E')
    )
  }

  isKnownFailedTransaction(connection: DriverConnection) {
    const observation = this.#bindings.get(connection)
    return (
      observation?.lease !== 'lost' &&
      !observation?.confirmOwner &&
      Boolean(observation?.failed || transactionStatus(connection) === 'E')
    )
  }

  isLost(connection: DriverConnection) {
    return this.#bindings.get(connection)?.lease === 'lost' || transactionStatus(connection) === 'I'
  }
}
