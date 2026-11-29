import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isRedistributableTicketStatus,
  REDISTRIBUTABLE_TICKET_STATUSES,
  selectAllMatchingSupervisors,
} from "../supervisor-redistribution-policy.js";

test("only operational non-terminal ticket statuses are eligible for redistribution", () => {
  assert.deepEqual(REDISTRIBUTABLE_TICKET_STATUSES, [
    "open", "in_progress", "pending", "waiting", "contractor", "note",
  ]);
  for (const status of REDISTRIBUTABLE_TICKET_STATUSES) {
    assert.equal(isRedistributableTicketStatus(status), true, status);
  }
});

test("terminal and management-closed outcomes are never redistributed", () => {
  for (const status of ["completed", "closed", "absent", "out_of_scope", "unknown"]) {
    assert.equal(isRedistributableTicketStatus(status), false, status);
  }
});


test("all active supervisors matching a required specialty are selected without alphabetical ranking", async () => {
  const { selectAllMatchingSupervisors } = await import("../supervisor-redistribution-policy.js");
  const candidates = Array.from({ length: 10 }, (_, index) => ({
    uid: `supervisor-${index + 1}`,
    displayName: [ "Zed", "Yara", "Xavier", "Waleed", "Tamer", "Samir", "Ramy", "Khaled", "Omar", "Ahmed" ][index],
    specialtiesRef: [{ key: "electrical" }],
  }));

  const result = selectAllMatchingSupervisors(candidates, ["electrical"]);

  assert.equal(result.supervisors.length, 10);
  assert.deepEqual(result.supervisors.map(supervisor => supervisor.id), candidates.map(candidate => candidate.uid));
  assert.deepEqual(result.missingSpecialties, []);
});

test("a multi-specialty ticket is assigned to every matching supervisor across all requested specialties", async () => {
  const { selectAllMatchingSupervisors } = await import("../supervisor-redistribution-policy.js");
  const result = selectAllMatchingSupervisors([
    { uid: "electrical-1", displayName: "A", specialtiesRef: [{ key: "electrical" }] },
    { uid: "electrical-2", displayName: "B", specialtiesRef: [{ key: "electrical" }] },
    { uid: "plumbing-1", displayName: "C", specialtiesRef: [{ key: "plumbing" }] },
    { uid: "both-1", displayName: "D", specialtiesRef: [{ key: "electrical" }, { key: "plumbing" }] },
    { uid: "substitute-1", displayName: "E", specialtiesRef: [], substituteFor: [{ specialtiesRef: [{ key: "plumbing" }] }] },
  ], ["electrical", "plumbing"]);

  assert.deepEqual(result.supervisors.map(supervisor => supervisor.id), [
    "electrical-1", "electrical-2", "plumbing-1", "both-1", "substitute-1",
  ]);
  assert.deepEqual(result.missingSpecialties, []);
});

test("disabled and on-leave supervisors are excluded and uncovered specialties are reported", async () => {
  const { selectAllMatchingSupervisors } = await import("../supervisor-redistribution-policy.js");
  const result = selectAllMatchingSupervisors([
    { uid: "disabled", displayName: "A", disabled: true, specialtiesRef: [{ key: "electrical" }] },
    { uid: "on-leave", displayName: "B", onLeave: true, specialtiesRef: [{ key: "plumbing" }] },
    { uid: "active", displayName: "C", specialtiesRef: [{ key: "electrical" }] },
  ], ["electrical", "plumbing"]);

  assert.deepEqual(result.supervisors.map(supervisor => supervisor.id), ["active"]);
  assert.deepEqual(result.missingSpecialties, ["plumbing"]);
});
