import { describe, expect, it } from "vitest";
import { buildTree, subtreeIds } from "../src/app/api/org-chart/_lib";

const flat = (nodes: { id: string; children: unknown[] }[]): string[] =>
  nodes.flatMap((n) => [n.id, ...flat(n.children as { id: string; children: unknown[] }[])]);

describe("org chart tree", () => {
  it("nests by parent, sorts siblings and makes orphans roots", () => {
    const tree = buildTree([
      { id: "ceo", parentId: null, name: "Ceo" },
      { id: "b", parentId: "ceo", name: "Bea" },
      { id: "a", parentId: "ceo", name: "Ann" },
      { id: "a1", parentId: "a", name: "Arun" },
      { id: "x", parentId: "hidden-manager", name: "Xavier" },
    ], (n) => n.name);
    expect(tree.map((n) => n.id)).toEqual(["ceo", "x"]);
    expect(tree[0].children.map((n) => n.id)).toEqual(["a", "b"]);
    expect(tree[0].children[0].children.map((n) => n.id)).toEqual(["a1"]);
  });

  it("breaks reporting loops so everyone appears exactly once", () => {
    const tree = buildTree([
      { id: "p", parentId: "q", name: "P" },
      { id: "q", parentId: "p", name: "Q" },
      { id: "r", parentId: "q", name: "R" },
      { id: "s", parentId: "s", name: "S" },
    ], (n) => n.name);
    expect(flat(tree).sort()).toEqual(["p", "q", "r", "s"]);
  });

  it("collects a manager's whole subtree", () => {
    const links = [{ id: "m", managerId: null }, { id: "a", managerId: "m" }, { id: "b", managerId: "a" }, { id: "c", managerId: "b" }, { id: "z", managerId: null }, { id: "loop", managerId: "c" }, { id: "c2", managerId: "loop" }];
    expect([...subtreeIds("a", links)].sort()).toEqual(["a", "b", "c", "c2", "loop"]);
    expect([...subtreeIds("z", links)]).toEqual(["z"]);
  });
});
