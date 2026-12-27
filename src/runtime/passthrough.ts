const NON_INTERACTIVE_COMMANDS = new Set([
  'agents',
  'app-server',
  'app',
  'apply',
  'archive',
  'cloud',
  'completion',
  'debug',
  'delete',
  'doctor',
  'exec',
  'exec-server',
  'features',
  'help',
  'login',
  'logout',
  'mcp',
  'mcp-server',
  'migrate-nfs-db',
  'migrate-rollouts',
  'plugin',
  'queue',
  'review',
  'remote-control',
  'sandbox',
  'unarchive',
  'update',
])

const OPTIONS_WITH_VALUES = new Set([
  '-C',
  '-a',
  '-c',
  '-i',
  '-m',
  '-p',
  '--add-dir',
  '--ask-for-approval',
  '--cd',
  '--config',
  '--disable',
  '--enable',
  '--env',
  '--image',
  '--local-provider',
  '--model',
  '--profile',
  '--remote',
  '--remote-auth-token-env',
  '--sandbox',
])

export function shouldBypassHud(args: string[]): boolean {
  if (args.some(argument => argument === '--version' || argument === '-V' || argument === '--help' || argument === '-h')) {
    return true
  }
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]
    if (argument === '--') {
      return false
    }
    if (OPTIONS_WITH_VALUES.has(argument)) {
      index += 1
      continue
    }
    if (argument.startsWith('-')) {
      continue
    }
    return NON_INTERACTIVE_COMMANDS.has(argument)
  }
  return false
}
