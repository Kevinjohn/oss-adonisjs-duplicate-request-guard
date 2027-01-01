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
        message: 'A matching command is still pending',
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
      const i18n = {
        t: (key: string, data: object, fallback: string) =>
          [key, JSON.stringify(data), fallback].join('|'),
      }
      const expected = [
        { extra: {}, text: message },
        { extra: { i18n }, text: `errors.${code}|{}|${message}` },
      ]
      for (const { extra, text } of expected) {
        const ctx = Object.assign(new HttpContextFactory().create(), extra)
        ctx.request.request.headers.accept = 'text/html'
        ctx.response.type('html').header('Cache-Control', 'public')
        await new ExceptionHandler().handle(error, ctx)
        assert.equal(ctx.response.getStatus(), status)
        assert.equal(ctx.response.getHeader('cache-control'), 'no-store')
        assert.equal(ctx.response.getHeader('content-type'), 'application/json; charset=utf-8')
        assert.deepEqual(ctx.response.getBody(), { errors: [{ code, message: text }] })
      }
    })

  test('E_RECEIPT_RETRY keeps its code, status and cause when a caller passes options', ({
    assert,
  }) => {
    const cause = new Error('arbitration')
    const options = { cause, code: 'E_OTHER', status: 200 }
    const error = new errors.E_RECEIPT_RETRY(undefined, options)
    assert.equal(error.code, 'E_RECEIPT_RETRY')
    assert.equal(error.status, 409)
    assert.equal(error.message, errors.E_RECEIPT_RETRY.message)
    assert.strictEqual(error.cause, cause)
  })

  test('leaves host and storage faults to the application exception handler', ({ assert }) => {
    for (const [code, ErrorType] of Object.entries(errors)) {
      if (!code.startsWith('E_') || ErrorType.status !== 500) continue
      assert.notProperty(new ErrorType(), 'handle', code)
    }
  })
})
