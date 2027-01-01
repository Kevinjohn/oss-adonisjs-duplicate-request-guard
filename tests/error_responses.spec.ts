import { HttpContextFactory } from '@adonisjs/core/factories/http'
import { ExceptionHandler } from '@adonisjs/core/http'
import { test } from '@japa/runner'
import { errors } from '../index.ts'

test.group('Error responses', () => {
  test('{code} answers {status} with no-store and the errors body')
    .with([
      {
        error: new errors.E_DUPLICATE_REQUEST_CONFLICT(),
        code: 'E_DUPLICATE_REQUEST_CONFLICT',
        status: 409,
        message: 'Command identity already used',
      },
      {
        error: new errors.E_DUPLICATE_REQUEST_IN_PROGRESS(),
        code: 'E_DUPLICATE_REQUEST_IN_PROGRESS',
        status: 409,
        message: 'Command is in progress in this transaction',
      },
      {
        error: new errors.E_RECEIPT_RETRY(),
        code: 'E_RECEIPT_RETRY',
        status: 409,
        message: 'Receipt changed during reservation; retry the command with the same identity',
      },
      {
        error: new errors.E_INVALID_COMMAND_VALUE('Command id must be text'),
        code: 'E_INVALID_COMMAND_VALUE',
        status: 400,
        message: 'Command id must be text',
      },
    ])
    .run(async ({ assert }, { error, code, status, message }) => {
      const ctx = new HttpContextFactory().create()
      await new ExceptionHandler().handle(error, ctx)
      assert.equal(ctx.response.getStatus(), status)
      assert.equal(ctx.response.getHeader('cache-control'), 'no-store')
      assert.deepEqual(ctx.response.getBody(), { errors: [{ code, message }] })
    })

  test('translates through ctx.i18n with the English fallback', async ({ assert }) => {
    const seen: unknown[] = []
    const ctx = Object.assign(new HttpContextFactory().create(), {
      i18n: {
        t(...args: unknown[]) {
          seen.push(args)
          return 'Commande déjà utilisée.'
        },
      },
    })
    const error = new errors.E_DUPLICATE_REQUEST_CONFLICT()
    await error.handle(error, ctx)
    assert.deepEqual(seen, [
      ['errors.E_DUPLICATE_REQUEST_CONFLICT', {}, 'Command identity already used'],
    ])
    assert.deepEqual(ctx.response.getBody(), {
      errors: [{ code: 'E_DUPLICATE_REQUEST_CONFLICT', message: 'Commande déjà utilisée.' }],
    })
  })

  test('E_RECEIPT_RETRY keeps its code, status and message when a caller passes options', ({
    assert,
  }) => {
    const error = Reflect.construct(errors.E_RECEIPT_RETRY, [
      'another message',
      { code: 'E_OTHER', status: 200 },
    ]) as InstanceType<typeof errors.E_RECEIPT_RETRY>
    assert.equal(error.code, 'E_RECEIPT_RETRY')
    assert.equal(error.status, 409)
    assert.equal(error.message, errors.E_RECEIPT_RETRY.message)
  })

  test('leaves host and storage faults to the application exception handler', ({ assert }) => {
    for (const error of [
      new errors.E_INVALID_COMMAND_RESULT(),
      new errors.E_CONCURRENT_OPERATION(),
      new errors.E_RECEIPT_SCHEMA(),
      new errors.E_TRANSACTION_LOST(),
    ])
      assert.notProperty(error, 'handle', error.code)
  })
})
