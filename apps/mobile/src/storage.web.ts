// Temporary browser test client: never persist device secrets or message drafts
// in localStorage, IndexedDB, or cookies. Reloading requires a new desktop grant.
const values = new Map<string, string>();
export async function getItemAsync(key: string): Promise<string | null> {
  return values.get(key) ?? null;
}
export async function setItemAsync(key: string, value: string): Promise<void> {
  values.set(key, value);
}
export async function deleteItemAsync(key: string): Promise<void> {
  values.delete(key);
}
