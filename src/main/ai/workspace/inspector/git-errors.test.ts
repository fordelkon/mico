import { expect, it } from 'vitest'
import { gitFailure } from './git-errors'

it.each([
  ['ENOENT', false, '', 'Git was not found'],
  ['EACCES', false, '', 'Access denied'],
  [128, false, 'fatal: detected dubious ownership in repository', 'Verify its ownership'],
  [128, false, 'fatal: Permission denied', 'Access denied'],
  [null, true, '', 'Git inspection timed out'],
  ['ERR_CHILD_PROCESS_STDIO_MAXBUFFER', true, '', 'Git output is too large']
] as const)(
  'user inspects changes when Git fails (%s, killed=%s, %s), then the panel reports %s without command output',
  (code, killed, stderr, reason) => {
    const error = gitFailure(code, stderr + ' private directory', killed)
    expect(error.message).toContain(reason)
    expect(error.message).not.toContain('private')
  }
)
