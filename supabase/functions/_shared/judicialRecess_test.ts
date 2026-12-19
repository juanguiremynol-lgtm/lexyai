import assert from "node:assert/strict";
import { inJudicialRecess, quietLookback } from "./judicialRecess.ts";

Deno.test("only the announced Colombian recess, inclusive in Bogotá", () => {
  for (const s of ["2026-12-20T04:59:59Z", "2027-01-11T05:00:00Z", "2027-12-25T13:00:00Z", "invalid"]) {
    assert.equal(inJudicialRecess(new Date(s)), false);
  }
  for (const s of ["2026-12-20T05:00:00Z", "2027-01-01T13:30:00Z", "2027-01-11T04:59:59Z"]) {
    assert.equal(inJudicialRecess(new Date(s)), true);
  }
});

Deno.test("silence alone cannot create a catch-up wave when ordinary monitoring resumes", () => {
  const at = (date: string) => new Date(date + "T13:00:00Z");
  assert.equal(quietLookback(at("2026-12-19"),30),30);
  assert.equal(quietLookback(at("2027-01-11"),30),52);
  assert.equal(quietLookback(at("2027-02-01"),45),67);
  assert.equal(quietLookback(at("2027-02-10"),30),30);
  assert.equal(quietLookback(at("2027-03-01"),45),45);
});
