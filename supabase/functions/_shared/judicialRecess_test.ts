import assert from "node:assert/strict";
import { inJudicialRecess, quietLookback } from "./judicialRecess.ts";

Deno.test("extended recesses follow Bogotá midnight, not every Sunday or national holiday", () => {
  for (const s of ["2026-12-20T04:59:59Z", "2027-01-11T05:00:00Z", "2027-03-22T04:59:59Z",
    "2027-03-29T05:00:00Z", "2027-08-01T13:00:00Z", "2027-12-20T04:59:59Z",
    "2028-01-11T05:00:00Z", "2028-03-26T13:00:00Z", "2028-04-17T05:00:00Z", "invalid"]) {
    assert.equal(inJudicialRecess(new Date(s)), false, s);
  }
  for (const s of ["2026-12-20T05:00:00Z", "2027-01-01T13:30:00Z", "2027-01-11T04:59:59Z",
    "2027-03-22T05:00:00Z", "2027-03-29T04:59:59Z", "2027-12-20T05:00:00Z",
    "2027-12-25T13:00:00Z", "2028-01-11T04:59:59Z", "2028-04-10T05:00:00Z", "2028-04-17T04:59:59Z"]) {
    assert.equal(inJudicialRecess(new Date(s)), true, s);
  }
});

Deno.test("silence alone cannot create a catch-up wave when ordinary monitoring resumes", () => {
  const at = (date: string) => new Date(date + "T13:00:00Z");
  assert.equal(quietLookback(at("2026-12-19"),30),30);
  assert.equal(quietLookback(at("2027-01-11"),30),52);
  assert.equal(quietLookback(at("2027-02-01"),45),67);
  assert.equal(quietLookback(at("2027-02-10"),30),30);
  assert.equal(quietLookback(at("2027-03-01"),45),45);
  assert.equal(quietLookback(at("2027-03-29"),30),37);
  assert.equal(quietLookback(at("2027-03-29"),45),52);
  assert.equal(quietLookback(at("2027-04-28"),30),30);
  assert.equal(quietLookback(at("2027-05-13"),45),45);
  assert.equal(quietLookback(at("2028-01-11"),30),52);
});
