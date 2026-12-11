import { describe, expect, it } from "vitest";
import { tallyReplyConfirmsImport } from "../src/lib/tally-xml";

describe("Tally import confirmation", () => {
  it("requires explicit successful counts for the entire batch", () => {
    expect(tallyReplyConfirmsImport("<CREATED>2</CREATED><ALTERED>0</ALTERED><ERRORS>0</ERRORS><IGNORED>0</IGNORED>", 2)).toBe(true);
    expect(tallyReplyConfirmsImport("<CREATED>1</CREATED><ALTERED>0</ALTERED><ERRORS>0</ERRORS>", 2)).toBe(false);
    expect(tallyReplyConfirmsImport("<CREATED>2</CREATED><ALTERED>0</ALTERED><ERRORS>1</ERRORS>", 2)).toBe(false);
    expect(tallyReplyConfirmsImport("<html>OK</html>", 2)).toBe(false);
  });
});
