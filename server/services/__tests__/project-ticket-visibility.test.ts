import test from "node:test";
import assert from "node:assert/strict";
import { canViewAllProjectTickets } from "../project-ticket-visibility.js";

test("project scope exposes all tickets only to a supervisor assigned to that project", () => {
  assert.equal(canViewAllProjectTickets("supervisor", "project", "p1", ["p1"]), true);
  assert.equal(canViewAllProjectTickets("supervisor", "project", "p2", ["p1"]), false);
  assert.equal(canViewAllProjectTickets("supervisor", "project", undefined, ["p1"]), false);
});

test("ordinary ticket list remains personal and other roles do not gain supervisor scope", () => {
  assert.equal(canViewAllProjectTickets("supervisor", undefined, "p1", ["p1"]), false);
  assert.equal(canViewAllProjectTickets("supervisor", "personal", "p1", ["p1"]), false);
  assert.equal(canViewAllProjectTickets("engineer", "project", "p1", ["p1"]), false);
  assert.equal(canViewAllProjectTickets("admin", "project", "p1", []), false);
});
