import { z } from 'zod'

export interface ProjectRecord {
  id: string
  root: string
  name: string
  projectKey: string
  createdAt: number
  archivedAt?: number
}
export interface WorkspaceRecord {
  id: string
  projectId: string
  path: string
  name: string
  createdAt: number
  archivedAt?: number
  isolation: 'local' | 'existing' | 'worktree'
  branch?: string
  requestId?: string
}
export interface WorkspaceCatalog {
  hostId: string
  projects: ProjectRecord[]
  workspaces: WorkspaceRecord[]
  sessionWorkspaces: Record<string, string>
}

const id = z.string().min(1).max(200).regex(/^[a-zA-Z0-9_-]+$/)
const name = z.string().trim().min(1).max(160)
const path = z.string().min(1).max(4096)
export const workspaceActionSchema = z.discriminatedUnion('type', [
  z.object({type:z.literal('project.add'), root:path, name:name.optional()}).strict(),
  z.object({type:z.literal('project.rename'), projectId:id, name}).strict(),
  z.object({type:z.literal('project.archive'), projectId:id, archived:z.boolean()}).strict(),
  z.object({
    type:z.literal('workspace.create'), projectId:id, name:name.optional(), requestId:id,
    isolation:z.enum(['local','existing','worktree']).optional(),
    path:path.optional(), branch:name.optional(), base:name.optional()
  }).strict(),
  z.object({type:z.literal('workspace.rename'), workspaceId:id, name}).strict(),
  z.object({type:z.literal('workspace.archive'), workspaceId:id, archived:z.boolean()}).strict(),
  z.object({type:z.literal('session.move'), workspaceId:id, sessionId:id}).strict()
])
export type WorkspaceAction = z.infer<typeof workspaceActionSchema>
