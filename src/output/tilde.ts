import { homedir } from "node:os";
import { sep } from "node:path";

/** Show a path under the home directory as ~/..., and leave every other path untouched. */
export function tilde(p: string): string {
  const h = homedir();
  return p === h || p.startsWith(h + sep) ? `~${p.slice(h.length)}` : p;
}
