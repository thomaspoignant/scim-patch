import { scimPatch, patchBodyValidation, PATCH_OPERATION_SCHEMA } from "../src/scimPatch";
import { InvalidScimPatchOp } from "../src/errors/scimErrors";
import { ScimPatchOperation, ScimPatchOptions } from "../src/types/types";
import { expect } from "chai";

// A value written to several elements is copied for each of them, and one call can only copy so much.
// Before that, the elements shared the value, and each path level multiplied the work by its size.
describe("Values written to several elements", () => {
  const repeat = <T>(count: number, item: (index: number) => T): T[] => Array.from({ length: count }, (_, i) => item(i));
  const patch = (resource: Record<string, any>, operations: any[], options?: ScimPatchOptions): any =>
    scimPatch(resource as any, operations as ScimPatchOperation[], options);

  describe("are limited", () => {
    // Every case is small enough to finish in well under a second without the limit.
    const attacks: Record<string, any[]> = {
      "add through paths without a filter": repeat(6, i => (
        { op: "add", path: "a" + ".a".repeat(i), value: repeat(10, () => ({})) })),
      "replace through paths without a filter": repeat(14, i => (
        { op: "replace", path: "a" + ".a".repeat(i), value: [{}, {}] })),
      "add through filters": repeat(6, i => (
        { op: "add", path: "a[x eq 1].".repeat(i) + "a", value: repeat(10, () => ({ x: 1 })) })),
      "values merged into the elements matched by a filter": [
        { op: "add", path: "a", value: repeat(10, () => ({ x: 1 })) },
        ...repeat(5, i => (
          { op: "replace", path: "a[x eq 1]" + ".b[x eq 1]".repeat(i), value: { b: repeat(10, () => ({ x: 1 })) } })),
      ],
      "values merged into all the elements of an array": [
        { op: "add", path: "a", value: repeat(10, () => ({})) },
        ...repeat(5, i => ({ op: "replace", path: "a" + ".a".repeat(i), value: { a: repeat(10, () => ({})) } })),
      ],
      "an array of primitives": [
        { op: "add", path: "a", value: repeat(100, () => ({})) },
        { op: "add", path: "a.b", value: repeat(200, i => i) },
      ],
      "an array appended to existing arrays": [
        { op: "add", path: "a", value: repeat(100, () => ({ b: [] })) },
        { op: "add", path: "a.b", value: repeat(200, i => i) },
      ],
      "an array that replaces existing arrays": [
        { op: "add", path: "a", value: repeat(100, () => ({ b: [] })) },
        { op: "replace", path: "a.b", value: repeat(200, i => i) },
      ],
      "an object appended to existing arrays": [
        { op: "add", path: "a", value: repeat(100, () => ({ b: [] })) },
        { op: "add", path: "a.b", value: { c: repeat(200, i => i) } },
      ],
      "containers created by a long path": [
        { op: "add", path: "a", value: repeat(100, () => ({})) },
        { op: "add", path: "a" + ".b".repeat(200), value: 1 },
      ],
      "containers created by a long key": [
        { op: "add", path: "a", value: repeat(100, () => ({})) },
        { op: "replace", path: "a", value: { ["b" + ".b".repeat(200)]: 1 } },
      ],
      "several operations that are each below the limit": [
        { op: "add", path: "a", value: repeat(10, () => ({})) },
        ...repeat(3, i => ({ op: "add", path: `a.b${i}`, value: repeat(50, n => n) })),
      ],
    };

    for (const [name, operations] of Object.entries(attacks)) {
      it(`rejects ${name}`, () => {
        patchBodyValidation({ schemas: [PATCH_OPERATION_SCHEMA], Operations: operations });
        expect(() => patch({}, operations)).to.throw(InvalidScimPatchOp, "too many elements");
      });
    }

    it("starts from zero on every call", () => {
      const operations = [{ op: "add", path: "a.b", value: repeat(50, n => n) }];
      for (let i = 0; i < 5; i++)
        expect(patch({ a: repeat(10, () => ({})) }, operations).a[9].b).to.have.length(50);
    });
  });

  describe("have a configurable limit", () => {
    // The array counts for one entry, and the first element gets the value itself.
    const add = (size: number, maxCopiedEntries?: number) =>
      patch({ a: [{}, {}] }, [{ op: "add", path: "a.b", value: repeat(size, i => i) }], { maxCopiedEntries });

    it("is 1000 by default, also when other options are set", () => {
      expect(add(999).a[1].b).to.have.length(999);
      expect(() => add(1000)).to.throw(InvalidScimPatchOp);
    });

    it("can be raised", () => {
      expect(add(4999, 5000).a[1].b).to.have.length(4999);
      expect(() => add(5000, 5000)).to.throw(InvalidScimPatchOp);
      expect(add(5000, Infinity).a[1].b).to.have.length(5000);
    });

    it("can be raised without a deeply nested value overflowing the stack", () => {
      let value: any = {};
      for (let i = 0; i < 40000; i++) value = [value];
      const result = patch({ a: [{}, {}] }, [{ op: "add", path: "a.b", value }], { maxCopiedEntries: 100000 });
      let depth = 0;
      for (let copy = result.a[1].b; Array.isArray(copy); copy = copy[0]) depth++;
      expect(depth).to.equal(40000);
    });

    it("can be lowered to refuse every copy", () => {
      expect(() => add(1, 0)).to.throw(InvalidScimPatchOp);
      expect(patch({}, [{ op: "add", path: "a", value: [1, 2] }], { maxCopiedEntries: 0 }).a).to.deep.equal([1, 2]);
    });

    it("refuses every copy when it is not a number, instead of removing the limit", () => {
      expect(() => add(1, NaN)).to.throw(InvalidScimPatchOp);
    });
  });

  describe("are not limited when nothing has to be copied", () => {
    const members = (): any[] => repeat(20000, i => ({ value: `${i}`, type: "User" }));

    it("accepts a large value written once", () => {
      const result = patch({ members: members() }, [
        { op: "add", path: "members", value: { value: "one" } },
        { op: "replace", path: "members", value: members() },
        { op: "add", value: { other: members() } },
      ]);
      expect(result.members).to.have.length(20000);
      expect(result.other).to.have.length(20000);
    });

    it("accepts a primitive value written to every element of a large array", () => {
      const result = patch({ members: members() }, [
        { op: "replace", path: "members.type", value: "a" },
        { op: "add", path: "members.display", value: "b" },
      ]);
      expect(result.members[19999]).to.deep.equal({ value: "19999", type: "a", display: "b" });
    });

    it("accepts primitive sub-attributes merged into every element of a large array", () => {
      // The filter matches a part of the array only because matching all of it is slow for another reason.
      const resource = { members: repeat(20000, i => ({ value: `${i}`, type: i < 5000 ? "User" : "Group" })) };
      const result = patch(resource, [
        { op: "replace", path: "members[type eq \"User\"]", value: { display: "a", active: true, $ref: "b" } },
        { op: "replace", path: "members", value: { x: 1, y: 2, z: 3 } },
      ]);
      expect(result.members[4999]).to.deep.equal(
        { value: "4999", type: "User", display: "a", active: true, $ref: "b", x: 1, y: 2, z: 3 });
      expect(result.members[19999]).to.deep.equal({ value: "19999", type: "Group", x: 1, y: 2, z: 3 });
    });
  });

  describe("are independent copies", () => {
    const addToFirst = { op: "add", path: "a[id eq 1].b.c", value: "changed" };
    const cases: Record<string, any[]> = {
      "a path without a filter": [{ op: "add", path: "a.b", value: { c: "x" } }],
      "a path with a filter": [{ op: "add", path: "a[id pr].b", value: { c: "x" } }],
      "a filter in the last segment": [{ op: "add", path: "a[id pr]", value: { b: { c: "x" } } }],
      "a replaced array": [{ op: "replace", path: "a", value: { b: { c: "x" } } }],
    };

    for (const [name, operations] of Object.entries(cases)) {
      it(`does not change the other elements after ${name}`, () => {
        const result = patch({ a: [{ id: 1 }, { id: 2 }, { id: 3 }] }, [...operations, addToFirst]);
        expect(result.a).to.deep.equal([
          { id: 1, b: { c: "changed" } }, { id: 2, b: { c: "x" } }, { id: 3, b: { c: "x" } }]);
      });
    }

    it("does not share the items of an array between an element that has none and one that has some", () => {
      const result = patch({ a: [{ id: 1 }, { id: 2, b: [{ n: 0 }] }] }, [
        { op: "add", path: "a.b", value: [{ n: 1 }] },
        { op: "replace", path: "a[id eq 1].b[n eq 1].n", value: 5 },
      ]);
      expect(result.a).to.deep.equal([{ id: 1, b: [{ n: 5 }] }, { id: 2, b: [{ n: 0 }, { n: 1 }] }]);
    });

    it("keeps values that are not plain JSON", () => {
      const date = new Date(0);
      const result = patch({ a: [{}, {}] }, [{ op: "add", path: "a.b", value: { date } }]);
      expect(result.a[1].b.date).to.equal(date);
    });

    it("rejects a deeply nested value instead of overflowing the stack", () => {
      let value: any = {};
      for (let i = 0; i < 50000; i++) value = [value];
      expect(() => patch({ a: [{}, {}] }, [{ op: "add", path: "a.b", value }])).to.throw(InvalidScimPatchOp);
    });

    it("copies an own __proto__ key without changing any prototype", () => {
      const value = JSON.parse('{"x":{"__proto__":{"polluted":{"y":1}}}}');
      const result = patch({ a: [{}, {}] }, [{ op: "add", path: "a.b", value }]);
      expect(({} as any).polluted).to.equal(undefined);
      expect(Object.getPrototypeOf(result.a[1].b.x)).to.equal(Object.prototype);
      expect(JSON.stringify(result.a[1].b)).to.equal(JSON.stringify(value));
    });
  });
});
