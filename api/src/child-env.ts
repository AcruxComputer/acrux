// Supply only operating-system settings required to launch the local node binary.
export function nodeChildEnvironment(lab = false): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'TEMP', 'TMP', 'TMPDIR', 'LANG']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  env.ACRUX_BIND = '127.0.0.1'
  // The published development genesis registers the identities derived from this public fixture seed.
  if (lab) env.ACRUX_IDENTITY_SEED = '20261116'
  return env
}
