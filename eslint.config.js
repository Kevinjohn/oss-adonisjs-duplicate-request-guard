import { configPkg } from '@adonisjs/eslint-config'

export default [
  ...configPkg({
    // .claude/worktrees holds other checkouts of this repository (see .gitignore).
    ignores: [
      'build/**',
      'tmp/**',
      'tests/fixtures/**',
      'stubs/**',
      '.claude/**',
      'docs/.vitepress/cache/**',
      'docs/.vitepress/dist/**',
    ],
  }),
  {
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@adonisjs/core/config',
              importNames: ['configProvider'],
              message:
                "'@adonisjs/core/config' exports configProvider only from Core 7.5.1; the peer floor is 7.0.0, so import it from '@adonisjs/core'.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ['index.ts', 'configure.ts', 'src/**/*.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'ThrowStatement > NewExpression[callee.name=/^(Error|TypeError)$/]',
          message:
            'Throw a package error class, InvalidArgumentsException or RuntimeException at public seams.',
        },
      ],
    },
  },
]
