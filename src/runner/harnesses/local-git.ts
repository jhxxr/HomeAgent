/** Infrastructure Git calls must not execute user hooks or inherit redirected Git state. */
export function localGitArgs(args: string[]): string[] {
  return ['--no-pager', '-c', `core.hooksPath=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`,
    '-c', 'core.fsmonitor=false', '-c', 'core.pager=', '-c', 'diff.external=', ...args];
}
export function localGitEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.toUpperCase().startsWith('GIT_')) delete env[key];
  return { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_LITERAL_PATHSPECS: '1' };
}

/** Repository attributes can trigger arbitrary filter commands during checkout. */
export function localGitCheckoutOverrides(configKeys: string[]): string[] {
  return [...new Set(configKeys)].flatMap(key => {
    if (!/^filter\..+\.(?:clean|smudge|process|required)$/i.test(key) || /[\0\r\n=]/.test(key)) throw new Error('Unsafe Git filter configuration name');
    return ['-c', `${key}=${/\.required$/i.test(key) ? 'false' : ''}`];
  });
}
