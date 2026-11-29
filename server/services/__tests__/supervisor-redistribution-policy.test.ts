import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isRedistributableTicketStatus,
  REDISTRIBUTABLE_TICKET_STATUSES,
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
