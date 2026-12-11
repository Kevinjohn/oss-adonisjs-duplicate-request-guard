// Shared by the packed consumer and its parent. Only these exit codes name an in-app check.
export const checkExitCodes = {
  'publish migration via configure': 20,
  'boot consumer application': 21,
  'run published migration': 22,
  'verify receipt replay': 23,
  'terminate consumer application': 24,
  'verify migration in PostgreSQL consumer schema': 25,
} as const
