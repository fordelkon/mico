// IPC serializes Error.message. Never expose command lines, paths or Git stderr.
export function gitFailure(
  code: string | number | null | undefined,
  stderr: string,
  timedOut = false
): Error {
  if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
    return new Error('Git output is too large. Open a smaller project folder and retry.')
  if (timedOut || code === 'ETIMEDOUT')
    return new Error('Git inspection timed out. Retry when the repository is less busy.')
  if (code === 'ENOENT')
    return new Error('Git was not found. Install Git or check PATH, then restart Mico.')
  if (/dubious ownership|unsafe repository/i.test(stderr))
    return new Error('Git refused this repository. Verify its ownership before retrying.')
  if (
    code === 'EACCES' ||
    code === 'EPERM' ||
    /permission denied|access is denied|operation not permitted/i.test(stderr)
  )
    return new Error('Access denied. Check permissions for Git and the project folder.')
  if (code === 'ENOEXEC' || code === 'EAGAIN' || code === 'EMFILE' || code === 'ENOMEM')
    return new Error('Git could not start. Check the Git installation and retry.')
  return new Error('Git could not inspect this workspace. Check the repository and retry.')
}
