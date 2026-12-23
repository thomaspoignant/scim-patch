import { scimPatch } from "../src/scimPatch";
import { InvalidScimPatchOp } from "../src/errors/scimErrors";
import { ScimPatchOperation } from "../src/types/types";
import { expect } from "chai";

// A sub-attribute can only be written to a complex attribute. Writing it to a primitive throws a raw
// TypeError, and writing it to an array can set the array's `length` (GHSA-fv66-5545-ppgw).
// Lengths are kept small on purpose: a regression must fail here, not hang the test run.
describe("Sub-attributes of something that is not a complex attribute (GHSA-fv66-5545-ppgw)", () => {
  let resource: any;

  beforeEach(() => {
    resource = {
      schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
      userName: "spiderman",
      active: true,
      locked: false,
      nickName: null,
      name: { familyName: "Parker", givenName: "Peter" },
      emails: [
        { value: "spiderman@superheroes.com", tags: [{ label: "a" }, { label: "b" }] },
        { value: "peter@parker.com", tags: [{ label: "c" }] },
      ],
      nested: [[{ value: 1 }]],
    };
  });

  function expectRejected(operation: ScimPatchOperation, message: string) {
    const before = structuredClone(resource);
    expect(() => scimPatch(resource, [operation])).to.throw(InvalidScimPatchOp, message);
    expect(resource).to.deep.equal(before);
  }

  describe("rejects a dotted value key", () => {
    const operations: Record<string, ScimPatchOperation> = {
      "below a string": { op: "add", value: { "name.givenName.x": "y" } },
      "below a string, relative to a path": { op: "replace", path: "name", value: { "givenName.x": 1 } },
      "deep below a string": { op: "add", value: { "userName.x.y.z": 1 } },
      "below true": { op: "add", value: { "active.x": 1 } },
      "below false": { op: "add", value: { "locked.x": 1 } },
      "setting the length of an array": { op: "add", value: { "emails.length": 10 } },
      "setting an invalid array length": { op: "add", value: { "emails.length": "abc" } },
      "setting the length of an array it then appends to": {
        op: "add",
        value: { "emails.length": 10, emails: { value: "x" } },
      },
      "setting an index of an array": { op: "replace", value: { "emails.10": 1 } },
      "going through an array": { op: "add", value: { "emails.0.value": "x" } },
    };
    for (const [title, operation] of Object.entries(operations)) {
      it(title, () => expectRejected(operation, "is not a complex attribute"));
    }
  });

  describe("rejects a path into an array nested in an array", () => {
    const operations: Record<string, ScimPatchOperation> = {
      "setting its length": { op: "add", path: "nested.length", value: 10 },
      "setting an invalid length": { op: "replace", path: "nested.length", value: "abc" },
      "setting its length through a value filter": { op: "replace", path: "nested[value eq 1].length", value: 10 },
      "setting an index": { op: "add", path: "nested.10", value: 1 },
    };
    for (const [title, operation] of Object.entries(operations)) {
      it(title, () => expectRejected(operation, "is not a complex attribute"));
    }

    it("ignores a remove, like any other path that does not exist", () => {
      const before = structuredClone(resource);
      expect(scimPatch(resource, [{ op: "remove", path: "nested.length" }])).to.deep.equal(before);
    });
  });

  describe("still supports", () => {
    it("dotted value keys that update and create nested attributes", () => {
      scimPatch(resource, [
        { op: "add", value: { "name.givenName": "Miles", "name.middleName": "G", "favorites.food.kind": "pizza" } },
        { op: "replace", path: "name", value: { "pronunciation.familyName": "par-ker" } },
      ]);

      expect(resource.name).to.deep.equal({
        familyName: "Parker",
        givenName: "Miles",
        middleName: "G",
        pronunciation: { familyName: "par-ker" },
      });
      expect(resource.favorites).to.deep.equal({ food: { kind: "pizza" } });
    });

    it("a dotted value key that appends to an array", () => {
      scimPatch(resource, [{ op: "add", value: { "name.aliases": ["a"] } }, { op: "add", value: { "name.aliases": "b" } }]);

      expect(resource.name.aliases).to.deep.equal(["a", "b"]);
    });

    it("a dotted value key below a null attribute, as a path does", () => {
      scimPatch(resource, [{ op: "add", value: { "nickName.short": "spidey" } }]);

      expect(resource.nickName).to.deep.equal({ short: "spidey" });
    });

    it("unfiltered paths through one or more multi-valued attributes", () => {
      scimPatch(resource, [
        { op: "add", path: "emails.display", value: "x" },
        { op: "replace", path: "emails.tags.label", value: "z" },
        { op: "remove", path: "emails.value" },
      ]);

      expect(resource.emails).to.deep.equal([
        { display: "x", tags: [{ label: "z" }, { label: "z" }] },
        { display: "x", tags: [{ label: "z" }] },
      ]);
    });
  });
});

// Same failure class: `value: null` reached Object.entries(null) and threw a raw TypeError, and a replace
// without a path returned its value as the whole resource, so the next operation threw one.
describe("Patch values that are not a set of attributes", () => {
  let resource: any;

  beforeEach(() => {
    resource = {
      userName: "spiderman",
      name: { familyName: "Parker", givenName: "Peter" },
      emails: [{ value: "spiderman@superheroes.com", primary: true }],
    };
  });

  for (const op of ["add", "replace"] as const) {
    for (const value of [null, undefined, "x", 1, true]) {
      it(`rejects ${op} with no path and the value ${value}`, () => {
        const before = structuredClone(resource);
        expect(() => scimPatch(resource, [{ op, value }])).to.throw(InvalidScimPatchOp);
        expect(resource).to.deep.equal(before);
      });
    }
  }

  it("rejects add of null to a complex attribute, like any other value that is not an object", () => {
    expect(() => scimPatch(resource, [{ op: "add", path: "name", value: null }])).to.throw(InvalidScimPatchOp);
    expect(() =>
      scimPatch(resource, [{ op: "add", path: "emails[primary eq true]", value: null }])
    ).to.throw(InvalidScimPatchOp);
  });

  it("replaces a complex attribute with null, as it already does for a simple attribute", () => {
    scimPatch(resource, [
      { op: "replace", path: "userName", value: null },
      { op: "replace", path: "name", value: null },
    ]);

    expect(resource.userName).to.be.null;
    expect(resource.name).to.be.null;
  });

  it("clears a multi-valued attribute replaced with null (RFC 7643 section 2.5)", () => {
    resource.aliases = ["spidey", "webhead"];
    scimPatch(resource, [
      { op: "replace", path: "emails", value: null },
      { op: "replace", path: "aliases", value: null },
    ]);

    expect(resource.emails).to.deep.equal([]);
    expect(resource.aliases).to.deep.equal([]);

    // The attribute is still multi-valued for the next operation.
    scimPatch(resource, [{ op: "add", path: "emails", value: { value: "peter@parker.com" } }]);
    expect(resource.emails).to.deep.equal([{ value: "peter@parker.com" }]);
  });

  it("rejects replacing an element of a multi-valued attribute with null (RFC 7643 section 2.4)", () => {
    const before = structuredClone(resource);
    expect(() =>
      scimPatch(resource, [{ op: "replace", path: "emails[primary eq true]", value: null }])
    ).to.throw(InvalidScimPatchOp, "can't be null");
    expect(resource).to.deep.equal(before);
  });
});
