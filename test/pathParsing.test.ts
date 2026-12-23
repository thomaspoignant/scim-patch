import { runInNewContext } from "vm";
import { scimPatch } from "../src/scimPatch";
import { InvalidScimPatchOp } from "../src/errors/scimErrors";
import { ScimPatchOperation } from "../src/types/types";
import { expect } from "chai";

// Runs fn and aborts it after 2 seconds, so that a regression fails instead of hanging the test run.
// The inputs below take milliseconds in linear time and more than 10 seconds in quadratic time.
const failIfSlow = <T>(fn: () => T): T => runInNewContext("fn()", { fn }, { timeout: 2000 });

describe("Path parsing (GHSA-96r2-7q6v-2593)", () => {
  let user: any;

  beforeEach(() => {
    user = {
      schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
      userName: "spiderman",
      emails: [
        { value: "peter.parker@daily.bugle.com", type: "work" },
        { value: "spiderman", type: "home" },
      ],
    };
  });

  const patch = (...operations: ScimPatchOperation[]) => failIfSlow(() => scimPatch(user, operations));

  describe("long paths are parsed in linear time", () => {
    const SEGMENTS = 200000;
    const dottedPath = Array(SEGMENTS).fill("a").join(".");

    // Number of nested "a" attributes. Iterative because the object is too deep to be compared.
    const depth = (node: any): number => {
      let levels = 0;
      while (node?.a) {
        levels++;
        node = node.a;
      }
      return levels;
    };

    for (const op of ["add", "replace"] as const) {
      it(`${op} with a long dotted path`, () => {
        expect(depth(patch({ op, path: dottedPath, value: "x" }))).to.equal(SEGMENTS);
      });
    }

    it("remove with a long dotted path", () => {
      const before = structuredClone(user);
      expect(patch({ op: "remove", path: dottedPath })).to.deep.equal(before);
    });

    it("add with a long dotted key in the value", () => {
      expect(depth(patch({ op: "add", value: { [dottedPath]: "x" } }))).to.equal(SEGMENTS);
    });

    it("add with a path made of periods only", () => {
      expect(patch({ op: "add", path: ".".repeat(SEGMENTS), value: "x" })).to.have.property("");
    });

    for (const op of ["add", "remove"] as const) {
      it(`${op} with a long run of opening brackets`, () => {
        expect(() => patch({ op, path: "[".repeat(SEGMENTS), value: "x" })).to.throw(InvalidScimPatchOp);
      });
    }

    it("add with a long run of opening brackets as a key in the value", () => {
      const key = "[".repeat(SEGMENTS);
      expect(patch({ op: "add", value: { [key]: "x" } })[key]).to.equal("x");
    });

    // The key must be parsed once per operation, not once per item it is applied to.
    for (const path of ["emails", 'emails[type eq "work"]', "emails.details"]) {
      it(`replace many items at ${path} with a long key in the value`, () => {
        const key = '"'.repeat(SEGMENTS);
        user.emails = Array.from({ length: 10000 }, () => ({ type: "work", details: {} }));
        const { emails } = patch({ op: "replace", path, value: { [key]: "x" } });
        const targets = path === "emails.details" ? emails.map((email: any) => email.details) : emails;
        expect(targets.every((target: any) => target[key] === "x")).to.equal(true);
      });
    }
  });

  // These filters have always been rejected before they reach the filter parser. Up to scim2-parse-filter
  // 0.3.0, it took exponential time on an unclosed quote followed by newlines (GHSA-c52g-qv5r-cmjv).
  describe("filters containing a line terminator are rejected", () => {
    const INVALID = "is invalid for SCIM patch request";
    const unclosedQuote = `emails[value eq "${"\n".repeat(60)}]`;

    for (const op of ["add", "replace", "remove"] as const) {
      it(`${op} with an unclosed quote followed by newlines`, () => {
        expect(() => patch({ op, path: unclosedQuote, value: "x" })).to.throw(InvalidScimPatchOp, INVALID);
      });
    }

    it("add with an unclosed quote followed by newlines, before a sub-attribute", () => {
      expect(() => patch({ op: "add", path: `${unclosedQuote}.type`, value: "x" })).to.throw(InvalidScimPatchOp, INVALID);
    });

    for (const [name, terminator] of [["\\n", "\n"], ["\\r", "\r"], ["\\u2028", "\u2028"], ["\\u2029", "\u2029"]]) {
      it(`add with ${name} in the filter or in the attribute name`, () => {
        for (const path of [`emails[value eq "${terminator}"]`, `em${terminator}ails[value pr]`]) {
          expect(() => patch({ op: "add", path, value: "x" })).to.throw(InvalidScimPatchOp, INVALID);
        }
      });
    }
  });

  describe("valid paths keep their meaning", () => {
    it("does not split on periods inside a quoted filter value", () => {
      patch({ op: "replace", path: 'emails[value eq "peter.parker@daily.bugle.com"].type', value: "other" });
      expect(user.emails.map((email: any) => email.type)).to.deep.equal(["other", "home"]);
    });

    it("does not split on periods inside several quoted filter values", () => {
      patch({ op: "remove", path: 'emails[value eq "a.b" or value eq "peter.parker@daily.bugle.com"]' });
      expect(user.emails).to.deep.equal([{ value: "spiderman", type: "home" }]);
    });

    it("splits on periods around two filters", () => {
      user.groups = [{ id: "a.b", members: [{ primary: true }, { primary: false }] }];
      patch({ op: "add", path: 'groups[id eq "a.b"].members[primary eq true].name.first', value: "x" });
      expect(user.groups[0].members).to.deep.equal([{ primary: true, name: { first: "x" } }, { primary: false }]);
    });

    // A period splits unless a closing quote (one that no word character follows) comes before the next "]".
    for (const [key, ...segments] of [
      [".a..b.", "", "a", "", "b", ""],
      ['a."b', "a", '"b'],
      ['a.b"', 'a.b"'],
      ['a.b"c.d', "a", 'b"c', "d"],
      ['a.b" c.d', 'a.b" c', "d"],
      ['a.b]c"', "a", 'b]c"'],
      ["a.b\n.c", "a", "b\n", "c"],
    ]) {
      it(`splits ${JSON.stringify(key)} into ${JSON.stringify(segments)}`, () => {
        const expected = segments.reduceRight<any>((value, segment) => ({ [segment]: value }), "x");
        expect(patch({ op: "add", value: { [key]: "x" } })).to.deep.include(expected);
      });
    }

    it("uses the last opening bracket to find the filter", () => {
      user["a[b"] = [{ c: 1 }, { c: 2 }];
      patch({ op: "remove", path: "a[b[c eq 1]" });
      expect(user["a[b"]).to.deep.equal([{ c: 2 }]);
    });

    for (const path of ["[value pr]", "[]", "emails[]", "emails[value pr", "emails]", "emails[value pr]x"]) {
      it(`rejects the malformed filter ${path}`, () => {
        expect(() => patch({ op: "add", path, value: "x" }))
          .to.throw(InvalidScimPatchOp, `This part of the path ${path} is invalid for SCIM patch request.`);
      });
    }

    for (const type of ["User", "Group"]) {
      it(`ignores the core ${type} schema URN prefix`, () => {
        patch({ op: "add", path: `urn:ietf:params:scim:schemas:core:2.0:${type}:name.givenName`, value: "Peter" });
        expect(user.name).to.deep.equal({ givenName: "Peter" });
      });
    }

    it("uses an extension schema URN prefix as the first segment", () => {
      const extension = "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User";
      patch({ op: "add", path: `${extension}:manager.displayName`, value: "Jonah" });
      expect(user[extension]).to.deep.equal({ manager: { displayName: "Jonah" } });
    });

    it("supports a long filter value", () => {
      const certificate = "MIIC+/9a".repeat(25000) + "==";
      user.x509Certificates = [{ value: certificate }, { value: "other" }];
      patch({ op: "add", path: `x509Certificates[value eq "${certificate}"].display`, value: "x" });
      expect(user.x509Certificates).to.deep.equal([{ value: certificate, display: "x" }, { value: "other" }]);
    });
  });
});
