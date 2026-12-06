import { constants } from 'node:fs';
import { access, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { HarnessModel } from '../../shared/protocol-v2.js';
import { probeHarnessVersion, queryHarness } from './harness-process.js';
import { thinkingLevels, type HarnessKind, type InstalledHarnessInfo, type SpawnSpec } from './types.js';

export type { HarnessKind, InstalledHarnessInfo, SpawnSpec } from './types.js';

export interface ResolveHarnessOptions {
  /** Explicit path, without consulting PATH. Intended for configured installations and tests. */
  executablePath?: string;
  nodeScriptPath?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
}

async function isFile(path: string): Promise<boolean> {
  try { return (await stat(path)).isFile(); } catch { return false; }
}

/** Extract an npm Node invocation, never execute any part of the batch language. */
export async function resolveNpmCmdScript(shimPath: string): Promise<string> {
  if ((await stat(shimPath)).size > 65536) throw new Error('npm shim exceeds limit');
  const body = await readFile(shimPath, 'utf8');
  const prefix = String.raw`%(?:~dp0|dp0%)`;
  // npm emits a direct invocation or this endLocal chain, optionally followed
  // by its fixed PATHEXT rewrite. Only these known invocation prefixes match.
  // A Node-shaped substring in echo/rem/:: text is not an executable entry.
  const pathextRewrite = String.raw`(?:set[\t ]+PATHEXT=%PATHEXT:;\.JS;=;%[\t ]*&[\t ]*)?`;
  const preamble = String.raw`(?:endLocal[\t ]*&[\t ]*goto[\t ]+#_undefined_#[\t ]+2>NUL[\t ]*\|\|[\t ]*title[\t ]+%COMSPEC%[\t ]*&[\t ]*${pathextRewrite})?`;
  const invocation = new RegExp(String.raw`^[\t ]*${preamble}@?(?:"%(?:_prog|node)%"|node(?:\.exe)?|"${prefix}[\\/]*node\.exe")[\t ]+"(${prefix}[^"\r\n]*\.[cm]?js)"[\t ]+%\*[\t ]*\r?$`, 'gim');
  const candidates = new Set<string>();
  for (const match of body.matchAll(invocation)) {
    const suffix = match[1]!.replace(/^%(?:~dp0|dp0%)[\\/]*/i, '');
    if (!suffix || /[%!\0\r\n]/.test(suffix) || isAbsolute(suffix) || /^[a-z]:/i.test(suffix)) throw new Error('Unsafe npm shim target');
    const path = resolve(dirname(shimPath), suffix.replace(/[\\/]/g, sep));
    const fromShim = relative(dirname(shimPath), path);
    if (fromShim === '..' || fromShim.startsWith(`..${sep}`) || isAbsolute(fromShim)) throw new Error('npm shim target escapes its directory');
    candidates.add(path);
  }
  if (candidates.size !== 1) throw new Error('Unrecognized or ambiguous npm batch shim');
  const script = [...candidates][0]!;
  if (!await isFile(script)) throw new Error('npm shim JavaScript entry does not exist');
  return script;
}

export function toSpawnSpec(info: InstalledHarnessInfo): SpawnSpec {
  for (const path of [info.executablePath, info.nodeScriptPath]) {
    if (path !== undefined && (!path || /[\0\r\n]/.test(path))) throw new Error('Invalid harness executable path');
  }
  if (info.nodeScriptPath) {
    if (!/\.[cm]?js$/i.test(info.nodeScriptPath)) throw new Error('Harness Node entry must be JavaScript');
    return { command: process.execPath, prefixArgs: [info.nodeScriptPath] };
  }
  if (/\.(cmd|bat|ps1)$/i.test(info.executablePath)) throw new Error('Batch harness requires a resolved JavaScript entry');
  return { command: info.executablePath, prefixArgs: [] };
}

export async function resolveInstalledHarness(kind: HarnessKind, options: ResolveHarnessOptions = {}): Promise<InstalledHarnessInfo | null> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const candidates: string[] = [];
  if (options.executablePath) candidates.push(resolve(options.cwd ?? process.cwd(), options.executablePath));
  else {
    // Prefer the canonical spelling on POSIX while preserving Windows' case-
    // insensitive environment behavior when callers supply a plain object.
    const pathValue = env.PATH ?? Object.entries(env).find(([key]) => key.toLowerCase() === 'path')?.[1] ?? '';
    for (const extension of platform === 'win32' ? ['.exe', '.cmd', '.bat'] : ['']) {
      for (const directory of pathValue.split(platform === 'win32' ? ';' : ':')) {
        const clean = directory.replace(/^"(.*)"$/, '$1');
        if (clean && isAbsolute(clean)) candidates.push(resolve(clean, `${kind}${extension}`));
      }
    }
  }
  for (const executablePath of candidates) {
    try {
      if (!await isFile(executablePath)) continue;
      const extension = extname(executablePath).toLowerCase();
      if (platform !== 'win32') await access(executablePath, constants.X_OK);
      let nodeScriptPath = options.nodeScriptPath ? resolve(options.cwd ?? process.cwd(), options.nodeScriptPath) : undefined;
      if (!nodeScriptPath && (extension === '.cmd' || extension === '.bat')) nodeScriptPath = await resolveNpmCmdScript(executablePath);
      if (nodeScriptPath && !await isFile(nodeScriptPath)) continue;
      const info: InstalledHarnessInfo = { kind, executablePath, ...(nodeScriptPath ? { nodeScriptPath } : {}), version: '' };
      info.version = await probeHarnessVersion(toSpawnSpec(info), { env, cwd: options.cwd, timeoutMs: options.timeoutMs });
      return info;
    } catch { /* A broken/unsafe installation is not an available harness. */ }
  }
  return null;
}

export async function resolveInstalledHarnesses(): Promise<InstalledHarnessInfo[]> {
  const installed = await Promise.all((['claude', 'codex', 'pi'] as const).map(kind => resolveInstalledHarness(kind)));
  return installed.filter((info): info is InstalledHarnessInfo => info !== null);
}

function parsePiModels(output: string): HarnessModel[] {
  const models: HarnessModel[] = [];
  let inTable = false;
  for (const line of output.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/)) {
    const columns = line.trim().split(/[ \t]+/);
    if (!inTable) {
      inTable = columns.join(' ') === 'provider model context max-out thinking images';
      continue;
    }
    const [provider, model, , , thinking, images] = columns;
    if (columns.length !== 6 || !provider || !model || (thinking !== 'yes' && thinking !== 'no') || (images !== 'yes' && images !== 'no')) continue;
    const id = `${provider}/${model}`;
    if (!/^[\w./:@-]{1,128}$/.test(id)) continue;
    models.push({ harness: 'pi', id, label: model, ...(thinking === 'yes' ? { thinking: [...thinkingLevels] } : {}) });
    if (models.length === 200) break;
  }
  return models;
}

/** Query only local CLI metadata, never start a model turn. */
export async function listHarnessModels(info: InstalledHarnessInfo, kind: HarnessKind): Promise<HarnessModel[]> {
  try {
    if (info.kind !== kind) return [];
    if (kind === 'codex') return [{ harness: kind, id: 'default', label: 'CLI 默认' }];
    const probe = { cwd: tmpdir(), timeoutMs: 10000 };
    if (kind === 'pi') return parsePiModels(await queryHarness(toSpawnSpec(info), ['--list-models'], probe));
    const help = await queryHarness(toSpawnSpec(info), ['--help'], probe);
    const models: HarnessModel[] = [{ harness: kind, id: 'default', label: 'CLI 默认' }];
    if (/(?:^|\s)--model(?:\s|=|$)/m.test(help)) {
      models.push({ harness: kind, id: 'sonnet', label: 'Claude Sonnet' }, { harness: kind, id: 'opus', label: 'Claude Opus' });
    }
    return models;
  } catch { return []; }
}
