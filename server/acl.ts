/**
 * POSIX ACL shapes, and the three levels the console offers.
 *
 * Shared between the file permissions editor and share creation: setting up a
 * share writes an ACL too, because a share whose folder grants nobody anything
 * appears on the network and then refuses every write.
 */

export interface AclPerms {
  READ?: boolean;
  WRITE?: boolean;
  EXECUTE?: boolean;
}
export interface AclEntry {
  tag: string;
  id: number;
  who?: string | null;
  perms: Required<AclPerms>;
  default: boolean;
}
export interface AclResult {
  path: string;
  uid: number;
  gid: number;
  acltype: string;
  trivial: boolean;
  acl: Array<{ tag: string; id: number; who?: string | null; perms?: AclPerms; default?: boolean }>;
}

/**
 * Three levels, because nobody wants to reason about the execute bit.
 *
 * On a directory the execute bit is what allows entering it at all, so "read"
 * without it produces a folder somebody can see and not open — the single most
 * confusing permission state there is. Read therefore always carries execute.
 */
export function levelToPerms(level: string): Required<AclPerms> {
  switch (level) {
    case "none":
      return { READ: false, WRITE: false, EXECUTE: false };
    case "write":
      return { READ: true, WRITE: true, EXECUTE: true };
    case "full":
      return { READ: true, WRITE: true, EXECUTE: true };
    default:
      return { READ: true, WRITE: false, EXECUTE: true };
  }
}

/** `/mnt/tank` — the top of a pool, which holds every dataset, app and share on it. */
export const isPoolRoot = (path: string): boolean => path.split("/").filter(Boolean).length <= 2;

/**
 * A recursive rewrite of ownership or permissions has to be asked for twice.
 *
 * It touches every file beneath the folder and there is no undo: the previous
 * owners and ACLs are simply gone. One toggle and a click was all it took, on
 * a pool root included, where it locks every app out of its own data. The
 * request must now carry the folder's path typed back, and for the top of a
 * pool a second, explicit flag.
 */
export function guardRecursive(body: Record<string, unknown>, target: string): void {
  if (body.recursive !== true) return;
  if (String(body.confirmRecursive ?? "") !== target) {
    throw new Error(
      `Applying this to everything inside ${target} cannot be undone. To confirm, the request must include "confirmRecursive": "${target}".`,
    );
  }
  if (isPoolRoot(target) && body.allowPoolRoot !== true) {
    throw new Error(
      `${target} is the top of a pool: a recursive change there rewrites every dataset, app and share on it. Choose a folder inside it, or send "allowPoolRoot": true to insist.`,
    );
  }
}
