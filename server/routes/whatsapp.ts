import { Router } from 'express';
import { AuthRequest, requireAuth } from '../auth.js';
import { getWAStatus, getWAQRCode, getLinkedPhone, startWA, stopWA, sendWAText, pairWACode, buildAppointmentRangeMsg } from '../baileys.js';
import qrcode from 'qrcode';
import prisma from '../db.js';
import {ticketStatusAfterAppointmentRangeSent} from '../../src/lib/ticket-appointment-state.js';
import { DEFAULT_WORK_HOURS, isWorkingDay, weekdayOf, type WorkHoursSettings } from './settings.js';

const router = Router();

// Suggested WhatsApp windows must follow the same project calendar as saved appointments.
async function validateSuggestedRange(projectId: string, startDate: string, endDate: string): Promise<string | null> {
  if (weekdayOf(startDate) < 0 || weekdayOf(endDate) < 0 || endDate < startDate) {
    return 'الفترة المقترحة غير صحيحة';
  }
  const saved = await prisma.systemSetting.findUnique({ where: { key: 'work_hours' } });
  const all = (saved?.value as unknown as WorkHoursSettings) || DEFAULT_WORK_HOURS;
  const config = all.byProject?.[projectId] || all.default || DEFAULT_WORK_HOURS.default;
  if (!isWorkingDay(startDate, config) || !isWorkingDay(endDate, config)) {
    return 'الفترة تبدأ أو تنتهي في يوم إجازة. راجع أيام عمل المشروع';
  }
  return null;
}

// ─── GET /api/whatsapp/status ────────────────────────────────────────────────
router.get('/status', requireAuth, async (req: AuthRequest, res) => {
  const uid = req.uid!;
  const status = getWAStatus(uid);
  res.json({ 
    running: status !== 'DISCONNECTED', 
    connected: status === 'CONNECTED', 
    state: status,
    linkedPhone: getLinkedPhone(uid)
  });
});

// ─── GET /api/whatsapp/qr ────────────────────────────────────────────────────
router.get('/qr', requireAuth, async (req: AuthRequest, res) => {
  const uid = req.uid!;
  const status = getWAStatus(uid);

  if (status === 'DISCONNECTED') {
    startWA(uid);
    res.json({ qr: null, state: 'STARTING' });
    return;
  }
  if (status === 'CONNECTED') {
    res.json({ qr: null, state: 'CONNECTED' });
    return;
  }
  
  const qrCodeStr = getWAQRCode(uid);
  if (!qrCodeStr) {
    res.json({ qr: null, state: 'STARTING' });
    return;
  }
  
  try {
    const dataUrl = qrCodeStr.startsWith('data:') ? qrCodeStr : await qrcode.toDataURL(qrCodeStr);
    res.json({ qr: dataUrl, state: 'WAITING_AUTH' });
  } catch (err) {
    res.status(500).json({ error: 'فشل توليد صورة QR' });
  }
});

// ─── GET /api/whatsapp/logs ───────────────────────────────────────────────────
router.get('/logs', requireAuth, async (_req: AuthRequest, res) => {
  res.json({ logs: "Logs are managed via internal server console now." });
});

// ─── POST /api/whatsapp/send ─────────────────────────────────────────────────
router.post('/send', requireAuth, async (req: AuthRequest, res) => {
  const uid = req.uid!;
  const { phone, message } = req.body as { phone?: string; message?: string };
  if (!phone?.trim() || !message?.trim()) {
    res.status(400).json({ error: 'phone و message مطلوبان' });
    return;
  }
  const result = await sendWAText(uid, phone.trim(), message.trim());
  if (!result.sent) {
    const errMsg = result.error === 'NOT_ON_WHATSAPP' 
      ? 'الرقم غير مسجل في الواتساب.' 
      : (result.error === 'NOT_CONNECTED' ? 'واتساب غير متصل.' : 'فشل إرسال الرسالة.');
    res.status(400).json({ error: errMsg });
    return;
  }

  // Log to audit if linked to a ticket
  const ticketId = (req.body as any).ticketId;
  if (ticketId) {
    try {
      await (prisma as any).ticketAudit.create({
        data: { ticketId, field: 'واتساب', oldValue: null, newValue: 'تم إرسال رسالة يدوية للعميل', changedBy: uid }
      });
    } catch {}
  }

  res.json(result);
});

// ─── POST /api/whatsapp/pair ─────────────────────────────────────────────────
router.post('/pair', requireAuth, async (req: AuthRequest, res) => {
  const uid = req.uid!;
  const { phone } = req.body as { phone?: string };
  if (!phone) {
    res.status(400).json({ error: 'رقم الهاتف مطلوب' });
    return;
  }
  try {
    const code = await pairWACode(uid, phone);
    res.json({ code });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── POST /api/whatsapp/verify ───────────────────────────────────────────────
router.post('/verify', requireAuth, async (req: AuthRequest, res) => {
  const uid = req.uid!;
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (getWAStatus(uid) === 'CONNECTED') {
      res.json({ connected: true });
      return;
    }
    await new Promise(r => setTimeout(r, 2000));
  }
  res.json({ connected: false });
});

// ─── POST /api/whatsapp/start ────────────────────────────────────────────────
router.post('/start', requireAuth, async (req: AuthRequest, res) => {
  const uid = req.uid!;
  try {
    startWA(uid); // start in background
    res.json({ success: true, message: 'جاري تشغيل خدمة الواتساب...' });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── POST /api/whatsapp/restart ──────────────────────────────────────────────
router.post('/restart', requireAuth, async (req: AuthRequest, res) => {
  const uid = req.uid!;
  try {
    // Restart the transport while preserving the linked device credentials.
    // Explicit re-linking remains available through the /pair flow.
    await stopWA(uid, false, 'restart');
    await startWA(uid, false);
    res.json({ success: true, message: 'تمت إعادة تشغيل خدمة الواتساب مع الاحتفاظ بالربط الحالي...' });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── POST /api/whatsapp/preview-appointment-range ────────────────────────────
router.post('/preview-appointment-range/:ticketId', requireAuth, async (req: AuthRequest, res) => {
  const { ticketId } = req.params;
  const { startDate, endDate, preferredTime, notes, clientName, unitId } = req.body;

  try {
    const ticketIds = ticketId.split(',');
    const tickets = await prisma.ticket.findMany({
      where: { id: { in: ticketIds } },
      select: { ticketId: true, projectId: true, unit: { select: { unitNumber: true } }, client: { select: { name: true } } },
    });
    if (!tickets.length) { res.status(404).json({ error: 'التذاكر غير موجودة' }); return; }

    const distinctProjects = new Set(tickets.map(t => t.projectId));
    if (distinctProjects.size !== 1) {
      res.status(400).json({ error: 'يجب أن تنتمي التذاكر لنفس المشروع' });
      return;
    }
    const rangeError = await validateSuggestedRange(tickets[0].projectId, startDate, endDate);
    if (rangeError) {
      res.status(400).json({ error: rangeError });
      return;
    }
    const combinedTicketIds = tickets.map(t => t.ticketId).join(' و ');
    const firstTicket = tickets[0];

    const fmtDate = (d: string) => new Date(d).toLocaleDateString('ar-EG', {
      weekday: 'long', day: 'numeric', month: 'long',
    });

    const msg = await buildAppointmentRangeMsg({
      clientName: clientName || firstTicket.client?.name || '',
      ticketId: combinedTicketIds,
      unitNumber: firstTicket.unit?.unitNumber || '',
      startDate: fmtDate(startDate),
      endDate: fmtDate(endDate),
      preferredTime,
      notes: notes || null,
    });

    res.json({ text: msg });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── POST /api/whatsapp/appointment-range ────────────────────────────────────
router.post('/appointment-range/:ticketId', requireAuth, async (req: AuthRequest, res) => {
  const uid = req.uid!;
  const { ticketId } = req.params;
  const { startDate, endDate, preferredTime, notes, phone, clientName, unitId } = req.body as {
    startDate: string;
    endDate: string;
    preferredTime: string;
    notes?: string;
    phone: string;
    clientName: string;
    unitId: string;
  };

  if (!startDate || !endDate || !preferredTime || !phone) {
    res.status(400).json({ error: 'startDate, endDate, preferredTime, phone مطلوبة' });
    return;
  }

  if (getWAStatus(uid) !== 'CONNECTED') {
    res.status(503).json({ error: 'واتساب غير متصل.' });
    return;
  }

  try {
    const ticketIds = ticketId.split(',');
    const tickets = await prisma.ticket.findMany({
      where: { id: { in: ticketIds } },
      select: {
        id: true, ticketId: true, projectId: true, status: true,
        appointment: {select: {date: true, status: true}},
        unit: { select: { unitNumber: true } }, client: { select: { name: true } },
      },
    });
    if (!tickets.length) { res.status(404).json({ error: 'التذاكر غير موجودة' }); return; }

    const distinctProjects = new Set(tickets.map(t => t.projectId));
    if (distinctProjects.size !== 1) {
      res.status(400).json({ error: 'يجب أن تنتمي التذاكر لنفس المشروع' });
      return;
    }
    const rangeError = await validateSuggestedRange(tickets[0].projectId, startDate, endDate);
    if (rangeError) {
      res.status(400).json({ error: rangeError });
      return;
    }
    const combinedTicketIds = tickets.map(t => t.ticketId).join(' و ');
    const firstTicket = tickets[0];

    // تنسيق التاريخ بالعربية
    const fmtDate = (d: string) => new Date(d).toLocaleDateString('ar-EG', {
      weekday: 'long', day: 'numeric', month: 'long',
    });

    const msg = await buildAppointmentRangeMsg({
      clientName: clientName || (firstTicket as any).client?.name || '',
      ticketId: combinedTicketIds,
      unitNumber: (firstTicket as any).unit?.unitNumber || '',
      startDate: fmtDate(startDate),
      endDate: fmtDate(endDate),
      preferredTime,
      notes: notes || null,
    });

    const result = await sendWAText(uid, phone, msg);
    
    if (result.sent) {
      const waSentNow = new Date();
      for (const t of tickets) {
        // A proposal message is not an appointment cancellation: preserve an
        // already scheduled visit. This also repairs legacy tickets stuck at
        // "waiting" even though they have a valid scheduled appointment.
        const hasScheduledAppointment = t.appointment?.status === 'scheduled' &&
          t.appointment.date >= new Date().toISOString().slice(0, 10);
        const nextStatus = ticketStatusAfterAppointmentRangeSent(
          t.status, hasScheduledAppointment,
        );
        await prisma.ticket.update({
          where: { id: t.id },
          data: {
            ...(nextStatus ? {status: nextStatus} : {}),
            lastWaSentAt: waSentNow,
          },
        });
        try {
          await (prisma as any).ticketAudit.create({
            data: { ticketId: t.id, field: 'واتساب', oldValue: null, newValue: 'تم إرسال خيارات موعد للعميل', changedBy: uid }
          });
        } catch {}
      }
      res.json(result);
    } else {
      const errMsg = result.error === 'NOT_ON_WHATSAPP' 
        ? 'لا يمكن تحديد موعد، رقم العميل غير مسجل في الواتساب.' 
        : (result.error === 'NOT_CONNECTED' ? 'واتساب غير متصل.' : 'فشل إرسال الرسالة.');
      res.status(400).json({ error: errMsg });
    }
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
