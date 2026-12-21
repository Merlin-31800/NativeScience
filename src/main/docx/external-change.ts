// Native Science DW-001, 2026-12-19. Metadata cannot establish equality.
export interface DiskFileState { mtimeMs:number; size:number; hash:string }
export async function isExternallyModified(recorded:DiskFileState|undefined,current:{mtimeMs:number;size:number}|null,readHash:()=>string|null|Promise<string|null>):Promise<boolean>{
 if(!recorded)return false
 return !current || recorded.size!==current.size || (await readHash())!==recorded.hash
}