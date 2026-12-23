/** Tree building for the org chart (not a route file). */

export interface TreeInput { id: string; parentId: string | null }
export type TreeNode<T> = T & { children: TreeNode<T>[] };

/**
 * Nest items by parentId. An item whose parent is not in the list is a root;
 * a reporting loop (bad old data) is broken at the first member reached, so
 * every item appears exactly once.
 */
export function buildTree<T extends TreeInput>(items: T[], sortKey: (item: T) => string): TreeNode<T>[] {
  const nodes = new Map<string, TreeNode<T>>(items.map((item) => [item.id, { ...item, children: [] }]));
  const childrenOf = new Map<string, TreeNode<T>[]>();
  const roots: TreeNode<T>[] = [];
  for (const node of nodes.values()) {
    if (node.parentId && node.parentId !== node.id && nodes.has(node.parentId)) childrenOf.set(node.parentId, [...(childrenOf.get(node.parentId) ?? []), node]);
    else roots.push(node);
  }
  const placed = new Set<string>();
  const sort = (list: TreeNode<T>[]) => list.sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
  const attach = (root: TreeNode<T>) => {
    const stack = [root];
    placed.add(root.id);
    while (stack.length) {
      const node = stack.pop()!;
      for (const child of childrenOf.get(node.id) ?? []) {
        if (placed.has(child.id)) continue;
        placed.add(child.id);
        node.children.push(child);
        stack.push(child);
      }
      sort(node.children);
    }
  };
  for (const root of sort(roots)) attach(root);
  // Members of a loop were never reached from a root: start a root at each.
  for (const node of nodes.values()) {
    if (placed.has(node.id)) continue;
    roots.push(node);
    attach(node);
  }
  return roots;
}

/** Ids in the subtree under `rootId` (inclusive), following managerId links. */
export function subtreeIds(rootId: string, links: { id: string; managerId: string | null }[]): Set<string> {
  const reports = new Map<string, string[]>();
  for (const link of links) if (link.managerId) reports.set(link.managerId, [...(reports.get(link.managerId) ?? []), link.id]);
  const seen = new Set<string>([rootId]);
  const queue = [rootId];
  while (queue.length) {
    for (const id of reports.get(queue.shift()!) ?? []) {
      if (!seen.has(id)) { seen.add(id); queue.push(id); }
    }
  }
  return seen;
}
