/**
 * Active focus traps (see useFocusTrap in src/components/ui.tsx), innermost
 * last. With a dialog opened from inside another dialog both traps are
 * active, and each one used to pull escaping focus back into its own root:
 * the outer trap stole focus from the inner dialog, the inner one took it
 * back, and so on until the call stack overflowed. Only the top-most trap
 * now handles Tab and focusin.
 */
type TrapRoot = Pick<HTMLElement, "contains">;

const trapStack: TrapRoot[] = [];

/** Register `root` as an active trap; a trap that encloses an already active one goes below it. */
export function pushFocusTrap(root: TrapRoot) {
  const enclosed = trapStack.findIndex((existing) => existing !== root && root.contains(existing as unknown as Node));
  if (enclosed === -1) trapStack.push(root);
  else trapStack.splice(enclosed, 0, root);
}

export function popFocusTrap(root: TrapRoot) {
  const index = trapStack.lastIndexOf(root);
  if (index !== -1) trapStack.splice(index, 1);
}

/** True when `root` is the innermost active trap (the only one that may move focus). */
export function isTopFocusTrap(root: TrapRoot) {
  return trapStack[trapStack.length - 1] === root;
}
