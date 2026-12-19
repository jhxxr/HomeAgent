import { z } from 'zod';

/** Both arguments are canonical repository-relative Git paths. A directory is a segment prefix, never a glob. */
export function withinPlannedWrites(filename: string, roots?: readonly string[]) {
  return !roots || roots.some(root => filename === root || filename.startsWith(`${root}/`));
}

export const gitObjectIdSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
/** Only authenticated Runner plumbing emits these receipts; model reports contain no Git authority. */
export const workspaceGitSnapshotSchema = z.object({
  ref: z.string().regex(/^refs\/homeagent\/[A-Za-z0-9_./-]{1,400}$/),
  commitOid: gitObjectIdSchema, treeOid: gitObjectIdSchema,
  manifestDigest: z.string().regex(/^[a-f0-9]{64}$/),
  manifest: z.record(z.string(), z.unknown()).refine(value => Buffer.byteLength(JSON.stringify(value)) <= 131072, 'Git manifest exceeds receipt budget'),
}).strict();
export type WorkspaceGitReceipt = z.infer<typeof workspaceGitSnapshotSchema>;
export const workspaceGitConflictSchema = z.record(z.string(), z.unknown()).refine(value => Buffer.byteLength(JSON.stringify(value)) <= 131072, 'Conflict receipt exceeds budget');
