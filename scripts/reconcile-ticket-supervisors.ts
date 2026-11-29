import prisma from "../server/db.js";
import {
  buildTypeToSpecialtyMap,
  selectSupervisorCoverage,
  uniqueStringList,
} from "../server/classifier/db-helpers.js";
import { REDISTRIBUTABLE_TICKET_STATUSES } from "../server/services/supervisor-redistribution-policy.js";

const apply = process.argv.includes("--apply");

function sameValues(left: string[], right: string[]): boolean {
  const rightSet = new Set(right);
  return left.length === right.length &&
    rightSet.size === right.length &&
    left.every(value => rightSet.has(value));
}

async function main() {
  const typeToSpecialty = await buildTypeToSpecialtyMap();
  const [tickets, supervisors] = await Promise.all([
    prisma.ticket.findMany({
      where: { status: { in: [...REDISTRIBUTABLE_TICKET_STATUSES] } },
      select: {
        id: true,
        ticketId: true,
        projectId: true,
        type: true,
        detectedTypes: true,
        assignedSupervisorIds: true,
        assigneeName: true,
      },
      orderBy: { createdAt: "asc" },
    }),
    prisma.user.findMany({
      where: { role: "supervisor", disabled: false, onLeave: false },
      select: {
        uid: true,
        displayName: true,
        disabled: true,
        onLeave: true,
        projects: { select: { id: true } },
        specialtiesRef: { select: { key: true } },
        substituteFor: { select: { specialtiesRef: { select: { key: true } } } },
      },
    }),
  ]);

  const supervisorsByProject = new Map<string, typeof supervisors>();
  for (const supervisor of supervisors) {
    for (const project of supervisor.projects) {
      const list = supervisorsByProject.get(project.id) ?? [];
      list.push(supervisor);
      supervisorsByProject.set(project.id, list);
    }
  }

  let changed = 0;
  let unchanged = 0;
  let skippedMissingCoverage = 0;
  let skippedUnclassified = 0;
  let raceSkipped = 0;
  const missingCounts = new Map<string, number>();
  const preview: Array<{
    ticketId: string;
    projectId: string;
    previousSupervisorIds: string[];
    nextSupervisorIds: string[];
    missingSpecialties: string[];
  }> = [];

  for (const ticket of tickets) {
    const detectedTypes = uniqueStringList(
      ticket.detectedTypes.length > 0 ? ticket.detectedTypes : [ticket.type]
    ).filter(type => type !== "unclassified");
    const requiredSpecialties = uniqueStringList(
      detectedTypes.map(type => typeToSpecialty[type] || "general")
    );

    if (requiredSpecialties.length === 0) {
      skippedUnclassified++;
      continue;
    }

    const coverage = selectSupervisorCoverage(
      supervisorsByProject.get(ticket.projectId) ?? [],
      requiredSpecialties
    );

    for (const specialty of coverage.missingSpecialties) {
      missingCounts.set(specialty, (missingCounts.get(specialty) ?? 0) + 1);
    }

    // Never remove current responsibility when the project cannot fully cover
    // the ticket's specialties. Report it for manual follow-up instead.
    if (coverage.missingSpecialties.length > 0) {
      skippedMissingCoverage++;
      continue;
    }

    const supervisorIds = coverage.supervisors.map(supervisor => supervisor.id);
    const assigneeName = coverage.supervisors.map(supervisor => supervisor.name).filter(Boolean).join("، ") || null;
    const currentIds = uniqueStringList(ticket.assignedSupervisorIds);

    if (sameValues(supervisorIds, currentIds) && assigneeName === ticket.assigneeName) {
      unchanged++;
      continue;
    }

    changed++;
    if (preview.length < 100) {
      preview.push({
        ticketId: ticket.ticketId,
        projectId: ticket.projectId,
        previousSupervisorIds: currentIds,
        nextSupervisorIds: supervisorIds,
        missingSpecialties: [],
      });
    }

    if (apply) {
      // Re-check the operational status at write time so a ticket closed or
      // otherwise transitioned after the scan is not reassigned.
      const result = await prisma.ticket.updateMany({
        where: {
          id: ticket.id,
          status: { in: [...REDISTRIBUTABLE_TICKET_STATUSES] },
        },
        data: {
          assignedSupervisorIds: supervisorIds,
          assigneeName,
        },
      });
      if (result.count === 0) raceSkipped++;
    }
  }

  console.log(JSON.stringify({
    mode: apply ? "apply" : "dry-run",
    eligibleStatuses: REDISTRIBUTABLE_TICKET_STATUSES,
    scanned: tickets.length,
    changed,
    unchanged,
    skippedMissingCoverage,
    skippedUnclassified,
    raceSkipped,
    missingSpecialties: Object.fromEntries(
      [...missingCounts.entries()].sort((a, b) => b[1] - a[1])
    ),
    preview,
    previewLimit: 100,
    previewTruncated: changed > preview.length,
    note: "Only assignment fields are updated. Ticket classification, supervisor closure history, work details, and audit history are not modified.",
  }, null, 2));
}

main()
  .catch(error => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
