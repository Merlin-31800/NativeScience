import { createHash } from "node:crypto";
import type {
  GitMutationResult,
  PhoneGitMutation,
} from "../../shared/gitMutation";
import type { RemoteFileWriteInput } from "../../shared/remoteFiles";
import { GitMutationService } from "../workspaces/gitMutationService";
import { pathKey } from "../workspaces/routing";
import { WorkspaceFileService } from "./WorkspaceFileService";

interface Receipt {
  hash: string;
  operation: Promise<GitMutationResult>;
  completed?: boolean;
}

function fail(code: string): never {
  throw Object.assign(new Error(code), { code });
}

/** Shared across connections to the same computer. A lost reply cannot trigger
 * a second commit. Re-check authorization inside the writer before publication. */
export class PhoneWrites {
  private readonly git = new GitMutationService();
  private readonly files = new WorkspaceFileService();
  private readonly receipts = new Map<string, Receipt>();
  private readonly active = new Set<string>();

  private async exclusive<T>(workspace: string, action: () => Promise<T>) {
    const key = pathKey(workspace);
    if (this.active.has(key)) fail("WORKSPACE_BUSY");
    this.active.add(key);
    try {
      return await action();
    } finally {
      this.active.delete(key);
    }
  }

  file(input: RemoteFileWriteInput, allowed: () => boolean) {
    return this.exclusive(input.workspace, () =>
      this.files.write(input, allowed),
    );
  }
  mutate(input: PhoneGitMutation, allowed: () => boolean) {
    const { operationId, ...mutation } = input;
    const verify = () => {
      if (!allowed()) fail("FORBIDDEN");
    };
    verify();
    const hash = createHash("sha256")
      .update(JSON.stringify(mutation))
      .digest("hex");
    const previous = this.receipts.get(operationId);
    if (previous) {
      if (previous.hash !== hash) fail("CONFLICT");
      return previous.operation;
    }
    if (this.receipts.size >= 256) {
      const oldest = [...this.receipts].find(([, item]) => item.completed);
      if (!oldest) fail("WORKSPACE_BUSY");
      this.receipts.delete(oldest[0]);
    }
    const operation = this.exclusive(input.workspace, () =>
      this.git.mutate(mutation, verify),
    );
    const item: Receipt = { hash, operation };
    this.receipts.set(operationId, item);
    const finish = () => {
      item.completed = true;
    };
    void operation.then(finish, finish);
    return operation;
  }
}
const writers = new WeakMap<object, PhoneWrites>();
export function phoneWrites(host: object) {
  let value = writers.get(host);
  if (!value) {
    value = new PhoneWrites();
    writers.set(host, value);
  }
  return value;
}
