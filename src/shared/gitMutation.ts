import { z } from 'zod'
import { GIT_CHANGE_LIMIT, gitDiffSchema } from './remoteGit'

// Phone writes additionally require a concrete workspace grant and an operation ID.
const scope = {
  workspace: z.string().min(1),
  workspaceId: z.string().min(1).max(200).optional()
}
const versionedPath = gitDiffSchema.pick({path:true, version:true})
export const gitMutationSchema = z.discriminatedUnion('action', [
  z.object({ ...scope, action: z.literal('stage'), change: versionedPath.extend({area:z.enum(['working','untracked'])}) }).strict(),
  z.object({ ...scope, action: z.literal('unstage'), change: versionedPath.extend({area:z.literal('staged')}) }).strict(),
  z.object({ ...scope, action: z.literal('restore'), change: versionedPath.extend({area:z.literal('working')}) }).strict(),
  z.object({
    ...scope, action:z.literal('commit'),
    message:z.string().trim().min(1).max(4096).refine(m=>!m.includes('\0')),
    staged:z.array(versionedPath).min(1).max(GIT_CHANGE_LIMIT)
      .refine(files=>new Set(files.map(f=>f.path)).size===files.length),
    branch:z.string().min(1).max(4096)
  }).strict()
])
export type GitMutation = z.infer<typeof gitMutationSchema>
const phoneScope = {
  workspaceId: z.string().max(200).regex(/^[a-zA-Z0-9_-]+$/),
  operationId: z.string().uuid()
}
const [stage, unstage, restore, commit] = gitMutationSchema.options
export const phoneGitMutationSchema = z.discriminatedUnion('action', [
  stage.extend(phoneScope), unstage.extend(phoneScope),
  restore.extend(phoneScope), commit.extend(phoneScope)
])
export type PhoneGitMutation = z.infer<typeof phoneGitMutationSchema>
export type GitMutationResult = { commit?:string }
