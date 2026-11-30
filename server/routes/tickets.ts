import {BulkStatusError, checkBulkStatusAccess, planBulkStatus, planAdminGlobalStatus, personalTicketStatus} from '../services/bulk-ticket-status-policy.js';
import { canViewAllProjectTickets } from '../services/project-ticket-visibility.js';
import { canEditTicketSupervisors } from '../services/supervisor-ticket-assignment-policy.js';
import { Router } from "express";
import prisma from "../db.js";
import { AuthRequest, requireAuth, requireAdmin, getRequesterRole, asTrimmedString } from "../auth.js";
import { getIO } from "../socket.js";
import { classifyTicket } from "../classifier/classify.js";
import { buildTypeToSpecialtyMap, findSupervisorsDB, invalidateReferenceCache, uniqueStringList } from "../classifier/db-helpers.js";
import { invalidateKeywordCache } from "../classifier/keywords.js";
import { sendWAText, buildOpeningMsg, buildClosingMsg, buildAbsentMsg, buildOutOfScopeMsg } from "../baileys.js";
import { createNotification } from "../notificationService.js";
import { maybeAutoFinishAppointment } from "./attendance.js";
import type { TicketStatus } from "@prisma/client";
import { planWorkAssignment, workDetailForSupervisor, type SupervisorWorkInfo } from '../services/supervisor-work-details.js';

import { closeTickets, closures } from '../services/ticket-closure.js';
import { requestSupervisorClosure, voteSupervisorClosure, cancelSupervisorClosure, listSupervisorClosureApprovals } from '../services/supervisor-closure-approvals.js';
import { deliverClosureReports } from '../services/closure-report-worker.js';
import { invalidateTicketListResponseCache } from '../middleware/ticket-list-cache.js';

const router = Router();

function closureApprovalHttpError(e: unknown): {status: number; code: string; message: string} {
  const code = e instanceof Error ? e.message : 'CLOSURE_APPROVAL_FAILED';
  const forbidden = new Set(['FORBIDDEN', 'SUPERVISOR_NOT_ASSIGNED', 'SUPERVISOR_REQUIRED']);
  const conflicted = new Set(['CLOSURE_APPROVAL_PENDING', 'DECISION_ALREADY_RECORDED',
    'APPROVAL_ROLES_CHANGED', 'TICKET_ALREADY_CLOSED']);
  const messages: Record<string,string> = {
    FORBIDDEN: 'لا تملك صلاحية التصويت أو إدارة هذا الطلب.',
    SUPERVISOR_NOT_ASSIGNED: 'التذكرة لم تُسند إليك ولا يوجد سجل لإنهاء دورك عليها.',
    SUPERVISOR_REQUIRED: 'طلب إغلاق الجميع متاح للمشرف المسؤول فقط.',
    CLOSURE_APPROVAL_PENDING: 'هناك طلب موافقة قيد الانتظار لهذه التذكرة. راجع صفحة الموافقات أولاً.',
    APPROVAL_ROLES_CHANGED: 'تغيّر توزيع المشرفين بعد إرسال الطلب. يجب إلغاء الطلب القديم وإعادة إرساله.',
    DECISION_ALREADY_RECORDED: 'تم تسجيل قرارك بالفعل ولا يمكن تغييره بعد الإرسال.',
    TICKET_ALREADY_CLOSED: 'هذه التذكرة مغلقة بالفعل.',
    TICKET_NOT_FOUND: 'إحدى التذاكر لم تعد موجودة.',
    CLIENT_PHONE_REQUIRED: 'أضف رقم هاتف العميل قبل طلب إرسال تقرير الإغلاق.',
    MULTI_CUSTOMER_ITEMS_REQUIRED: 'إغلاق تذاكر عملاء مختلفين يتطلب تحديد بنود كل تذكرة على حدة.',
    MULTI_CUSTOMER_NOTES_REQUIRE_SEPARATE_REQUESTS:
      'لمنع تسريب ملاحظات عميل لعميل آخر، أرسل كل مجموعة وحدها أو امسح الملاحظة المشتركة.',
    MAINTENANCE_ITEMS_REQUIRED_FOR_EACH_TICKET: 'أضف بنود أعمال الصيانة لكل تذكرة من التذاكر المختارة.',
    REJECTION_REASON_REQUIRED: 'سبب الرفض إلزامي.',
    CANCELLATION_REASON_REQUIRED: 'سبب إلغاء طلب الموافقات إلزامي.',
    INVALID_DECISION: 'قرار الموافقة أو الرفض غير صحيح.',
    INVALID_MAINTENANCE_ITEMS: 'اكتب بند صيانة صحيحاً قبل إغلاق أعمالك.',
    CLOSURE_APPROVAL_FAILED: 'تعذر تنفيذ العملية؛ حاول من جديد.',
  };
  return {status: forbidden.has(code) ? 403 : conflicted.has(code) ? 409 :
    code === 'TICKET_NOT_FOUND' ? 404 : 400,
    code, message: messages[code] || code};
}

router.get('/closure-approvals', requireAuth, async (req: AuthRequest, res) => {
  try {
    const ticketId = typeof req.query.ticketId === 'string' ? req.query.ticketId : undefined;
    res.json(await listSupervisorClosureApprovals(req.uid!, ticketId));
  } catch (e) {
    const {status,code,message} = closureApprovalHttpError(e);
    res.status(status).json({error:message,code});
  }
});

router.post('/closure-approvals', requireAuth, async (req: AuthRequest, res) => {
  try {
    const result = await requestSupervisorClosure(req.uid!, req.body);
    invalidateTicketListResponseCache();
    getIO()?.emit('tickets:updated', {ids: req.body.ticketIds});
    // No outbox dispatch while approvals are outstanding; immediate groups
    // with no other supervisors can be generated normally.
    void deliverClosureReports().catch(e => console.error('[ClosureApprovalReport]', e));
    res.status(201).json(result);
  } catch (e) {
    const {status,code,message} = closureApprovalHttpError(e);
    res.status(status).json({error:message,code});
  }
});

router.post('/closure-approvals/:id/decision', requireAuth, async (req: AuthRequest, res) => {
  try {
    const result = await voteSupervisorClosure(req.uid!, req.params.id, req.body);
    invalidateTicketListResponseCache();
    getIO()?.emit('tickets:updated', {approvalId:req.params.id});
    if (result.status !== 'pending') {
      void deliverClosureReports().catch(e => console.error('[ClosureApprovalReport]', e));
    }
    res.json(result);
  } catch (e) {
    const {status,code,message} = closureApprovalHttpError(e);
    res.status(status).json({error:message,code});
  }
});

router.post('/closure-approvals/:id/cancel', requireAuth, async (req: AuthRequest, res) => {
  try {
    const result = await cancelSupervisorClosure(req.uid!, req.params.id, req.body.reason);
    invalidateTicketListResponseCache();
    getIO()?.emit('tickets:updated', {approvalId:req.params.id});
    if (result.changed) void deliverClosureReports().catch(e => console.error('[ClosureApprovalReport]', e));
    res.json(result);
  } catch (e) {
    const {status,code,message} = closureApprovalHttpError(e);
    res.status(status).json({error:message,code});
  }
});

router.post('/close', requireAuth, async (req: AuthRequest, res) => {
  try {
    if (!Array.isArray(req.body.ticketIds)) { res.status(400).json({error: 'INVALID_TICKET_IDS'}); return; }
    const result = await closeTickets(req.uid!, req.body);

    // The ticket transaction is the critical path. Everything below is
    // follow-up work and must not keep the close dialog/list waiting.
    invalidateTicketListResponseCache();
    getIO()?.emit('tickets:updated', {ids: result.results.map(r => r.id)});

    const finalizedIds = result.results
      .filter(row => row.final && row.changed)
      .map(row => row.id);

    void Promise.allSettled(
      finalizedIds.map(async id => {
        const ticket = await prisma.ticket.findUnique({
          where: { id },
          select: { appointmentId: true },
        });
        const openSession = ticket?.appointmentId
          ? await prisma.appointmentWorkSession.findUnique({
              where: { appointmentId: ticket.appointmentId },
              select: { status: true },
            })
          : null;

        if (openSession && ['claimed','en_route','arrived','in_progress','paused'].includes(openSession.status)) return;
        await maybeAutoFinishAppointment(ticket?.appointmentId);
      }),
    ).then(results => {
      for (const outcome of results) {
        if (outcome.status === 'rejected') {
          console.error('[ClosureAppointment]', outcome.reason);
        }
      }
    });

    deliverClosureReports().catch(e => console.error('[ClosureReport]', e.message));
    res.json({
      results: result.results,
      message: result.results.some(row => row.final)
        ? 'تم الإغلاق؛ التقرير قيد التجهيز والإرسال'
        : 'تم إنهاء الدور؛ لا يرسل تقرير حتى الإغلاق النهائي',
    });
  } catch (e) {
    const error = e instanceof Error ? e.message : 'CLOSURE_FAILED';
    res.status(error === 'FORBIDDEN' ? 403 : error === 'TICKET_NOT_FOUND' ? 404 : 400).json({error});
  }
});

const TICKET_STATUS_VALUES = new Set<TicketStatus>([
  "open",
  "in_progress",
  "pending",
  "completed",
  "closed",
  "waiting",
  "out_of_scope",
  "absent",
  "contractor",
  "note",
]);

const TICKET_STATUS_ALIASES: Record<string, TicketStatus> = {
  "in-progress": "in_progress",
  "out-of-scope": "out_of_scope",
};

function normalizeTicketStatus(raw: unknown): TicketStatus {
  if (typeof raw !== "string") {
    throw new Error("INVALID_TICKET_STATUS");
  }

  const input = raw.trim().toLowerCase();
  const normalized = TICKET_STATUS_ALIASES[input] ?? input;

  if (!TICKET_STATUS_VALUES.has(normalized as TicketStatus)) {
    throw new Error(`INVALID_TICKET_STATUS: ${raw}`);
  }

  return normalized as TicketStatus;
}

// إزالة الأصفار البادئة من رقم التذكرة (مثال: "0019350" → "19350")
function normalizeTicketId(raw: string): string {
  if (!raw) return raw;
  const trimmed = raw.trim();
  // فقط للأرقام النقية — نزيل الأصفار البادئة
  if (/^\d+$/.test(trimmed)) return String(parseInt(trimmed, 10));
  return trimmed;
}

// ── Compute virtual fields and enrich supervisor names ───────────────────────
async function enrichTickets<T extends {
  assignedSupervisorIds?: string[];
  detectedTypes?: string[];
  detectedSubTypeIds?: string[];
  unit?: { unitNumber: string; block?: { blockNumber: string } | null } | null;
  client?: { name: string; phone?: string | null } | null;
  project?: { abbreviation: string } | null;
  contractor?: { name: string } | null;
}>(tickets: T[]): Promise<(T & {
  unitNumber: string;
  refNumber: string;
  clientName: string;
  contractorName: string;
  assignedSupervisorId: string | null;
  assignedSupervisors: { id: string; name: string; specialty?: string }[];
})[]> {
  const allIds = new Set<string>();
  for (const t of tickets) {
    for (const id of [...(t.assignedSupervisorIds || []), ...closures((t as any).supervisorClosures).map(h => h.supervisorUid)]) {
      if (id) allIds.add(id);
    }
  }

  const nameMap = new Map<string, { uid: string; displayName: string; specialtiesRef: { key: string }[] }>();
  if (allIds.size > 0) {
    const users = await prisma.user.findMany({
      where: { uid: { in: [...allIds] } },
      select: { uid: true, displayName: true, specialtiesRef: { select: { key: true } } },
    });
    users.forEach(u => nameMap.set(u.uid, u));
  }

  return tickets.map(t => {
    const unitNumber = t.unit?.unitNumber || '';
    const projAbbr   = t.project?.abbreviation || '';
    const refNumber   = projAbbr && unitNumber ? `${projAbbr}-${unitNumber}` : unitNumber;
    const clientName  = t.client?.name || '';
    const contractorName = t.contractor?.name || '';
    const ids = uniqueStringList(t.assignedSupervisorIds);
    const detectedTypes = uniqueStringList(t.detectedTypes);
    const detectedSubTypeIds = uniqueStringList(t.detectedSubTypeIds);
    const assignedSupervisorId = ids[0] || null;
    const assignedSupervisors = ids
      .map(id => {
        const u = nameMap.get(id);
        return u ? { id: u.uid, name: u.displayName, specialty: u.specialtiesRef?.[0]?.key || 'general' } : null;
      })
      .filter((s): s is { id: string; name: string; specialty: string } => s !== null);
    return {
      ...t,
      assignedSupervisorIds: ids,
      supervisorClosures: closures((t as any).supervisorClosures).map(h => ({...h, supervisorName: nameMap.get(h.supervisorUid)?.displayName || h.supervisorUid})),
      detectedTypes,
      detectedSubTypeIds,
      unitNumber,
      refNumber,
      clientName,
      contractorName,
      assignedSupervisorId,
      assignedSupervisors,
    };
  });
}

// backward-compat alias
const enrichSupervisorNames = enrichTickets;

async function shouldAutoSendWA(uid: string): Promise<boolean> {
  try {
    const user = await prisma.user.findUnique({
      where: { uid },
      select: { notifPrefs: true },
    });
    const prefs = user?.notifPrefs as Record<string, boolean> | null;
    return prefs?.whatsapp !== false;
  } catch {
    return true;
  }
}

async function autoSendOpening(uid: string, ticket: any) {
  try {
    if (!(await shouldAutoSendWA(uid))) return;
    const client = await prisma.client.findUnique({
      where: { id: ticket.clientId },
      select: { phone: true, name: true },
    });
    if (!client?.phone) return;
    const msg = await buildOpeningMsg({
      ticketId: ticket.ticketId,
      clientName: client.name,
      description: ticket.description,
      unitNumber: ticket.unit?.unitNumber || '',
      date: new Date().toLocaleDateString('ar-EG'),
    });
    await sendWAText(uid, client.phone, msg);
  } catch {}
}

async function autoSendClosing(uid: string, ticket: any) {
  try {
    if (!(await shouldAutoSendWA(uid))) return;
    const client = await prisma.client.findUnique({
      where: { id: ticket.clientId },
      select: { phone: true, name: true },
    });
    if (!client?.phone) return;
    const msg = await buildClosingMsg({
      ticketId: ticket.ticketId,
      clientName: client.name,
      description: ticket.description,
      unitNumber: ticket.unit?.unitNumber || '',
      closureNotes: ticket.closureNotes,
    });
    await sendWAText(uid, client.phone, msg);
  } catch {}
}

async function autoSendAbsent(uid: string, ticket: any) {
  try {
    if (!(await shouldAutoSendWA(uid))) return;
    const client = await prisma.client.findUnique({ where: { id: ticket.clientId }, select: { phone: true, name: true } });
    if (!client?.phone) return;
    const msg = await buildAbsentMsg({ ticketId: ticket.ticketId, clientName: client.name, description: ticket.description, unitNumber: ticket.unit?.unitNumber || '' });
    await sendWAText(uid, client.phone, msg);
  } catch {}
}

async function autoSendOutOfScope(uid: string, ticket: any) {
  try {
    if (!(await shouldAutoSendWA(uid))) return;
    const client = await prisma.client.findUnique({ where: { id: ticket.clientId }, select: { phone: true, name: true } });
    if (!client?.phone) return;
    const msg = await buildOutOfScopeMsg({ ticketId: ticket.ticketId, clientName: client.name, description: ticket.description, unitNumber: ticket.unit?.unitNumber || '' });
    await sendWAText(uid, client.phone, msg);
  } catch {}
}

async function classifyInBackground(
  description: string,
  ticketId: string,
  projectId?: string,
  keepManualSupervisors?: boolean,
  opts?: { skipGemini?: boolean; forceGemini?: boolean }
): Promise<string | null> { // returns the classification source used
  try {
    // لا نُعيد تصنيف التذاكر التي لها تصنيف موثوق — إلا إذا كان طلب إعادة تصنيف بـ AI صريح
    const existing = await prisma.ticket.findUnique({
      where: { id: ticketId },
      select: { type: true },
    });
    if (!opts?.forceGemini && existing?.type && existing.type !== "unclassified") return null;

    const classification = await classifyTicket(description, projectId, opts);
    if (classification.primaryType === "unclassified") return null;

    // لو forceGemini وكانت النتيجة من ML (مش AI) → لا تحفظ، انتظر جولة قادمة
    if (opts?.forceGemini && classification.source !== "gemini") return classification.source;

    const typeToSpecialty = await buildTypeToSpecialtyMap();
    const allTypes = uniqueStringList(classification.allTypes).filter(type => type !== "unclassified");
    const requiredSpecialties = [...new Set(allTypes.map((t: string) => typeToSpecialty[t] || "general"))] as string[];

    let supervisorIds: string[] = [];
    let primarySupId: string | null = null;
    let supervisorList: { id: string; name: string; specialty: string }[] = [];

    if (projectId) {
      const matchedSups = await findSupervisorsDB(projectId, requiredSpecialties);
      supervisorList = matchedSups.map((s: any) => ({
        id: s.id, name: s.name,
        specialty: Array.isArray(s.specialties) ? s.specialties[0] || "general" : "general",
      }));
      supervisorIds = supervisorList.map((s: any) => s.id);
      primarySupId = supervisorList[0]?.id || null;
    }

    // حل typeId من قاعدة البيانات
    const typeRecord = classification.typeId
      ? null
      : await prisma.ticketType.findFirst({ where: { key: classification.primaryType }, select: { id: true } });
    const resolvedTypeId = classification.typeId || typeRecord?.id || null;

    const updateData: any = {
      type: classification.primaryType,
      detectedTypes: allTypes,
      typeId: resolvedTypeId,
      subTypeId: classification.subTypeId || null,
      detectedSubTypeIds: uniqueStringList(classification.allSubTypeIds ?? []),
    };

    if (!keepManualSupervisors) {
      updateData.assignedSupervisorIds = supervisorIds;
      updateData.assigneeName = supervisorList.map(supervisor => supervisor.name).filter(Boolean).join("، ") || null;
    }

    await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "Ticket" WHERE id = ${ticketId} FOR UPDATE`;
      const current = await tx.ticket.findUnique({where: {id: ticketId}});
      if (!current || ['closed', 'completed', 'absent', 'out_of_scope'].includes(current.status)) return;
      if (updateData.assignedSupervisorIds) updateData.assignedSupervisorIds = updateData.assignedSupervisorIds.filter((id: string) => !closures(current.supervisorClosures).some(h => h.supervisorUid === id));
      await tx.ticket.update({where: {id: ticketId}, data: updateData});
    });
    invalidateReferenceCache();
    invalidateKeywordCache();
    return classification.source;
  } catch (err) {
    console.warn(` ⚠️ Background classify failed for ticket ${ticketId}:`, err);
    return null;
  }
}

// Processes a large list of tickets for background classification with limited concurrency.
// 1st pass: bynara first (rate-limited) → ML fallback when quota full.
// 2nd pass: after 65s (quota reset), retry ML-classified tickets with bynara only.
async function bulkClassifyInBackground(tickets: Array<{ id: string; description: string; projectId: string | null }>) {
  const CONCURRENCY = 5;
  const DELAY_MS = 300;
  const mlClassifiedIds: { id: string; description: string; projectId: string | null }[] = [];

  // ── 1st pass: bynara when quota available, ML as fallback ───────────────
  for (let i = 0; i < tickets.length; i += CONCURRENCY) {
    const batch = tickets.slice(i, i + CONCURRENCY);
    const results = await Promise.allSettled(
      batch.map(t => classifyInBackground((t.description || "").trim(), t.id, t.projectId || undefined, false))
    );
    // collect tickets that fell back to ML (bynara quota was full)
    results.forEach((result, idx) => {
      const source = result.status === "fulfilled" ? result.value : null;
      if (source && (source === "ml" || source === "ml_low_confidence" || source === "keywords")) {
        mlClassifiedIds.push(batch[idx]);
      }
    });
    if (i + CONCURRENCY < tickets.length) {
      await new Promise(r => setTimeout(r, DELAY_MS));
    }
  }

  // ── 2nd pass: retry ML-classified tickets with bynara after quota resets ─
  if (mlClassifiedIds.length > 0) {
    console.log(`[bulk classify] Scheduling bynara retry for ${mlClassifiedIds.length} ML-classified tickets in 65s...`);
    setTimeout(async () => {
      console.log(`[bulk classify] Starting bynara retry pass for ${mlClassifiedIds.length} tickets...`);
      let upgraded = 0;
      for (let i = 0; i < mlClassifiedIds.length; i += CONCURRENCY) {
        const batch = mlClassifiedIds.slice(i, i + CONCURRENCY);
        const results = await Promise.allSettled(
          batch.map(t => classifyInBackground((t.description || "").trim(), t.id, t.projectId || undefined, false, { forceGemini: true }))
        );
        results.forEach(r => { if (r.status === "fulfilled" && r.value === "gemini") upgraded++; });
        if (i + CONCURRENCY < mlClassifiedIds.length) {
          await new Promise(r => setTimeout(r, DELAY_MS));
        }
      }
      console.log(`[bulk classify] Retry complete: ${upgraded}/${mlClassifiedIds.length} upgraded to bynara AI.`);
    }, 65_000);
  }
}

// GET /api/tickets
router.get("/", requireAuth, async (req: AuthRequest, res) => {
  const role = await getRequesterRole(req.uid!);
  const currentUser = await prisma.user.findUnique({
    where: { uid: req.uid! },
    select: { projects: { select: { id: true } } }
  });
  const userProjectIds = currentUser?.projects.map(p => p.id) || [];

  const { projectId, projectIds, supervisorId, status, clientId, unitId, contractorId, scope } = req.query as Record<string, string>;
  const where: any = {};
  const projectWideSupervisorView = canViewAllProjectTickets(role, scope, projectId, userProjectIds);
  if (projectId) where.projectId = projectId;
  if (projectIds) where.projectId = { in: projectIds.split(",") };
  if (role === 'supervisor' && !projectWideSupervisorView) {
    // The normal Tickets page remains limited to this supervisor's own work.
    // Project pages opt into the full project list only after membership is verified.
    where.OR = [{assignedSupervisorIds: {has: req.uid!}}, {supervisorClosures: {array_contains: [{supervisorUid: req.uid!}]}}];
  } else if (supervisorId) where.assignedSupervisorIds = { has: supervisorId };
  if (status && role !== 'supervisor') where.status = status;
  if (clientId) where.clientId = clientId;
  if (unitId) where.unitId = unitId;
  if (contractorId) where.contractorId = contractorId;

  if (req.query.includeDirectAppts !== 'true') {
    where.NOT = { description: { startsWith: 'موعد صيانة مجدول يدوياً للمشرف' } };
  }

  if (role !== "admin") {
    // Only allow tickets in user's projects
    if (where.projectId && typeof where.projectId === 'string') {
      if (!userProjectIds.includes(where.projectId)) where.projectId = { in: [] };
    } else if (where.projectId && where.projectId.in) {
      where.projectId.in = where.projectId.in.filter((id: string) => userProjectIds.includes(id));
      if (where.projectId.in.length === 0) where.projectId.in = ["__none__"];
    } else {
      where.projectId = { in: userProjectIds.length ? userProjectIds : ["__none__"] };
    }
  }

  const tickets = await prisma.ticket.findMany({
    where,
    orderBy: { createdAt: "desc" },
    include: {
      unit:          { select: { id: true, unitNumber: true, warrantyExpiryDate: true, block: { select: { blockNumber: true } } } },
      client:        { select: { id: true, name: true, phone: true } },
      project:       { select: { id: true, abbreviation: true } },
      contractor:    { select: { name: true } },
      ticketSubType: { select: { id: true, nameAr: true } },
      appointment:   {
        select: {
          id: true, date: true, time: true, notes: true, status: true,
          workSession: {
            select: {
              id: true, status: true, technicianId: true,
              claimedAt: true, finishedAt: true, totalDurationMins: true,
              technician: { select: { id: true, name: true } },
            },
          },
        },
      },
    },
  });
  const enriched = await enrichTickets(tickets);
  const todayStr = new Date().toISOString().slice(0, 10); // "YYYY-MM-DD" UTC
  res.json(enriched.map(t => {
    const appt = (t as any).appointment;
    const apptTime = appt ? [appt.date, appt.time].filter(Boolean).join(' ') : null;
    // Compare by date string so same-day appointments (no time) still show
    const apptInFuture = appt?.date && appt.status === 'scheduled' ? appt.date >= todayStr : false;
    return {
      ...t,
      globalStatus: t.status,
      ...(role === 'supervisor' ? {
        status: personalTicketStatus(t, req.uid!),
        ...workDetailForSupervisor(t, req.uid!),
        ...(!t.assignedSupervisorIds.includes(req.uid!) && closures(t.supervisorClosures).some(h => h.supervisorUid === req.uid!)
          ? {closedAt: closures(t.supervisorClosures).find(h => h.supervisorUid === req.uid!)?.completedAt}
          : {}),
      } : {}),
      appointmentTime:  apptInFuture ? apptTime : null,
      appointmentNotes: appt?.notes ?? null,
      appointment:      appt ? { id: appt.id, date: appt.date, time: appt.time ?? null, status: appt.status } : null,
      appointmentSession: appt?.workSession || null,
      subTypeName:          (t as any).ticketSubType?.nameAr ?? null,
      clientPhone:          (t as any).client?.phone         ?? null,
      warrantyExpiryDate:   (t as any).unit?.warrantyExpiryDate ?? null,
      ticketSubType:        undefined,
    };
  }).filter(t => !status || t.status === status));
});

router.get('/closure-reports', requireAuth, async (req: AuthRequest, res) => {
  try {
    const user = await prisma.user.findUnique({where: {uid: req.uid!}, include: {projects: {select: {id: true}}}});
    if (!user || !['admin', 'engineer'].includes(user.role)) {res.status(403).json({error: 'Forbidden'}); return;}
    const jobs = await prisma.ticketClosureReport.findMany({where: user.role === 'admin' ? {} : {senderUid: req.uid!}, orderBy: {createdAt: 'desc'}, take: 100, select: {id: true, ticketIds: true, state: true, error: true, createdAt: true, sentAt: true}});
    res.json(jobs);
  } catch {res.status(500).json({error: 'REPORT_STATUS_FAILED'});}
});

// GET /api/tickets/ticketids — للكشف عن المكررات في الاستيراد (خفيف)
router.get("/ticketids", requireAuth, async (req, res) => {
  const { projectId } = req.query as { projectId?: string };
  const where: any = projectId ? { projectId } : {};
  const rows = await prisma.ticket.findMany({
    where,
    select: { ticketId: true, id: true, type: true, status: true, closedAt: true },
  });
  res.json(rows);
});

// GET /api/tickets/next-id
router.get("/next-id", requireAuth, async (req, res) => {
  const { projectId } = req.query as { projectId?: string };
  try {
    // Fetch all ticketIds globally to safely find the maximum numeric ID
    const tickets = await prisma.ticket.findMany({
      select: { ticketId: true },
    });
    
    let maxId = 0;
    for (const t of tickets) {
      const trimmed = (t.ticketId || '').trim();
      if (!trimmed) continue;
      // Only consider pure numeric IDs to avoid parsing prefixes unexpectedly
      if (/^\d+$/.test(trimmed)) {
        const parsed = parseInt(trimmed, 10);
        if (!isNaN(parsed) && parsed > maxId) {
          maxId = parsed;
        }
      }
    }
    
    const nextId = maxId + 1;
    res.json({ nextId: nextId.toString() });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/tickets/:id/special-close  — عدم تواجد أو خارج الاختصاص
router.post("/:id/special-close", requireAuth, async (req: AuthRequest, res) => {
  const { closeType, notes, skipAutoSend } = req.body as { closeType: 'absent' | 'out_of_scope'; notes?: string; skipAutoSend?: boolean };
  if (!['absent', 'out_of_scope'].includes(closeType)) {
    res.status(400).json({ error: "closeType غير صالح" }); return;
  }
  const status = closeType;
  try {
    const uid = req.uid!;
    
    // جلب بيانات التذكرة والعميل قبل الإغلاق
    const ticketInfo = await prisma.ticket.findUnique({
      where: { id: req.params.id },
      include: {
        client: { select: { phone: true, name: true } },
        unit:   { select: { unitNumber: true } },
      }
    });

    if (!ticketInfo) {
      res.status(404).json({ error: "التذكرة غير موجودة" }); return;
    }
    if (['closed', 'completed', 'absent', 'out_of_scope'].includes(ticketInfo.status)) {
      res.status(409).json({ error: 'التذكرة مغلقة بالفعل ولا يمكن تغيير سبب إغلاقها', code: 'TICKET_ALREADY_TERMINAL' });
      return;
    }

    const actor = await prisma.user.findUnique({where: {uid}, include: {projects: {select: {id: true}}}});
    if (!actor || actor.disabled || (actor.role !== 'admin' && !actor.projects.some(p => p.id === ticketInfo.projectId)) || (actor.role === 'supervisor' && !ticketInfo.assignedSupervisorIds.includes(uid))) {res.status(403).json({error: 'Forbidden'}); return;}
    if (ticketInfo.assignedSupervisorIds.length > 1 || closures(ticketInfo.supervisorClosures).length) {res.status(409).json({error: 'SHARED_TICKET_REQUIRES_CLOSURE_ENDPOINT'}); return;}

    // محاولة إرسال الرسالة أولاً إذا كانت الخدمة مفعلة
    if (!skipAutoSend && await shouldAutoSendWA(uid)) {
      const phone = ticketInfo.client?.phone;
      if (phone) {
        let msg = '';
        if (closeType === 'absent') {
          msg = await buildAbsentMsg({ ticketId: ticketInfo.ticketId, clientName: ticketInfo.client?.name || '', description: ticketInfo.description || '', unitNumber: ticketInfo.unit?.unitNumber || '' });
        } else {
          msg = await buildOutOfScopeMsg({ ticketId: ticketInfo.ticketId, clientName: ticketInfo.client?.name || '', description: ticketInfo.description || '', unitNumber: ticketInfo.unit?.unitNumber || '' });
        }
        
        const sendResult = await sendWAText(uid, phone, msg);
        if (!sendResult.sent && sendResult.error === 'NOT_ON_WHATSAPP') {
          res.status(400).json({ error: "تعذر إغلاق التذكرة: رقم العميل غير مسجل في الواتساب. يرجى تصحيح الرقم أو تغيير الحالة يدوياً." });
          return;
        } else if (!sendResult.sent && sendResult.error === 'NOT_CONNECTED') {
          res.status(400).json({ error: "تعذر إغلاق التذكرة: خدمة الواتساب غير متصلة. يرجى توصيل الواتساب أو الإغلاق يدوياً." });
          return;
        }
      } else {
        res.status(400).json({ error: "لا يوجد رقم هاتف مسجل للعميل. يرجى إضافة رقم أو تغيير الحالة يدوياً." });
        return;
      }
    }

    const now = new Date();
    const assignedRoleIds = [...new Set(ticketInfo.assignedSupervisorIds || [])];
    const priorClosures = closures(ticketInfo.supervisorClosures);
    const reason = closeType === 'absent' ? 'عدم تواجد' : 'سوء استخدام / خارج الاختصاص';
    const nextClosures = [
      ...priorClosures,
      ...assignedRoleIds.map(supervisorUid => ({
        supervisorUid,
        completedAt: now.toISOString(),
        completedByUid: uid,
        notes: notes || reason,
        items: [],
      })),
    ];
    const existingRoleStatuses = ticketInfo.supervisorStatuses &&
      typeof ticketInfo.supervisorStatuses === 'object' &&
      !Array.isArray(ticketInfo.supervisorStatuses)
        ? ticketInfo.supervisorStatuses as Record<string, string>
        : {};
    const nextRoleStatuses = {
      ...existingRoleStatuses,
      ...Object.fromEntries(assignedRoleIds.map(supervisorUid => [supervisorUid, status])),
    };
    const ticket = await prisma.ticket.update({
      where: { id: req.params.id },
      data: {
        status,
        closureNotes: notes || reason,
        closedAt: now,
        assignedSupervisorIds: [],
        supervisorClosures: nextClosures,
        supervisorStatuses: nextRoleStatuses,
      },
      select: { id: true, ticketId: true, clientId: true, description: true, unitId: true, status: true, appointmentId: true },
    });

    await prisma.ticketAudit.create({
      data: {
        ticketId: ticket.id,
        field: 'status',
        oldValue: ticketInfo.status,
        newValue: status,
        changedBy: uid,
      },
    });
    if (assignedRoleIds.length > 0) {
      await prisma.ticketAudit.create({
        data: {
          ticketId: ticket.id,
          field: 'إغلاق خاص',
          oldValue: null,
          newValue: JSON.stringify({
            targetSupervisorUid: assignedRoleIds[0],
            requestedStatus: status,
          }),
          changedBy: uid,
        },
      });
    }

    await maybeAutoFinishAppointment((ticket as any).appointmentId);

    res.json({ ok: true, status });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/tickets/:id
router.get("/:id", requireAuth, async (req: AuthRequest, res) => {
  const role = await getRequesterRole(req.uid!);
  const currentUser = await prisma.user.findUnique({
    where: { uid: req.uid! },
    select: { projects: { select: { id: true } } }
  });
  const userProjectIds = currentUser?.projects.map(p => p.id) || [];

  const ticket = await prisma.ticket.findUnique({
    where: { id: req.params.id },
    include: {
      unit:          { select: { id: true, unitNumber: true, block: { select: { blockNumber: true } } } },
      client:        { select: { id: true, name: true, phone: true } },
      project:       { select: { id: true, abbreviation: true } },
      contractor:    { select: { name: true } },
      ticketSubType: { select: { id: true, nameAr: true } },
    },
  });
  if (!ticket) { res.status(404).json({ error: "Not found" }); return; }

  if (role !== "admin" && ticket.projectId && !userProjectIds.includes(ticket.projectId)) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }
  // Project membership above grants read-only visibility to every project ticket.
  // Mutating actions still enforce supervisor assignment in their own handlers.
  const [enriched] = await enrichTickets([ticket]);
  res.json({ ...enriched, globalStatus: ticket.status,
    ...(role === 'supervisor' ? {
      status: personalTicketStatus(ticket, req.uid!),
      ...workDetailForSupervisor(ticket, req.uid!),
      ...(!ticket.assignedSupervisorIds.includes(req.uid!) &&
          closures(ticket.supervisorClosures).some(h => h.supervisorUid === req.uid!)
        ? {closedAt: closures(ticket.supervisorClosures).find(h => h.supervisorUid === req.uid!)?.completedAt}
        : {}),
    } : {}),
    subTypeName: (ticket as any).ticketSubType?.nameAr ?? null });
});

// POST /api/tickets
router.post("/", requireAuth, async (req, res) => {
  const data = req.body;
  try {
    const projectId = asTrimmedString(data.projectId);
    const clientId = asTrimmedString(data.clientId);

    if (!projectId) {
      res.status(400).json({ error: "يجب تحديد المشروع لإنشاء التذكرة" });
      return;
    }

    // ============================================================
    // STRICT PROJECT / UNIT / CLIENT VALIDATION
    // unitId is the ONLY source of the ticket unit.
    // unitNumber is display/reference data only and MUST NOT resolve
    // or change the Unit relation.
    // ============================================================

    const resolvedUnitId = asTrimmedString(data.unitId);

    if (!resolvedUnitId) {
      res.status(400).json({
        error: "يجب تحديد الوحدة لإنشاء التذكرة",
        code: "UNIT_REQUIRED",
      });
      return;
    }

    // Unit MUST exist and belong to the requested project.
    const unitCheck = await prisma.unit.findUnique({
      where: { id: resolvedUnitId },
      select: {
        id: true,
        unitNumber: true,
        projectId: true,
      },
    });

    if (!unitCheck) {
      res.status(400).json({
        error: "الوحدة المحددة غير موجودة",
        code: "UNIT_NOT_FOUND",
      });
      return;
    }

    if (unitCheck.projectId !== projectId) {
      res.status(400).json({
        error: "الوحدة المحددة لا تتبع المشروع المحدد",
        code: "UNIT_PROJECT_MISMATCH",
      });
      return;
    }

    // If a client is supplied, it MUST be linked to this exact Unit.
    if (clientId) {
      const clientUnit = await prisma.clientUnit.findFirst({
        where: {
          clientId,
          unitId: resolvedUnitId,
        },
        select: {
          clientId: true,
          unitId: true,
        },
      });

      if (!clientUnit) {
        res.status(400).json({
          error: "العميل المحدد غير مرتبط بالوحدة المحددة",
          code: "CLIENT_UNIT_MISMATCH",
        });
        return;
      }
    }

    const assignedSupervisorIds = uniqueStringList(data.assignedSupervisorIds);

    let priority = 3;
    if (data.priority !== undefined) {
      const parsed = parseInt(data.priority, 10);
      priority = isNaN(parsed) ? 3 : parsed;
    }

    // حل typeId تلقائيًا من key
    const typeKey = data.type || "general";
    const typeRecord = await prisma.ticketType.findFirst({ where: { key: typeKey }, select: { id: true } });

    const ticketIdToUse = normalizeTicketId(data.ticketId || String(Date.now()).slice(-6));

    const existingTicket = await prisma.ticket.findUnique({
      where: { ticketId: ticketIdToUse },
      select: { id: true }
    });

    if (existingTicket) {
      res.status(400).json({ error: `رقم التذكرة (${ticketIdToUse}) مستخدم مسبقاً. يرجى اختيار رقم آخر أو تركه فارغاً ليتم توليده تلقائياً.` });
      return;
    }

    const ticket = await prisma.ticket.create({
      data: {
        ticketId: ticketIdToUse,
        projectId, unitId: resolvedUnitId || null, clientId: clientId || null,
        issuedAt: data.issuedAt || null,
        description: data.description,
        type: typeKey,
        typeId: data.typeId || typeRecord?.id || null,
        status: data.status || "open", priority,
        assigneeName: data.assigneeName || null,
        assignedSupervisorIds,
        detectedTypes: uniqueStringList(data.detectedTypes),
        closureNotes: data.closureNotes || null,
        maintenanceItems: data.maintenanceItems ?? undefined,
        closedAt: data.closedAt ? new Date(data.closedAt) : null,
      },
      include: {
        unit:       { select: { id: true, unitNumber: true, block: { select: { blockNumber: true } } } },
        client:     { select: { id: true, name: true, phone: true } },
        project:    { select: { id: true, abbreviation: true } },
        contractor: { select: { name: true } },
      },
    });

    const hasManualSups = assignedSupervisorIds.length > 0;

    const description = (data.description || "").trim();
    if (description.length >= 5) {
      classifyInBackground(description, ticket.id, projectId, hasManualSups).catch(() => {});
    }

    const senderUid = (req as AuthRequest).uid;
    // بناءً على طلب المستخدم: تم إيقاف إرسال رسالة الترحيب التلقائية عند إنشاء التذكرة
    // if (senderUid) autoSendOpening(senderUid, ticket).catch(() => {});

    const [enrichedTicket] = await enrichTickets([ticket]);
    getIO().emit("ticket:created", enrichedTicket);
    res.status(201).json(enrichedTicket);
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// POST /api/tickets/bulk
router.post("/bulk", requireAuth, async (req, res) => {
  const tickets: any[] = req.body.tickets;
  if (!Array.isArray(tickets)) { res.status(400).json({ error: "tickets must be array" }); return; }
  try {
    // جلب خريطة typeId مرة واحدة لكل الطلب
    const allTicketTypes = await prisma.ticketType.findMany({ select: { id: true, key: true } });
    const typeIdMap = new Map(allTicketTypes.map(t => [t.key, t.id]));

    const now = Date.now();
    const normalized = tickets.map((t, index) => {
      const assignedSupervisorIds = uniqueStringList(t.assignedSupervisorIds);

      let priority = 3;
      if (t.priority !== undefined) {
        const parsed = parseInt(t.priority, 10);
        priority = isNaN(parsed) ? 3 : parsed;
      }

      return {
        index,
        ticketId: normalizeTicketId(t.ticketId || String(now + Math.random()).slice(-6)),
        projectId: asTrimmedString(t.projectId) || "",
        unitId: asTrimmedString(t.unitId) || null,
        clientId: asTrimmedString(t.clientId) || "",
        issuedAt: t.issuedAt || null,
        description: t.description, type: t.type || "general",
        typeId:   (t.typeId   && typeof t.typeId   === 'string' && t.typeId.length > 0) ? t.typeId   : (typeIdMap.get(t.type) || null),
        subTypeId:(t.subTypeId && typeof t.subTypeId === 'string' && t.subTypeId.length > 0) ? t.subTypeId : null,
        status: normalizeTicketStatus(t.status || "open"), priority,
        assigneeName: t.assigneeName || null,
        assignedSupervisorIds,
        detectedTypes: uniqueStringList(t.detectedTypes),
        closedAt: t.closedAt ? new Date(t.closedAt) : null,
        closureNotes: t.closureNotes || null,
      };
    });

    // ============================================================
    // STRICT BULK PROJECT / UNIT / CLIENT VALIDATION
    // unitId is the ONLY source of the ticket unit.
    // unitNumber MUST NOT be used for resolving the Unit.
    // Every imported ticket MUST have:
    //   1) projectId
    //   2) unitId belonging to that project
    //   3) clientId linked to that exact unit
    // ============================================================

    const invalidRefs: any[] = [];

    const unitCache = new Map<string, { exists: boolean; projectId?: string }>();
    const clientUnitCache = new Map<string, boolean>();

    for (const t of normalized) {
      let valid = true;
      let reason = "";

      if (!t.projectId) {
        valid = false;
        reason = "PROJECT_REQUIRED";
      } else if (!t.unitId) {
        valid = false;
        reason = "UNIT_REQUIRED";
      } else {
        // Validate Unit existence + exact project ownership.
        let unitCheck = unitCache.get(t.unitId);

        if (!unitCheck) {
          const unit = await prisma.unit.findUnique({
            where: { id: t.unitId },
            select: {
              id: true,
              projectId: true,
            },
          });

          unitCheck = {
            exists: !!unit,
            projectId: unit?.projectId,
          };

          unitCache.set(t.unitId, unitCheck);
        }

        if (!unitCheck.exists) {
          valid = false;
          reason = "UNIT_NOT_FOUND";
        } else if (unitCheck.projectId !== t.projectId) {
          valid = false;
          reason = "UNIT_PROJECT_MISMATCH";
        }
      }

      // Client MUST be linked to the EXACT Unit.
      if (valid && t.clientId) {
        const cacheKey = `${t.clientId}:${t.unitId}`;

        let clientLinked = clientUnitCache.get(cacheKey);

        if (clientLinked === undefined) {
          const clientUnit = await prisma.clientUnit.findFirst({
            where: {
              clientId: t.clientId,
              unitId: t.unitId,
            },
            select: { id: true },
          });

          clientLinked = !!clientUnit;
          clientUnitCache.set(cacheKey, clientLinked);
        }

        if (!clientLinked) {
          valid = false;
          reason = "CLIENT_UNIT_MISMATCH";
        }
      } else if (valid && !t.clientId) {
        valid = false;
        reason = "CLIENT_REQUIRED";
      }

      if (!valid) {
        invalidRefs.push({
          ...t,
          validationError: reason,
        });
      }
    }

    if (invalidRefs.length > 0) {
      const sample = invalidRefs
        .slice(0, 10)
        .map(t => `${t.ticketId || `row-${t.index + 1}`}:${t.validationError}`)
        .join(", ");

      res.status(400).json({
        error: `هناك ${invalidRefs.length} تذاكر تحتوي على مراجع مشروع/وحدة/عميل غير صحيحة`,
        code: "BULK_REFERENCE_VALIDATION_FAILED",
        samples: sample,
      });
      return;
    }

    const created = await prisma.ticket.createMany({
      data: normalized.map(t => ({
        ticketId: t.ticketId,
        projectId: t.projectId, unitId: t.unitId || null, clientId: t.clientId || null,
        issuedAt: t.issuedAt, description: t.description,
        type: t.type, typeId: t.typeId, subTypeId: t.subTypeId,
        status: t.status, priority: t.priority,
        assigneeName: t.assigneeName,
        assignedSupervisorIds: t.assignedSupervisorIds, detectedTypes: t.detectedTypes,
        closedAt: t.closedAt,
        closureNotes: t.closureNotes,
      })),
      skipDuplicates: true,
    });

    if (created.count > 0) {
      const ticketIds = normalized.map(t => t.ticketId);
      const createdTickets = await prisma.ticket.findMany({
        where: { ticketId: { in: ticketIds } },
        select: { id: true, description: true, projectId: true, type: true },
        take: tickets.length,
      });

      // نصنف في الخلفية فقط التذاكر غير المصنفة — بتزامن محدود لتفادي تحميل زائد على Gemini/ML
      const toClassify = createdTickets.filter(t => t.type === "unclassified" && (t.description || "").trim().length >= 5);
      if (toClassify.length > 0) {
        bulkClassifyInBackground(toClassify).catch(() => {});
      }
    }

    res.status(201).json({ count: created.count });
  } catch (err: any) {
    console.error("Bulk import error:", err);
    res.status(400).json({ error: err.message });
  }
});

// PUT /api/tickets/:id
router.put("/:id", requireAuth, async (req: AuthRequest, res) => {
  const data = req.body;
  try {
    // ============================================================
    // STRICT UNIT / CLIENT VALIDATION
    // unitId is the ONLY source of the ticket unit.
    // Any unit/client change must preserve project consistency.
    // ============================================================

    const existingForValidation = await prisma.ticket.findUnique({
      where: { id: req.params.id },
      select: {
        projectId: true,
        unitId: true,
        clientId: true,
        assignedSupervisorIds: true,
        supervisorClosures: true,
      },
    });

    if (!existingForValidation) {
      res.status(404).json({ error: "التذكرة غير موجودة", code: "TICKET_NOT_FOUND" });
      return;
    }

    const actor = await prisma.user.findUnique({where: {uid: req.uid!}, include: {projects: {select: {id: true}}}});
    if (!actor || actor.disabled || (actor.role !== 'admin' && !actor.projects.some(p => p.id === existingForValidation.projectId))) {
      res.status(403).json({error: 'Forbidden'}); return;
    }
    const supervisorCurrentlyAssigned = existingForValidation.assignedSupervisorIds.includes(req.uid!);
    const supervisorHasRole = supervisorCurrentlyAssigned ||
      closures(existingForValidation.supervisorClosures).some(h => h.supervisorUid === req.uid!);
    const requestedStatus = data.status !== undefined ? normalizeTicketStatus(data.status) : undefined;
    const isSupervisorWorkStatus = requestedStatus === 'contractor' || requestedStatus === 'note';
    const hasSupervisorWorkDetails = data.contractorId !== undefined || data.contractorNote !== undefined;
    if (actor.role === 'supervisor' && (!supervisorHasRole ||
        (data.assignedSupervisorIds !== undefined && !canEditTicketSupervisors(actor.role, req.uid!, existingForValidation.assignedSupervisorIds)) ||
        data.assignedSupervisorId !== undefined ||
        (data.assigneeName !== undefined && data.assignedSupervisorIds === undefined) ||
        data.closedAt !== undefined ||
        data.unitId !== undefined || data.clientId !== undefined ||
        (hasSupervisorWorkDetails && !isSupervisorWorkStatus) ||
        data.type !== undefined || data.detectedTypes !== undefined ||
        data.detectedSubTypeIds !== undefined)) {
      res.status(403).json({error: 'تعديل المشرفين متاح للمشرف المسند حاليًا للتذكرة فقط. ولا يمكنك تعديل الوحدة أو العميل أو التصنيف.'}); return;
    }
    if (actor.role === 'supervisor' && requestedStatus === 'contractor' &&
        (typeof data.contractorId !== 'string' || !data.contractorId.trim() ||
         (data.contractorNote !== undefined && data.contractorNote !== null))) {
      res.status(400).json({error: 'اختَر مقاولًا صالحًا قبل حفظ حالة المقاول.', code: 'CONTRACTOR_REQUIRED'}); return;
    }
    if (actor.role === 'supervisor' && requestedStatus === 'note' &&
        (typeof data.contractorNote !== 'string' || !data.contractorNote.trim() ||
         data.contractorNote.length > 4000 ||
         (data.contractorId !== undefined && data.contractorId !== null))) {
      res.status(400).json({error: 'اكتب ملاحظة صحيحة لا تتجاوز 4000 حرف.', code: 'NOTE_REQUIRED'}); return;
    }
    if (actor.role === 'supervisor' && hasSupervisorWorkDetails && !isSupervisorWorkStatus) {
      res.status(400).json({error: 'بيانات المقاول والملاحظة يجب أن تكون مرتبطة بحالة المقاول أو الملاحظة.'}); return;
    }
    if (actor.role === 'engineer' && data.status !== undefined &&
        ['closed', 'completed'].includes(normalizeTicketStatus(data.status))) {
      res.status(409).json({error: 'اختَر أدوار المشرفين من مسار الإغلاق؛ تغيير الحالة المباشر متاح للأدمن.', code: 'USE_CLOSURE_ENDPOINT'}); return;
    }
    if (actor.role === 'supervisor' && data.closureNotes !== undefined &&
        (typeof data.closureNotes !== 'string' || data.closureNotes.length > 10000)) {
      res.status(400).json({error: 'ملاحظات الإغلاق غير صالحة أو أطول من الحد المسموح.'}); return;
    }
    if (actor.role === 'supervisor' && data.maintenanceItems !== undefined &&
        (!Array.isArray(data.maintenanceItems) || data.maintenanceItems.length > 100 ||
         data.maintenanceItems.some((item: any) => !item || typeof item !== 'object' ||
           typeof item.description !== 'string' || item.description.length > 1000 ||
           (item.status !== undefined && typeof item.status !== 'string')))) {
      res.status(400).json({error: 'بنود الصيانة غير صالحة.'}); return;
    }
    if (existingForValidation.assignedSupervisorIds.length > 1 && data.closedAt) {
      res.status(409).json({error: 'SHARED_TICKET_REQUIRES_CLOSURE_ENDPOINT'}); return;
    }
    const effectiveProjectId = existingForValidation.projectId;
    const effectiveUnitId =
      data.unitId !== undefined
        ? asTrimmedString(data.unitId)
        : existingForValidation.unitId;

    const effectiveClientId =
      data.clientId !== undefined
        ? asTrimmedString(data.clientId)
        : existingForValidation.clientId;

    // Every ticket MUST have a Unit.
    if (!effectiveUnitId) {
      res.status(400).json({
        error: "لا يمكن أن تكون التذكرة بدون وحدة",
        code: "UNIT_REQUIRED",
      });
      return;
    }

    // Unit MUST exist and belong to the ticket project.
    const unitCheck = await prisma.unit.findUnique({
      where: { id: effectiveUnitId },
      select: {
        id: true,
        unitNumber: true,
        projectId: true,
      },
    });

    if (!unitCheck) {
      res.status(400).json({
        error: "الوحدة المحددة غير موجودة",
        code: "UNIT_NOT_FOUND",
      });
      return;
    }

    if (unitCheck.projectId !== effectiveProjectId) {
      res.status(400).json({
        error: "الوحدة المحددة لا تتبع مشروع التذكرة",
        code: "UNIT_PROJECT_MISMATCH",
      });
      return;
    }

    // Client, when present, MUST be linked to this exact Unit.
    if (effectiveClientId) {
      const clientUnit = await prisma.clientUnit.findFirst({
        where: {
          clientId: effectiveClientId,
          unitId: effectiveUnitId,
        },
        select: {
          clientId: true,
          unitId: true,
        },
      });

      if (!clientUnit) {
        res.status(400).json({
          error: "العميل المحدد غير مرتبط بالوحدة المحددة",
          code: "CLIENT_UNIT_MISMATCH",
        });
        return;
      }
    }

    // ── Build base update payload ──────────────────────────────────────────
    const normalizedStatus = data.status !== undefined
      ? normalizeTicketStatus(data.status)
      : undefined;

    const updatePayload: Record<string, any> = {
      status:                normalizedStatus,
      priority:              data.priority !== undefined ? Number(data.priority) : undefined,
      assigneeName:          data.assigneeName         ?? undefined,
      assignedSupervisorIds: data.assignedSupervisorIds
        ? uniqueStringList(data.assignedSupervisorIds)
        : undefined,
      closureNotes:          data.closureNotes         ?? undefined,
      maintenanceItems:      data.maintenanceItems     ?? undefined,
      closedAt:              data.closedAt !== undefined
        ? (data.closedAt ? new Date(data.closedAt) : null)
        : normalizedStatus && ['closed', 'completed', 'absent', 'out_of_scope'].includes(normalizedStatus) ? new Date()
        : normalizedStatus !== undefined ? null
        : undefined,
      description:           data.description          ?? undefined,
      type:                  data.type                 ?? undefined,
      detectedTypes:         data.detectedTypes !== undefined ? uniqueStringList(data.detectedTypes) : undefined,
      detectedSubTypeIds:    data.detectedSubTypeIds !== undefined ? uniqueStringList(data.detectedSubTypeIds) : undefined,
      clientId:              data.clientId             ?? undefined,
      unitId:                data.unitId               ?? undefined,
      // null intentionally clears a previous contractor/note; `??` used to
      // turn null into undefined and left stale contractor data behind.
      contractorId:          data.contractorId !== undefined ? data.contractorId : undefined,
      contractorNote:        data.contractorNote !== undefined ? data.contractorNote : undefined,
    };

    // ── Auto-reassign supervisor when classification changes ───────────────
    const typeChanged = data.type !== undefined || data.detectedTypes !== undefined;
    const supervisorExplicit = data.assignedSupervisorIds !== undefined;

    if (typeChanged && !supervisorExplicit) {
      const existing = await prisma.ticket.findUnique({
        where: { id: req.params.id },
        select: { projectId: true, type: true },
      });

      const newTypes: string[] = data.detectedTypes?.length
        ? data.detectedTypes
        : data.type && data.type !== "unclassified"
          ? [data.type]
          : [];

      if (existing?.projectId && newTypes.length > 0) {
        try {
          const typeToSpecialty = await buildTypeToSpecialtyMap();
          const specialties     = [...new Set(newTypes.map((t) => typeToSpecialty[t] || "general"))];
          const supervisors     = await findSupervisorsDB(existing.projectId, specialties);

          updatePayload.assignedSupervisorIds = supervisors.map((s) => s.id);
          if (data.contractorId === undefined && data.contractorNote === undefined) updatePayload.assigneeName = supervisors.map(supervisor => supervisor.name).filter(Boolean).join("، ") || null;
        } catch { /* non-fatal */ }
      }
    }

    if (updatePayload.assignedSupervisorIds !== undefined) {
      const ids = uniqueStringList(updatePayload.assignedSupervisorIds);
      if (ids.length !== updatePayload.assignedSupervisorIds.length) {
        res.status(400).json({error: 'قائمة المشرفين تحتوي على معرفات مكررة أو غير صالحة.', code: 'INVALID_SUPERVISOR_IDS'});
        return;
      }
      if (ids.length > 0) {
        const valid = await prisma.user.findMany({
          where: {
            uid: {in: ids},
            role: 'supervisor',
            disabled: false,
            projects: {some: {id: existingForValidation.projectId || ''}},
          },
          select: {uid: true, displayName: true},
        });
        if (valid.length !== ids.length) {
          res.status(400).json({error: 'كل المشرفين المختارين يجب أن يكونوا نشطين ومن نفس مشروع التذكرة.', code: 'SUPERVISOR_PROJECT_MISMATCH'});
          return;
        }
        if (actor.role === 'supervisor') {
          updatePayload.assigneeName = valid.map(supervisor => supervisor.displayName).filter(Boolean).join('، ') || null;
        }
      } else if (actor.role === 'supervisor') {
        updatePayload.assigneeName = null;
      }
      updatePayload.assignedSupervisorIds = ids;
    }

    // ── Fetch old values for audit trail ────────────────────────────────────
    const oldTicket = await prisma.ticket.findUnique({
      where: { id: req.params.id },
      select: { status: true, type: true, assignedSupervisorIds: true, priority: true,
        closureNotes: true, maintenanceItems: true, contractorId: true,
        contractorNote: true, supervisorWorkDetails: true },
    });

    const ticket = await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "Ticket" WHERE id = ${req.params.id} FOR UPDATE`;
      const current = await tx.ticket.findUniqueOrThrow({where: {id: req.params.id}});
      if ((normalizedStatus !== undefined || updatePayload.assignedSupervisorIds !== undefined) &&
          await tx.ticketClosureApproval.findFirst({
            where: { status: 'pending', ticketIds: { has: current.id } }, select: {id: true},
          })) throw new Error('CLOSURE_APPROVAL_PENDING');
      // Special terminal status updates are only valid for non-shared tickets.
      // Shared responsibility must go through the per-supervisor closure workflow.
      if (actor.role !== 'admin' && normalizedStatus && ['absent', 'out_of_scope'].includes(normalizedStatus) &&
          (current.assignedSupervisorIds.length > 1 || closures(current.supervisorClosures).length > 0)) {
        throw new Error('SHARED_TICKET_REQUIRES_CLOSURE_ENDPOINT');
      }
      if (!supervisorExplicit && updatePayload.assignedSupervisorIds) updatePayload.assignedSupervisorIds = updatePayload.assignedSupervisorIds.filter((id: string) => !closures(current.supervisorClosures).some(h => h.supervisorUid === id));
      if (actor.role !== 'admin' && ['closed', 'completed', 'absent', 'out_of_scope'].includes(current.status) && updatePayload.assignedSupervisorIds && !normalizedStatus) throw new Error('REOPEN_STATUS_REQUIRED');
      if (actor.role === 'supervisor' &&
          !current.assignedSupervisorIds.includes(req.uid!) &&
          !closures(current.supervisorClosures).some(h => h.supervisorUid === req.uid!)) {
        throw new Error('SUPERVISOR_NOT_ACTIVE');
      }
      // A normal edit must never overwrite every supervisor's status on a
      // shared ticket. Their roles are changed through the internal status
      // action, where management explicitly chooses one supervisor.
      if (normalizedStatus && actor.role === 'supervisor') {
        const statusPlan = planBulkStatus(actor, current, normalizedStatus);
        Object.assign(updatePayload, statusPlan);
        const roles = [...new Set([...current.assignedSupervisorIds,
          ...closures(current.supervisorClosures).map(h => h.supervisorUid)])];
        let workInfo: SupervisorWorkInfo | null = null;
        if (normalizedStatus === 'contractor') {
          const contractor = await tx.contractor.findUnique({
            where: {id: String(data.contractorId).trim()},
            select: {id: true, name: true, assignments: {select: {projectId: true}}},
          });
          if (!contractor || !contractor.assignments.some(a => a.projectId === current.projectId)) {
            throw new Error('المقاول المحدد غير مرتبط بمشروع التذكرة.');
          }
          workInfo = {
            contractorId: contractor.id, contractorName: contractor.name,
            contractorNote: null, assigneeName: contractor.name,
          };
        } else if (normalizedStatus === 'note') {
          workInfo = {
            contractorId: null, contractorName: null,
            contractorNote: String(data.contractorNote).trim(), assigneeName: 'ملاحظة',
          };
        }
        const assignment = planWorkAssignment(current.supervisorWorkDetails, req.uid!,
          roles.length > 1, workInfo);
        updatePayload.supervisorWorkDetails = assignment.details;
        // Shared tickets keep legacy columns untouched; each role owns its own details.
        delete updatePayload.contractorId;
        delete updatePayload.contractorNote;
        Object.assign(updatePayload, assignment.legacy);
      } else if (normalizedStatus && actor.role !== 'admin' &&
          [...new Set([...current.assignedSupervisorIds,
            ...closures(current.supervisorClosures).map(h => h.supervisorUid)])].length > 1) {
        if (current.status !== normalizedStatus) throw new Error('SUPERVISOR_TARGET_REQUIRED');
        updatePayload.status = undefined;
      }
      if (['closed', 'completed', 'absent', 'out_of_scope'].includes(current.status) && normalizedStatus && !['closed', 'completed', 'absent', 'out_of_scope'].includes(normalizedStatus) && actor.role !== 'admin' && actor.role !== 'engineer') throw new Error('FORBIDDEN');
      if (['closed', 'completed', 'absent', 'out_of_scope'].includes(current.status) && normalizedStatus && !['closed', 'completed', 'absent', 'out_of_scope'].includes(normalizedStatus)) {
        updatePayload.closedAt = null;
        updatePayload.supervisorClosures = [];
        updatePayload.supervisorStatuses = {};
        if (!supervisorExplicit) updatePayload.assignedSupervisorIds = [...new Set([...current.assignedSupervisorIds, ...closures(current.supervisorClosures).map(h => h.supervisorUid)])];
      }
      if (normalizedStatus && ['absent', 'out_of_scope'].includes(normalizedStatus) && actor.role !== 'admin') {
        checkBulkStatusAccess(actor, [current], 1);
        Object.assign(updatePayload, planBulkStatus(actor, current, normalizedStatus));
      }

      // Admin status changes from the edit dialog are global, internal-only
      // transitions. A terminal status completes every currently active role
      // without generating a customer report or bypassing the closure audit.
      if (actor.role === 'admin' && normalizedStatus &&
          ['closed', 'completed', 'absent', 'out_of_scope'].includes(normalizedStatus)) {
        Object.assign(updatePayload, planAdminGlobalStatus(current, normalizedStatus, req.uid!));
      }

      return tx.ticket.update({where: {id: req.params.id}, data: updatePayload});
    });

    // ── Log audit entries ────────────────────────────────────────────────────
    if (req.uid && oldTicket) {
      const AUDIT_FIELDS: Record<string, string> = {
        status: 'الحالة', type: 'التصنيف', priority: 'الأولوية',
      };
      const auditRows: { ticketId: string; field: string; oldValue: string | null; newValue: string | null; changedBy: string }[] = [];
      for (const [key, label] of Object.entries(AUDIT_FIELDS)) {
        const oldVal = String((oldTicket as any)[key] ?? '');
        const newVal = String((updatePayload as any)[key] ?? (oldTicket as any)[key] ?? '');
        if (updatePayload[key] !== undefined && oldVal !== newVal) {
          auditRows.push({ ticketId: ticket.id, field: label, oldValue: oldVal || null, newValue: newVal || null, changedBy: req.uid });
        }
      }
      // audit supervisor change via array comparison
      for (const [key, label] of [
        ['closureNotes', 'ملاحظات الإغلاق'],
        ['maintenanceItems', 'بنود الصيانة'],
        ['supervisorWorkDetails', 'بيانات المقاول والملاحظات حسب المشرف'],
      ] as const) {
        if (updatePayload[key] !== undefined) {
          const oldVal = JSON.stringify((oldTicket as any)[key] ?? null);
          const newVal = JSON.stringify(updatePayload[key] ?? null);
          if (oldVal !== newVal) auditRows.push({
            ticketId: ticket.id, field: label, oldValue: oldVal, newValue: newVal, changedBy: req.uid,
          });
        }
      }
      if (updatePayload.assignedSupervisorIds !== undefined) {
        const oldSups = JSON.stringify(oldTicket.assignedSupervisorIds ?? []);
        const newSups = JSON.stringify(updatePayload.assignedSupervisorIds);
        if (oldSups !== newSups) {
          auditRows.push({ ticketId: ticket.id, field: 'المشرف', oldValue: oldSups, newValue: newSups, changedBy: req.uid });
        }
      }
      if (auditRows.length > 0) {
        prisma.ticketAudit.createMany({ data: auditRows }).catch(() => {});
      }
    }

    // ── Learn from manual classification ─────────────────────────────────────
    if (data.type && oldTicket?.type && data.type !== oldTicket.type && ticket.description) {
      import('../classifier/gemini.js').then(m => {
        m.learnFromGeminiResult(ticket.description!, [data.type!]).catch(() => {});
      }).catch(() => {});
    }

    const closingStatuses: TicketStatus[] = ['closed', 'completed'];
    if (normalizedStatus && closingStatuses.includes(normalizedStatus) && req.uid) {
      // autoSendClosing(req.uid, ticket).catch(() => {});
    }

    if (normalizedStatus && normalizedStatus !== oldTicket?.status) {
      await maybeAutoFinishAppointment((ticket as any).appointmentId);
    }

    // ── إشعار المشرفين الآخرين عند تحديد موعد ──────────────────────────────
    const apptChanged = data.appointmentId !== undefined &&
      data.appointmentId !== (oldTicket as any)?.appointmentId;

    if (apptChanged && data.appointmentId && ticket.assignedSupervisorIds?.length) {
      const senderUid = req.uid!;
      const io = getIO();

      const [sender, appt, ticketWithUnit] = await Promise.all([
        prisma.user.findUnique({ where: { uid: senderUid }, select: { displayName: true } }).catch(() => null),
        prisma.appointment.findUnique({ where: { id: data.appointmentId }, select: { date: true, time: true } }).catch(() => null),
        prisma.ticket.findUnique({
          where: { id: ticket.id },
          include: {
            unit:    { select: { unitNumber: true } },
            client:  { select: { name: true } },
            project: { select: { abbreviation: true } },
          }
        }).catch(() => null),
      ]);

      const appointmentTime = appt ? `${appt.date}${appt.time ? ' ' + appt.time : ''}` : null;
      const unitNumber = ticketWithUnit?.unit?.unitNumber || '';
      const projAbbr   = ticketWithUnit?.project?.abbreviation || '';

      const refLabel = projAbbr && unitNumber ? `${projAbbr}-${unitNumber}` : unitNumber;
      for (const supId of ticket.assignedSupervisorIds) {
        if (supId === senderUid) continue;
        io.emit(`notification:supervisor:${supId}`, {
          type: 'appointment_set',
          ticketId: ticket.id,
          ticketRef: ticket.ticketId,
          clientName: ticketWithUnit?.client?.name || '',
          unitNumber,
          refNumber: refLabel,
          appointmentTime,
          setBy: sender?.displayName || 'مشرف',
          setByUid: senderUid,
          isShared: ticket.assignedSupervisorIds.length > 1,
        });
        createNotification(
          supId,
          'appointment_set',
          'موعد جديد',
          `تم تحديد موعد للتذكرة ${refLabel || ticket.ticketId}${appointmentTime ? ' — ' + appointmentTime : ''}`,
          ticket.id,
        ).catch(() => {});
      }
    }

    // ── إشعار المشرف عند تعيينه لتذكرة ─────────────────────────────────────
    if (updatePayload.assignedSupervisorIds !== undefined) {
      const oldIds: string[] = (oldTicket as any)?.assignedSupervisorIds ?? [];
      const newIds: string[] = updatePayload.assignedSupervisorIds as string[];
      const addedIds = newIds.filter((id: string) => !oldIds.includes(id));
      if (addedIds.length > 0) {
        const ticketRef = ticket.ticketId || ticket.id;
        for (const supId of addedIds) {
          createNotification(
            supId,
            'ticket_assigned',
            'تم تعيينك على تذكرة',
            `تم تعيينك مشرفاً على التذكرة ${ticketRef}`,
            ticket.id,
          ).catch(() => {});
        }
      }
    }

    const ticketWithRel = await prisma.ticket.findUnique({
      where: { id: ticket.id },
      include: {
        unit:       { select: { id: true, unitNumber: true, block: { select: { blockNumber: true } } } },
        client:     { select: { id: true, name: true, phone: true } },
        project:    { select: { id: true, abbreviation: true } },
        contractor: { select: { name: true } },
      },
    });
    const [enrichedResult] = await enrichTickets([ticketWithRel!]);
    res.json(enrichedResult);
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// PATCH /api/tickets/bulk-status
router.patch("/bulk-status", requireAuth, async (req: AuthRequest, res) => {
  const rawStatus = req.body?.status;
  const count = Array.isArray(req.body?.ids) ? req.body.ids.length : 0;
  try {
    const {ids, status, supervisorUid, contractorId, contractorNote} = req.body as {
      ids?: unknown; status?: unknown; supervisorUid?: unknown;
      contractorId?: unknown; contractorNote?: unknown;
    };
    if (supervisorUid !== undefined && (typeof supervisorUid !== 'string' || !supervisorUid.trim())) {
      throw new BulkStatusError('INVALID_SUPERVISOR_ID', 400, 'معرف المشرف غير صالح.');
    }
    if (!Array.isArray(ids) || !ids.length || ids.length > 200 || ids.some(id => typeof id !== 'string' || !id.trim())) {
      throw new BulkStatusError('INVALID_TICKET_IDS',400,'اختر من 1 إلى 200 تذكرة لتحديث الحالة.');
    }
    const uniqueIds = [...new Set(ids.map(id => id.trim()))];
    const normalizedStatus = normalizeTicketStatus(status);
    // No client-facing communication: status and contractor/note are internal.
    if (normalizedStatus === 'contractor' &&
        (typeof contractorId !== 'string' || !contractorId.trim())) {
      throw new BulkStatusError('CONTRACTOR_REQUIRED',400,'اختر المقاول أولًا.');
    }
    if (normalizedStatus === 'note' &&
        (typeof contractorNote !== 'string' || !contractorNote.trim() || contractorNote.length > 4000)) {
      throw new BulkStatusError('NOTE_REQUIRED',400,'اكتب ملاحظة صحيحة (حد أقصى 4000 حرف).');
    }
    if (contractorId !== undefined && contractorId !== null && typeof contractorId !== 'string') {
      throw new BulkStatusError('INVALID_CONTRACTOR_ID',400,'المقاول المحدد غير صالح.');
    }
    if (contractorNote !== undefined && contractorNote !== null && typeof contractorNote !== 'string') {
      throw new BulkStatusError('INVALID_CONTRACTOR_NOTE',400,'الملاحظة غير صالحة.');
    }
    // This endpoint only changes an internal ticket/role status. It never
    // generates closing reports, requests approvals or sends WhatsApp.
    const actor = await prisma.user.findUnique({where: {uid: req.uid!}, include: {projects: {select: {id: true}}}});
    const updated = await prisma.$transaction(async tx => {
      for (const id of [...uniqueIds].sort()) await tx.$queryRaw`SELECT id FROM "Ticket" WHERE id = ${id} FOR UPDATE`;
      const rows = await tx.ticket.findMany({
        where: {id: {in: uniqueIds}},
        select: {id: true, projectId: true, status: true, assignedSupervisorIds: true,
          supervisorClosures: true, supervisorStatuses: true,
          supervisorWorkDetails: true},
      });
      checkBulkStatusAccess(actor, rows, uniqueIds.length);
      const pending = await tx.ticketClosureApproval.findFirst({
        where: {status: 'pending', ticketIds: {hasSome: uniqueIds}},
        select: {id: true},
      });
      if (pending) throw new BulkStatusError('CLOSURE_APPROVAL_PENDING', 409,
        'هناك طلب موافقة على إغلاق إحدى التذاكر. يجب حسمه قبل تغيير الحالة.');
      const contractor = normalizedStatus === 'contractor'
        ? await tx.contractor.findUnique({
            where: {id: String(contractorId).trim()},
            select: {id: true, name: true,
              assignments: {select: {projectId: true}}},
          })
        : null;
      if (normalizedStatus === 'contractor' && (!contractor ||
          rows.some(row => !contractor.assignments.some(assignment =>
            assignment.projectId === row.projectId)))) {
        throw new BulkStatusError('CONTRACTOR_PROJECT_MISMATCH',400,
          'المقاول مش مرتبط بكل المشاريع المختارة. اختار تذاكر مشروع واحد ومقاول مرتبط بيه.');
      }
      for (const row of rows) {
        const data = planBulkStatus(actor!, row, normalizedStatus,
          typeof supervisorUid === 'string' ? supervisorUid : undefined);
        const roles = [...new Set([...row.assignedSupervisorIds,
          ...closures(row.supervisorClosures).map(h => h.supervisorUid)])];
        const targetUid = actor!.role === 'supervisor' ? actor!.uid :
          (typeof supervisorUid === 'string' ? supervisorUid : roles.length === 1 ? roles[0] : null);
        const info: SupervisorWorkInfo | null = normalizedStatus === 'contractor' ? {
          contractorId: contractor!.id, contractorName: contractor!.name,
          contractorNote: null, assigneeName: contractor!.name,
        } : normalizedStatus === 'note' ? {
          contractorId: null, contractorName: null,
          contractorNote: String(contractorNote).trim(), assigneeName: 'ملاحظة',
        } : null;
        const assignment = planWorkAssignment(row.supervisorWorkDetails,
          targetUid, roles.length > 1, info);
        await tx.ticket.update({where: {id: row.id}, data: {
          ...data, supervisorWorkDetails: assignment.details,
          ...assignment.legacy,
        }});
        await tx.ticketAudit.create({data: {
          ticketId: row.id,
          field: 'تغيير حالة داخلي بدون تقرير للعميل',
          changedBy: req.uid!,
          oldValue: JSON.stringify({
            globalStatus: row.status,
            supervisorStatuses: row.supervisorStatuses,
            active: row.assignedSupervisorIds,
            workDetails: row.supervisorWorkDetails,
          }),
          newValue: JSON.stringify({
            requestedStatus: normalizedStatus,
            targetSupervisorUid: targetUid,
            globalStatus: data.status,
            supervisorStatuses: data.supervisorStatuses,
            active: data.assignedSupervisorIds,
            workDetails: assignment.details,
            customerNotification: false,
          }),
        }});
      }
      return {count: rows.length};
    }, {timeout: 30000});
    console.info('[TicketsBulkStatus] updated', {uid: req.uid, role: actor?.role, count: updated.count, status: normalizedStatus});
    try {getIO()?.emit('tickets:updated', {ids: uniqueIds});}
    catch (error) {console.error('[TicketsBulkStatus] refresh notification failed', error);}
    res.json({count: updated.count, status: normalizedStatus});
  } catch (err) {
    const invalid = err instanceof Error && err.message.startsWith('INVALID_TICKET_STATUS');
    const error = err instanceof BulkStatusError ? err : new BulkStatusError(invalid ? 'INVALID_TICKET_STATUS' : 'BULK_STATUS_UPDATE_FAILED', invalid ? 400 : 500, invalid ? 'الحالة المختارة غير صالحة.' : 'تعذر تحديث الحالة؛ حاول مرة أخرى.');
    console.warn('[TicketsBulkStatus] rejected', {uid: req.uid, count, status: typeof rawStatus === 'string' ? rawStatus.slice(0,40) : undefined, code: error.code, httpStatus: error.httpStatus});
    if (error.httpStatus === 500) console.error('[TicketsBulkStatus] failed', err);
    res.status(error.httpStatus).json({error: error.message, code: error.code});
  }
});

// POST /api/tickets/bulk-update-imported
router.post("/bulk-update-imported", requireAuth, async (req, res) => {
  const { updates } = req.body as {
    updates: { id: string; status: any; closedAt?: string | null; type?: string; detectedTypes?: string[] }[]
  };
  if (!Array.isArray(updates)) { res.status(400).json({ error: "updates must be array" }); return; }
  try {
    const actor = await prisma.user.findUnique({where: {uid: (req as AuthRequest).uid!}, include: {projects: {select: {id: true}}}});
    if (!actor || actor.disabled || !['admin', 'engineer'].includes(actor.role)) {res.status(403).json({error: 'Forbidden'}); return;}
    const rows = await prisma.ticket.findMany({where: {id: {in: updates.map(u => u.id)}}, select: {projectId: true, assignedSupervisorIds: true, supervisorClosures: true}});
    if (rows.length !== new Set(updates.map(u => u.id)).size || rows.some(t => (actor.role !== 'admin' && !actor.projects.some(p => p.id === t.projectId)) || t.assignedSupervisorIds.length > 1 || closures(t.supervisorClosures).length > 0)) {res.status(409).json({error: 'SHARED_TICKET_IMPORT_UPDATE_FORBIDDEN'}); return;}

    // جلب typeId map مرة واحدة
    const allTypes = await prisma.ticketType.findMany({ select: { id: true, key: true } });
    const typeIdMap = new Map(allTypes.map(t => [t.key, t.id]));

    const updatePromises = updates.map(u =>
      prisma.ticket.update({
        where: { id: u.id },
        data: {
          status:        normalizeTicketStatus(u.status),
          closedAt:      u.closedAt ? new Date(u.closedAt) : null,
          ...(u.type && u.type !== 'unclassified' ? {
            type:          u.type,
            typeId:        typeIdMap.get(u.type) || null,
            detectedTypes: u.detectedTypes ?? [u.type],
          } : {}),
        },
      })
    );
    await Promise.all(updatePromises);
    res.json({ count: updates.length });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// POST /api/tickets/import-log — تسجيل نتائج كل عملية استيراد
router.post("/import-log", requireAuth, async (req, res) => {
  try {
    const log = req.body;
    const logEntry = {
      ...log,
      savedAt: new Date().toISOString(),
    };
    // حفظ في SystemSetting (آخر 50 استيراد)
    const existing = await prisma.systemSetting.findUnique({ where: { key: 'importHistory' } });
    const history: any[] = (existing?.value as any[]) || [];
    history.unshift(logEntry);
    const trimmed = history.slice(0, 50);
    await prisma.systemSetting.upsert({
      where: { key: 'importHistory' },
      create: { key: 'importHistory', value: trimmed },
      update: { value: trimmed },
    });
    // طباعة في اللوج للمتابعة الفورية
    console.log(
      `[Import] ${logEntry.project} | ` +
      `ملف: ${logEntry.fileRows} صف (${logEntry.uniqueInFile} فريد) | ` +
      `جديد: ${logEntry.newTickets} | ` +
      `موجود: ${logEntry.duplicatesFound} (تحديث حالة: ${logEntry.statusUpdates}, تصنيف: ${logEntry.typeUpdates}, بدون تغيير: ${logEntry.unchangedDuplicates}) | ` +
      `${logEntry.timestamp}`
    );
    res.json({ ok: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/tickets/auto-link
router.post("/auto-link", requireAuth, async (req, res) => {
  try {
    const { projectId } = req.body;
    const where: any = { clientId: null };
    if (projectId) where.projectId = projectId;

    const unlinkedTickets = await prisma.ticket.findMany({
      where,
      select: { id: true, projectId: true }
    });

    if (unlinkedTickets.length === 0) {
      return res.json({ count: 0, message: "لا توجد تذاكر غير مربوطة." });
    }

    const projectsToFetch = projectId ? [projectId] : [...new Set(unlinkedTickets.map(t => t.projectId))];
    const units = await prisma.unit.findMany({
      where: { projectId: { in: projectsToFetch } },
      include: { clients: { include: { client: true } } }
    });

    // Can't auto-link without unitId — log and skip
    let linkedCount = 0;
    for (const ticket of unlinkedTickets) {
      // Tickets without unitId but we have no unitId;
      // linkage must happen via unitId directly (this endpoint is now a no-op for orphan tickets)
      void ticket; void units;
    }

    res.json({ count: linkedCount, message: `تم ربط ${linkedCount} تذاكر بنجاح.` });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/tickets/:id
router.delete("/:id", requireAuth, requireAdmin, async (req, res) => {
  await prisma.ticket.delete({ where: { id: req.params.id } });
  res.json({ success: true });
});

// DELETE /api/tickets (all)
router.delete("/", requireAuth, requireAdmin, async (_req, res) => {
  const result = await prisma.ticket.deleteMany();
  res.json({ count: result.count });
});

export default router;
