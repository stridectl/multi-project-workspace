/** Pure CLI command specification data (MPW-CLI-SPECS-CORE-001). Zero host I/O. */

export const CLI_VERIFIED_AT = '2026-11-20'

export const CLI_COMMAND_SPECS = Object.freeze({
  agy: {
    bin: 'agy',
    helpArgs: ['--help'],
    requiredFlags: ['--print', '--model', '--conversation']
  },
  opencode: {
    bin: 'opencode',
    helpArgs: ['run', '--help'],
    requiredFlags: ['--standalone', '--session', '--model']
  },
  cline: {
    bin: 'cline',
    helpArgs: ['--help'],
    requiredFlags: ['--cwd', '--model', '--id', '--json']
  },
  vibe: {
    bin: 'vibe',
    helpArgs: ['--help'],
    requiredFlags: ['--workdir', '--prompt', '--resume', '--model', '--output']
  },
  hermes: {
    bin: 'hermes',
    helpArgs: ['--help'],
    requiredFlags: ['--oneshot', '--resume', '--provider', '--in']
  },
  kilo: {
    bin: 'kilo',
    helpArgs: ['run', '--help'],
    requiredFlags: ['--session', '--model', '--format']
  },
  copilot: {
    bin: 'copilot',
    helpArgs: ['--help'],
    requiredFlags: ['-p', '--model', '--resume']
  }
})
