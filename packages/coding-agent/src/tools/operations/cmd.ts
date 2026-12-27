// cmd caches the output code page at startup. Start a fresh shell after chcp,
// passing the command by delayed expansion so only the inner shell parses it.
function utf8CmdArgs(prepare = ''): string[] {
  return [
    '/d',
    '/v:on',
    '/s',
    '/c',
    `"${prepare}"!SystemRoot!\\System32\\chcp.com" 65001 >nul & "!ComSpec!" /d /v:off /s /c "set MICO_CMD=& !MICO_CMD!""`
  ]
}

export { utf8CmdArgs }
