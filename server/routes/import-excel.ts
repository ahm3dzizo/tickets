import {updateClassifiedTicket} from '../services/classified-ticket-update.js';
import {closures} from '../services/ticket-closure-plan.js';
/**
 * POST /api/import-excel
 * Server-side Excel import — zero client memory pressure.
 * Accepts: multipart/form-data { file: .xlsx/.xlsm, projectId: string }
 * Returns: { added, updated, skipped, failed, errors[] }
 */

import { Router } from "express";
import { requireAuth, AuthRequest, getRequesterRole } from "../auth.js";
import multer from "multer";
import fs from "fs";
import * as XLSX from "xlsx";
import prisma from "../db.js";
import { normalizeArabic, classifyFromKeywordsDB, loadKeywordsFromDB } from "../classifier/keywords.js";
import { buildTypeToSpecialtyMap, selectSupervisorCoverage, uniqueStringList } from "../classifier/db-helpers.js";

type ImportDateFormat = "DD/MM/YYYY" | "MM/DD/YYYY";

type ParsedSlashDate = {
  first: number;
  second: number;
  year: number;
};

function parseDelimitedDateParts(raw: unknown): ParsedSlashDate | null {
  if (typeof raw !== "string") return null;

  const match = raw
    .trim()
    .match(/^(\d{1,2})[\/-](\d{1,2})[\/-](\d{2,4})(?:\s*,?\s+.*)?$/);

  if (!match) return null;

  const first = Number(match[1]);
  const second = Number(match[2]);
  let year = Number(match[3]);
  if (year < 100) year += 2000;

  if (
    !Number.isInteger(first) ||
    !Number.isInteger(second) ||
    !Number.isInteger(year) ||
    first < 1 ||
    first > 31 ||
    second < 1 ||
    second > 31 ||
    year < 2000
  ) {
    return null;
  }

  return { first, second, year };
}

function buildCandidateUtc(parts: ParsedSlashDate, format: ImportDateFormat): number | null {
  const month = format === "MM/DD/YYYY" ? parts.first : parts.second;
  const day = format === "MM/DD/YYYY" ? parts.second : parts.first;

  if (month < 1 || month > 12 || day < 1 || day > 31) return null;

  const candidate = new Date(Date.UTC(parts.year, month - 1, day, 12, 0, 0));
  if (
    candidate.getUTCFullYear() !== parts.year ||
    candidate.getUTCMonth() !== month - 1 ||
    candidate.getUTCDate() !== day
  ) {
    return null;
  }

  return candidate.getTime();
}

function detectRecentImportDateFormat(rows: any[], dateColumn: string): ImportDateFormat {
  const parsedDates = rows
    .map((row) => parseDelimitedDateParts(row[dateColumn]))
    .filter((value): value is ParsedSlashDate => value !== null);

  if (parsedDates.length === 0) {
    console.warn("[IMPORT DATE FORMAT] No delimited dates found; using DD/MM/YYYY");
    return "DD/MM/YYYY";
  }

  // A value above 12 cannot be a month, so any such row is decisive.
  let ddEvidence = 0;
  let mmEvidence = 0;
  for (const parts of parsedDates) {
    if (parts.first > 12 && parts.second <= 12) ddEvidence++;
    if (parts.second > 12 && parts.first <= 12) mmEvidence++;
  }

  if (ddEvidence !== mmEvidence) {
    const detected: ImportDateFormat = ddEvidence > mmEvidence ? "DD/MM/YYYY" : "MM/DD/YYYY";
    console.log(
      `[IMPORT DATE FORMAT] Decisive rows | DD/MM: ${ddEvidence} | MM/DD: ${mmEvidence} | Detected: ${detected}`
    );
    return detected;
  }

  // Regular imports contain current/recent tickets. When all dates are
  // ambiguous (for example 01/09 and 09/01), choose one format for the whole
  // file by selecting the interpretation whose dates are closest to "now" in
  // Saudi Arabia. This also handles files spanning the previous/current month.
  const saudiNow = new Date(
    new Date().toLocaleString("en-US", { timeZone: "Asia/Riyadh" })
  );
  const referenceUtc = Date.UTC(
    saudiNow.getFullYear(),
    saudiNow.getMonth(),
    saudiNow.getDate(),
    12,
    0,
    0
  );

  const score = (format: ImportDateFormat) => {
    let totalDistance = 0;
    let validCount = 0;

    for (const parts of parsedDates) {
      const candidate = buildCandidateUtc(parts, format);
      if (candidate === null) continue;
      totalDistance += Math.abs(candidate - referenceUtc);
      validCount++;
    }

    return { totalDistance, validCount };
  };

  const dd = score("DD/MM/YYYY");
  const mm = score("MM/DD/YYYY");

  if (dd.validCount !== mm.validCount) {
    const detected: ImportDateFormat = dd.validCount > mm.validCount ? "DD/MM/YYYY" : "MM/DD/YYYY";
    console.log(
      `[IMPORT DATE FORMAT] Validity score | DD/MM: ${dd.validCount} | MM/DD: ${mm.validCount} | Detected: ${detected}`
    );
    return detected;
  }

  const detected: ImportDateFormat =
    mm.totalDistance < dd.totalDistance ? "MM/DD/YYYY" : "DD/MM/YYYY";

  console.log(
    `[IMPORT DATE FORMAT] Recent-file proximity | DD/MM distance: ${dd.totalDistance} | ` +
    `MM/DD distance: ${mm.totalDistance} | Detected: ${detected}`
  );

  return detected;
}

function readWorkbookForImport(buffer: Buffer): XLSX.WorkBook {
  const originalError = console.error.bind(console);
  const originalWarn = console.warn.bind(console);
  let suppressedZipWarnings = 0;

  const shouldSuppress = (args: unknown[]) =>
    typeof args[0] === "string" && args[0].startsWith("Bad uncompressed size:");

  console.error = (...args: unknown[]) => {
    if (shouldSuppress(args)) {
      suppressedZipWarnings++;
      return;
    }
    originalError(...args);
  };
  console.warn = (...args: unknown[]) => {
    if (shouldSuppress(args)) {
      suppressedZipWarnings++;
      return;
    }
    originalWarn(...args);
  };

  try {
    return XLSX.read(buffer, {
      type: "buffer",
      cellFormula: false,
      cellHTML: false,
      cellStyles: false,
      cellNF: false,
      sheetStubs: false,
    });
  } finally {
    console.error = originalError;
    console.warn = originalWarn;
    if (suppressedZipWarnings > 0) {
      originalWarn(`[ImportExcel] ignored ${suppressedZipWarnings} non-fatal XLSX ZIP size warnings`);
    }
  }
}

// بيحلل ملف الإكسل ويكتشف صف العناوين، ويفلتر التذاكر المغلقة القديمة جداً.
// (كان ده شغال في worker thread منفصل عبر ملف مؤقت، لكن نصوص القالب المتداخلة
// جوه الكود كانت بتتفسر غلط، وملف الـ worker المؤقت في /tmp مكانش قادر يلاقي
// حزمة xlsx أصلاً — فالاستيراد كان بيفشل. التحليل نفسه سريع جداً حتى لآلاف
// الصفوف، فمفيش داعي لتعقيد الـ worker thread من الأساس.)
function parseExcelAndDetectHeaders(
  buffer: Buffer,
  fieldAliases: Record<string, string[]>,
  skipDateFilter: boolean = false
): { allData: any[], allRows: any[], allTicketIds: string[], mapping: Record<string, string>, skippedByDateFilter: number, detectedFormat: ImportDateFormat } {
  const wb = readWorkbookForImport(buffer);
  const ws = wb.Sheets[wb.SheetNames[0]];
  const rawRows: any[][] = XLSX.utils.sheet_to_json(ws, { header: 1, defval: "" });

  let headerRowIndex = 0;
  let maxMatches = -1;
  for (let i = 0; i < rawRows.length; i++) {
    const cols = rawRows[i].map((c) => String(c) || "");
    let matches = 0;
    for (const aliases of Object.values(fieldAliases)) {
      if (autoMatch(cols, aliases)) matches++;
    }
    if (matches > maxMatches) {
      maxMatches = matches;
      headerRowIndex = i;
    }
    if (maxMatches >= 3) break;
    if (i >= 1000) break;
  }

  const allData: any[] = XLSX.utils.sheet_to_json(ws, { range: headerRowIndex, defval: "" });

  const cols = Object.keys(allData[0] || {});
  const mapping: Record<string, string> = {};
  for (const [key, aliases] of Object.entries(fieldAliases)) {
    mapping[key] = autoMatch(cols, aliases);
  }

  let detectedFormat: ImportDateFormat = "DD/MM/YYYY";

  if (mapping["createdAt"] && !skipDateFilter) {
    detectedFormat = detectRecentImportDateFormat(allData, mapping["createdAt"]);
  } else if (mapping["createdAt"]) {
    // Historical/all-ticket imports may legitimately contain old dates, so do
    // not infer their layout from proximity to the current date.
    const parsedDates = allData
      .map((row) => parseDelimitedDateParts(row[mapping["createdAt"]]))
      .filter((value): value is ParsedSlashDate => value !== null);

    const ddEvidence = parsedDates.filter((p) => p.first > 12 && p.second <= 12).length;
    const mmEvidence = parsedDates.filter((p) => p.second > 12 && p.first <= 12).length;
    if (mmEvidence > ddEvidence) detectedFormat = "MM/DD/YYYY";

    console.log(
      `[IMPORT DATE FORMAT] Historical import | DD/MM evidence: ${ddEvidence} | ` +
      `MM/DD evidence: ${mmEvidence} | Detected: ${detectedFormat}`
    );
  }

  let maxTime = 0;
  if (!skipDateFilter && mapping["createdAt"]) {
    for (const row of allData) {
      const rawDate = row[mapping["createdAt"]];
      const dStr = normalizeDate(rawDate, detectedFormat);
      if (dStr) {
        const t = new Date(dStr).getTime();
        if (t > maxTime) maxTime = t;
      }
    }
  }

  const cutoffTime = (!skipDateFilter && maxTime > 0) ? maxTime - 35 * 24 * 60 * 60 * 1000 : 0;
  let skippedByDateFilter = 0;

  const allTicketIds = mapping["ticketId"]
    ? [...new Set(allData.map(row => {
        const value = row[mapping["ticketId"]];
        return value ? normalizeTicketId(String(value).trim()) : "";
      }).filter(Boolean))]
    : [];

  const NEEDED_COLS = Object.values(mapping).filter(Boolean);
  const rows: any[] = [];

  for (const row of allData) {
    if (cutoffTime > 0) {
      const rawStatus = row[mapping["status"]];
      const status = normalizeStatus(rawStatus);
      if (["closed", "absent", "out_of_scope"].includes(status)) {
        const rawDate = row[mapping["createdAt"]];
        const dStr = normalizeDate(rawDate, detectedFormat);
        const t = dStr ? new Date(dStr).getTime() : 0;
        if (t > 0 && t < cutoffTime) {
          skippedByDateFilter++;
          continue;
        }
      }
    }
    const r: any = {};
    for (const col of NEEDED_COLS) r[col] = row[col];
    rows.push(r);
  }

  return { allData: rows, allRows: allData, allTicketIds, mapping, skippedByDateFilter, detectedFormat };
}

const router = Router();
const upload = multer({
  dest: "uploads/",
  limits: { fileSize: 30 * 1024 * 1024 }, // 30 MB max
});

// ── helpers ──────────────────────────────────────────────────────────────────

function normalize(s: string) {
  return s.trim().toLowerCase().replace(/\s+/g, "");
}

// إزالة الأصفار البادئة من رقم التذكرة (مثال: "0019350" → "19350")
function normalizeTicketId(raw: string): string {
  if (!raw) return raw;
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) return String(parseInt(trimmed, 10));
  return trimmed;
}

function autoMatch(columns: string[], aliases: string[]): string {
  // IMPORTANT:
  // Never use broad includes() matching here.
  // It can map one Excel column to another unrelated column.
  //
  // Matching priority:
  // 1) Exact normalized alias
  // 2) Very conservative match after removing punctuation
  //
  // We intentionally DO NOT use:
  //   nc.includes(na) || na.includes(nc)
  // because it caused wrong column mappings in some project files.

  const clean = (value: unknown): string =>
    String(value ?? "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9\u0600-\u06ff]+/g, "");

  const normalizedColumns = columns
    .filter(Boolean)
    .map((column) => ({
      original: column,
      normalized: clean(column),
    }));

  // 1) Exact match
  for (const alias of aliases) {
    const na = clean(alias);
    if (!na) continue;

    const exact = normalizedColumns.find((c) => c.normalized === na);
    if (exact) return exact.original;
  }

  // 2) Conservative fallback:
  // only allow alias/column to differ by common wording such as
  // "تاريخ الإنشاء" vs "تاريخ الانشاء".
  const arabicNormalize = (value: string): string =>
    value
      .replace(/[إأآا]/g, "ا")
      .replace(/ى/g, "ي")
      .replace(/ة/g, "ه");

  for (const alias of aliases) {
    const na = arabicNormalize(clean(alias));
    if (!na) continue;

    const matches = normalizedColumns.filter(
      (c) => arabicNormalize(c.normalized) === na
    );

    if (matches.length === 1) return matches[0].original;
  }

  return "";
}

function extractTicketProjectCode(raw: unknown): string | null {
  const value = String(raw ?? "").replace(/[٠-٩۰-۹]/g, digit => {
    const arabic = "٠١٢٣٤٥٦٧٨٩";
    const persian = "۰۱۲۳۴۵۶۷۸۹";
    const index = arabic.indexOf(digit);
    return String(index >= 0 ? index : persian.indexOf(digit));
  }).trim().replace(/^(?:villa|unit|الوحدة|فيلا)\s*[-:/#]?\s*/i, "");
  const match = value.match(/^([A-Za-z][A-Za-z0-9]*)[-_/\s]+(\d+)$/i);
  return match ? match[1].toUpperCase() : null;
}

function normalizeUnitNumber(raw: string): string {
  if (!raw) return "";

  const value = String(raw).replace(/[٠-٩۰-۹]/g, digit => {
    const arabic = "٠١٢٣٤٥٦٧٨٩";
    const persian = "۰۱۲۳۴۵۶۷۸۹";
    const index = arabic.indexOf(digit);
    return String(index >= 0 ? index : persian.indexOf(digit));
  }).trim();
  if (!value) return "";

  // IMPORTANT:
  // Do NOT remove every non-digit character.
  // Example: "ES2-1863" must become "1863", NOT "21863".
  //
  // If the value has a project/prefix followed by "-" and digits,
  // use only the trailing unit number.
  const prefixed = value.match(/^[A-Za-z]+\d+[-_/ ]+(\d+)$/);
  if (prefixed) {
    return String(parseInt(prefixed[1], 10));
  }

  // Also support values such as:
  // "Villa 1863", "Unit 1863", "الوحدة 1863"
  const labeled = value.match(/^(?:villa|unit|الوحدة|فيلا)\s*[-:/#]?\s*(\d+)$/i);
  if (labeled) {
    return String(parseInt(labeled[1], 10));
  }

  // Pure numeric values: only remove leading zeros.
  // "001863" -> "1863"
  // "21863"  -> "21863" (DO NOT change it)
  if (/^\d+$/.test(value)) {
    return String(parseInt(value, 10));
  }

  // If there is a trailing numeric part after a separator,
  // use that number rather than concatenating prefix digits.
  const trailing = value.match(/[-_/ ]+(\d+)$/);
  if (trailing) {
    return String(parseInt(trailing[1], 10));
  }

  // Unknown format: keep it unchanged instead of corrupting the number.
  return value;
}

function normalizeStatus(rawStatus: unknown): string {
  if (rawStatus === null || rawStatus === undefined) return "open";
  const s = String(rawStatus).toLowerCase().trim().replace(/[\s-]+/g, "_");
  if (['absent', 'عدم_تواجد', 'عدم_التواجد', 'no_show'].includes(s)) return 'absent';
  if (['out_of_scope', 'misuse', 'سوء_استخدام', 'خارج_الاختصاص'].includes(s)) return 'out_of_scope';
  if (!s || s === "none" || s === "null" || s === "مفتوح" || s === "open" || s === "نشط") return "open";
  if (
    s === "مغلق" || s === "مغلوق" || s === "اغلاق" || s === "إغلاق" ||
    s === "closed" || s === "close" || s === "done" || s === "تم" ||
    s === "منتهي" || s === "منتهى" || s === "مكتمل" || s === "مكتملة" ||
    s === "مكتمله" || s === "completed" || s.startsWith("مغلق")
  ) return "closed";
  return "open";
}

function excelSerialToDate(serial: number): Date {
  return new Date((serial - 25569) * 86400 * 1000);
}

function normalizeDate(
  raw: unknown,
  formatHint: ImportDateFormat = "DD/MM/YYYY"
): string {
  if (raw === null || raw === undefined || String(raw).trim() === "") {
    return new Date().toISOString().split("T")[0];
  }

  // Native Excel date object
  if (raw instanceof Date && !isNaN(raw.getTime())) {
    return raw.toISOString().split("T")[0];
  }

  // Excel serial number
  if (typeof raw === "number" && raw > 1000 && raw < 100000) {
    const d = excelSerialToDate(raw);
    if (!isNaN(d.getTime())) {
      return d.toISOString().split("T")[0];
    }
  }

  const str = String(raw).trim();

  // Handle dates such as:
  // 8/16/2026, 1:22 PM
  // 18/08/2026, 1:22 PM
  // 8-16-2026
  // 18-08-2026
  const match = str.match(
    /^(\d{1,2})[\/-](\d{1,2})[\/-](\d{2,4})(?:\s*,?\s+.*)?$/
  );

  if (match) {
    let [, first, second, year] = match;

    if (year.length === 2) {
      year = `20${year}`;
    }

    let day: string;
    let month: string;

    if (formatHint === "MM/DD/YYYY") {
      month = first;
      day = second;
    } else {
      day = first;
      month = second;
    }

    const y = Number(year);
    const m = Number(month);
    const d = Number(day);

    if (
      Number.isInteger(y) &&
      Number.isInteger(m) &&
      Number.isInteger(d) &&
      y >= 2000 &&
      m >= 1 &&
      m <= 12 &&
      d >= 1 &&
      d <= 31
    ) {
      const result = new Date(
        Date.UTC(y, m - 1, d, 12, 0, 0)
      );

      // Prevent JS from silently converting invalid dates
      if (
        result.getUTCFullYear() === y &&
        result.getUTCMonth() === m - 1 &&
        result.getUTCDate() === d
      ) {
        return result.toISOString().split("T")[0];
      }
    }
  }

  // ISO / native formats
  const nativeDate = new Date(str);

  if (!isNaN(nativeDate.getTime())) {
    return nativeDate.toISOString().split("T")[0];
  }

  return str.split("T")[0] || new Date().toISOString().split("T")[0];
}

function normalizeClosedAt(raw: unknown, issuedAt: string, formatHint: ImportDateFormat = "DD/MM/YYYY"): string | null {
  if (raw === null || raw === undefined || String(raw).trim() === "") return null;
  if (raw instanceof Date && !isNaN(raw.getTime())) return raw.toISOString();
  if (typeof raw === "number" && raw > 40000) {
    const d = excelSerialToDate(raw);
    if (!isNaN(d.getTime())) return d.toISOString();
  }
  const str = String(raw);
  if (str) {
    const d = new Date(normalizeDate(str, formatHint));
    if (!isNaN(d.getTime())) return d.toISOString();
  }
  return issuedAt ? new Date(issuedAt).toISOString() : new Date().toISOString();
}

function resolveExcelTypes(rawExcelType: string, typeMap: Map<string, string>): string[] {
  if (!rawExcelType || rawExcelType === "nan" || rawExcelType === "undefined") return [];
  const parts = rawExcelType.split(/[،,\/]/g).map((p) => p.trim()).filter(Boolean);
  const resolved: string[] = [];
  for (const part of parts) {
    for (const [key, nameAr] of typeMap) {
      if (nameAr === part || nameAr.includes(part) || part.includes(nameAr)) {
        if (!resolved.includes(key)) resolved.push(key);
        break;
      }
    }
  }
  return resolved;
}

// ── main route ───────────────────────────────────────────────────────────────

router.post("/", requireAuth, upload.single("file"), async (req: AuthRequest, res) => {
  if (!req.file) return res.status(400).json({ error: "لم يتم رفع ملف" });

  res.setHeader("X-Accel-Buffering", "no");
  res.setHeader("Content-Type", "application/x-ndjson");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");

  const sendProgress = (p: number) => {
    res.write(JSON.stringify({ progress: p }) + "\n");
  };

  sendProgress(0.05);

  const projectId = req.body.projectId as string;
  if (!projectId) {
    fs.unlinkSync(req.file.path);
    return res.status(400).json({ error: "projectId مطلوب" });
  }
  const closeMissingTickets = true; // دايمًا نغلق المفقودة تلقائياً

  const filePath = req.file.path;

  try {
    // ── 1. Load project info ─────────────────────────────────────────────────
    const role = await getRequesterRole(req.uid!);
    if (role !== "admin" && role !== "engineer" && role !== "supervisor") {
      fs.unlinkSync(filePath);
      res.write(JSON.stringify({ error: "غير مسموح إلا للمدير أو المهندس أو المشرف باستيراد التذاكر" }) + "\n");
      return res.end();
    }
    const projectWhere: any = { id: projectId };
    if (role !== "admin") {
      projectWhere.users = { some: { uid: req.uid! } };
    }

    const [project, existingTicketsCount] = await Promise.all([
      prisma.project.findFirst({
        where: projectWhere,
        select: { id: true, name: true, abbreviation: true },
      }),
      prisma.ticket.count({ where: { projectId } }),
    ]);
    if (!project) {
      fs.unlinkSync(filePath);
      res.write(JSON.stringify({ error: "المشروع غير موجود أو غير مسموح لك بالاستيراد إليه" }) + "\n");
      return res.end();
    }
    const projectAbbr = (project.abbreviation || "").toUpperCase();
    const isFirstImport = existingTicketsCount === 0;
    const shouldSkipDateFilter = isFirstImport || req.body.skipDateFilter === "true" || req.body.skipDateFilter === true;

    // ── 2 & 3. Parse Excel + detect headers ──────────────────────────────────
    const buffer = fs.readFileSync(filePath);
    fs.unlinkSync(filePath); // حذف الملف المؤقت فوراً

    const fieldAliases: Record<string, string[]> = {
      ticketId:    ["رقم التذكرة", "ID", "id", "الرقم", "#", "رقم الطلب", "Case Number"],
      excelUnitReference: ["رقم الفيلا", "فيلا", "villa", "رقم الوحدة", "الوحدة", "Unit", "Unit: Unit Name", "Unit Name"],
      createdAt:   [
        "التاريخ",
        "date",
        "تاريخ الإنشاء",
        "issuedAt",
        "Opened Date",
        "Date/Time Opened",
        "Date / Time Opened",
        "Date Time Opened"
      ],
      description: ["وصف المشكلة", "الوصف", "وصف", "description", "المشكلة", "الملاحظات"],
      status:      ["حالة الإغلاق", "الحالة", "status", "حالة التذكرة", "حالة الاغلاق"],
      closedAt:    ["تاريخ الاغلاق", "تاريخ الإغلاق", "تاريخ الغلق", "closed date"],
      excelType:   ["تصنيف التذاكر", "التصنيف", "نوع التذاكر", "نوع المشكلة"],
    };

    const { allData, allRows, allTicketIds, mapping, skippedByDateFilter, detectedFormat } = parseExcelAndDetectHeaders(buffer, fieldAliases, shouldSkipDateFilter);

    if (allData.length === 0 && allTicketIds.length === 0) {
      res.write(JSON.stringify({ error: "الملف فارغ أو لا يحتوي على بيانات" }) + "\n");
      return res.end();
    }

    // Validate every ticket row before any writes. Each split import must
    // contain only rows whose explicit unit prefix belongs to this project.
    const projectCode = String(project.abbreviation || "").trim().toUpperCase();
    const projectCodeErrors: string[] = [];
    for (let index = 0; index < allRows.length; index++) {
      const row = allRows[index];
      const ticketId = mapping.ticketId ? String(row[mapping.ticketId] ?? "").trim() : "";
      if (!ticketId) continue;
      const rawUnit = mapping.excelUnitReference ? row[mapping.excelUnitReference] : "";
      const rawDate = mapping.createdAt ? row[mapping.createdAt] : "";
      if (!String(rawUnit ?? "").trim() && !String(rawDate ?? "").trim()) continue;
      const rowCode = extractTicketProjectCode(rawUnit);
      if (!rowCode || rowCode !== projectCode) {
        projectCodeErrors.push(`صف البيانات ${index + 1}: رقم الفيلا "${String(rawUnit ?? "").trim() || "فارغ"}" لا يطابق بادئة المشروع ${projectCode || "(غير محددة)"}.`);
      }
    }
    if (projectCodeErrors.length) {
      res.write(JSON.stringify({
        error: "تم إيقاف الاستيراد قبل إجراء أي تعديل بسبب عدم تطابق بادئات المشاريع:\n" +
          projectCodeErrors.slice(0, 20).join("\n") +
          (projectCodeErrors.length > 20 ? `\n... وهناك ${projectCodeErrors.length - 20} أخطاء أخرى.` : "")
      }) + "\n");
      return res.end();
    }

    // ── 4. Load reference data + keywords cache (مرة واحدة للكل) ─────────────
    const [existingRows, unitRows, ticketTypes, keywordsCache, typeToSpecialty, projectSups] = await Promise.all([
      prisma.ticket.findMany({
        where: { projectId },
        select: { id: true, ticketId: true, type: true, status: true, closedAt: true, clientId: true, unitId: true, description: true, assignedSupervisorIds: true, supervisorClosures: true },
      }),
      prisma.unit.findMany({
        where: { projectId },
        include: { clients: { include: { client: true } } },
      }),
      prisma.ticketType.findMany({ select: { id: true, key: true, nameAr: true } }),
      loadKeywordsFromDB(),
      buildTypeToSpecialtyMap(),
      prisma.user.findMany({
        where: { role: "supervisor", disabled: false, onLeave: false, projects: { some: { id: projectId } } },
        select: {
          uid: true,
          displayName: true,
          specialtiesRef: { select: { key: true } },
          substituteFor: { select: { specialtiesRef: { select: { key: true } } } },
        },
      })
    ]);

    // Never fall back to supervisors from other projects. A project with no
    // supervisors should keep imported tickets unassigned.
    const allSups = projectSups;

    const existingMap = new Map(existingRows.map((t) => [normalizeTicketId(String(t.ticketId).trim()), t]));
    // Excel-only lookup:
    // The Excel value is used ONLY to resolve the real Unit record.
    // After resolution, the system works exclusively with Unit.id.
    const excelUnitLookup = new Map<string, {
      id: string;
      clientId: string | null;
    }>();

    // Only duplicate database references that are actually used by this
    // workbook can make its unit mapping ambiguous. Unrelated legacy duplicates
    // elsewhere in the project must not block an otherwise valid import.
    const workbookUnitReferences = new Set(
      allData
        .map(row => normalizeUnitNumber(String(mapping.excelUnitReference ? row[mapping.excelUnitReference] ?? "" : "")))
        .filter(Boolean),
    );
    const duplicateExcelUnitReferences = new Set<string>();

    for (const u of unitRows) {
      const excelReference = normalizeUnitNumber(String(u.unitNumber));
      if (!excelReference || !workbookUnitReferences.has(excelReference)) continue;

      const primaryClient =
        u.clients.find(c => c.isPrimary)?.client ||
        u.clients[0]?.client;

      if (excelUnitLookup.has(excelReference)) {
        duplicateExcelUnitReferences.add(excelReference);
        continue;
      }

      excelUnitLookup.set(excelReference, {
        id: u.id,
        clientId: primaryClient?.id || null,
      });
    }

    if (duplicateExcelUnitReferences.size > 0) {
      console.warn(
        "[ImportExcel] Duplicate Excel unit references detected:",
        [...duplicateExcelUnitReferences].join(", ")
      );
    }

    // Preflight is deliberately read-only: never create/update/close tickets
    // until every missing unit/client relationship has been resolved.
    if (req.body.preflight === "true" || req.body.preflight === true) {
      const issueMap = new Map<string, {
        ref: string;
        normalizedRef: string;
        kind: "missing_unit" | "missing_client" | "duplicate_reference";
        count: number;
      }>();
      const seen = new Set<string>();
      for (const row of allData) {
        const ticketId = normalizeTicketId(String(mapping.ticketId ? row[mapping.ticketId] ?? "" : "").trim());
        if (!ticketId || seen.has(ticketId)) continue;
        seen.add(ticketId);
        const rawRef = String(mapping.excelUnitReference ? row[mapping.excelUnitReference] ?? "" : "").trim();
        const normalizedRef = normalizeUnitNumber(rawRef);
        if (!normalizedRef) continue;
        const unit = excelUnitLookup.get(normalizedRef);
        const kind = duplicateExcelUnitReferences.has(normalizedRef)
          ? "duplicate_reference"
          : !unit ? "missing_unit" : !unit.clientId ? "missing_client" : null;
        if (!kind) continue;
        const key = `${kind}:${normalizedRef}`;
        const existing = issueMap.get(key);
        if (existing) existing.count++;
        else issueMap.set(key, {
          ref: rawRef || normalizedRef,
          normalizedRef,
          kind,
          count: 1,
        });
      }

      const issues = [...issueMap.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.normalizedRef.localeCompare(b.normalizedRef));
      res.write(JSON.stringify({
        done: true,
        result: {
          preflight: true,
          projectId,
          projectName: project.name,
          projectCode: project.abbreviation,
          issues,
          duplicateUnitReferences: [...duplicateExcelUnitReferences],
        },
      }) + "\n");
      return res.end();
    }

    // ── Build waiting-status map to inherit for new tickets ───────────────
    const waitingByUnit = new Map<string, boolean>();
    const waitingByClient = new Map<string, boolean>();

    for (const t of existingRows) {
      if (t.status !== "waiting") continue;
      if (t.unitId) waitingByUnit.set(t.unitId, true);
      if (t.clientId) waitingByClient.set(t.clientId, true);
    }

    const rows = allData;
    const typeIdMap = new Map(ticketTypes.map((t) => [t.key, t.id]));
    const typeNameMap = new Map(ticketTypes.map((t) => [t.key, t.nameAr]));

    sendProgress(0.2);

    // ── 5. Process rows ───────────────────────────────────────────────────────
    const toCreate: any[] = [];
    const toLink: Array<{ id: string; unitId?: string; clientId?: string }> = [];
    const toUpdate: {
      id: string;
      status: string;
      closedAt: string | null;
      description?: string;
      type?: string;
      typeId?: string;
      detectedTypes?: string[];
      assigneeName?: string | null;
      assignedSupervisorIds?: string[];
    }[] = [];
    let skippedInFile = 0;  // مكرر داخل الملف
    let skippedInDB  = 0;   // موجود في DB ولم يتغير
    const errors: string[] = [];
    const seenInFile = new Set<string>(); // للكشف عن مكررات الملف نفسه

    // تتبع التذاكر التي لا يوجد لها وحدة مطابقة في النظام، أو وحدة بدون عميل
    // مرتبط بها — عشان نعرف سبب "التذاكر غير المربوطة" بعد الاستيراد بدل التخمين.
    const unresolvedUnitRefs = new Map<string, number>();   // رقم الفيلا (بعد التطبيع) → عدد التذاكر
    const unitsWithoutClient = new Map<string, number>();

    const KEYWORD_MIN_SCORE = 1; // score 1 matches old unified import

    for (let index = 0; index < rows.length; index++) {
      if (index % 25 === 0) await new Promise(r => setImmediate(r)); // Yield event loop often enough that the whole app doesn't freeze during large imports
      const row = rows[index];
      try {
        const get = (key: string) => {
          const col = mapping[key];
          return col ? row[col] : undefined;
        };

        const rawTicketIdStr = String(get("ticketId") || "").trim();
        const ticketId = normalizeTicketId(rawTicketIdStr);
        if (!ticketId) { skippedInFile++; continue; }

        // تجاهل صفوف الـ Subtotal/Total في تقارير Salesforce:
        // هذه الصفوف تحتوي على رقم تذكرة (مثل 86) لكن بدون تاريخ ووحدة سكنية
        const rawDate = get("createdAt");
        const rawUnitForCheck = String(get("excelUnitReference") || "").trim();
        if (!rawDate && !rawUnitForCheck) { skippedInFile++; continue; }

        // كشف مكررات الملف نفسه
        if (seenInFile.has(ticketId)) { skippedInFile++; continue; }
        seenInFile.add(ticketId);

        const description = String(get("description") || "").trim();

        // تجاهل صفوف المواعيد التي يتم تصديرها من النظام (كأنها تذاكر جديدة)
        if ((description.startsWith("الموعد") || description.startsWith("موعد")) && description.length < 100) {
          skippedInFile++;
          continue;
        }

        const rawUnitReference = String(get("excelUnitReference") || "").trim();
        const cleanUnitReference = normalizeUnitNumber(rawUnitReference);

        const rawStatus = get("status");
        const status = normalizeStatus(rawStatus);
        const issuedAt = normalizeDate(get("createdAt"), detectedFormat);
        const closedAt = ["closed", "absent", "out_of_scope"].includes(status)
          ? (normalizeClosedAt(get("closedAt"), issuedAt, detectedFormat) ?? new Date(issuedAt).toISOString())
          : normalizeClosedAt(get("closedAt"), issuedAt, detectedFormat);

        const rawExcelType = String(get("excelType") || "").trim();
        const excelTypes = resolveExcelTypes(rawExcelType, typeNameMap);

        // ── تصنيف: Excel أولاً، ثم Keyword classifier ──────────────────────
        let finalTypes = excelTypes;
        let finalType  = excelTypes[0] || "";
        let finalSubTypeId: string | null = null;

        if (!finalType && description.length >= 4) {
          // لا يوجد تصنيف في الملف → نستخدم keyword classifier مباشرة
          const kwResult = classifyFromKeywordsDB(description, keywordsCache);
          if (kwResult.primaryType !== "unclassified" && kwResult.confidence >= KEYWORD_MIN_SCORE) {
            finalType      = kwResult.primaryType;
            finalTypes     = kwResult.allTypes;
            finalSubTypeId = kwResult.subTypeId || null;
          }
        }

        finalTypes = uniqueStringList(finalTypes).filter(type => type !== "unclassified");
        if (!finalType) finalType = "unclassified";
        const finalTypeId = typeIdMap.get(finalType) || null;

        const unit = excelUnitLookup.get(cleanUnitReference);
        const unitId = unit?.id || null;
        const clientId = unit?.clientId || null;

        if (cleanUnitReference) {
          if (!unit) {
            const key = `${rawUnitReference} → ${cleanUnitReference}`;
            unresolvedUnitRefs.set(key, (unresolvedUnitRefs.get(key) || 0) + 1);
          } else if (!unit.clientId) {
            unitsWithoutClient.set(cleanUnitReference, (unitsWithoutClient.get(cleanUnitReference) || 0) + 1);
          }
        }

        // ── Assign Supervisors based on Final Types ──────────────────────────
        const requiredSpecialties = [...new Set(finalTypes.map((t: string) => typeToSpecialty[t] || "general"))];
        const supervisorList = selectSupervisorCoverage(allSups, requiredSpecialties).supervisors;
        const supervisorIds = supervisorList.map(s => s.id);
        const primarySup = supervisorList[0];

        // Duplicate check (DB)
        const existing = existingMap.get(ticketId);
        if (existing) {
          // Restore missing relationships for previously imported unlinked tickets,
          // but never overwrite a non-null or conflicting relationship.
          if (unitId && (!existing.unitId || existing.unitId === unitId) &&
              (!existing.clientId || !clientId || existing.clientId === clientId)) {
            const link: { id: string; unitId?: string; clientId?: string } = { id: existing.id };
            if (!existing.unitId) link.unitId = unitId;
            if (clientId && !existing.clientId) link.clientId = clientId;
            if (link.unitId || link.clientId) toLink.push(link);
          }

          // التحديث: الوصف والتصنيف فقط — الحالة لا تتغير أبداً عند الاستيراد
          const typeNeedsUpdate =
            (!existing.type || existing.type === "unclassified") &&
            finalType !== "unclassified";

          const descriptionNeedsUpdate = description && existing.description !== description;

          if (typeNeedsUpdate || descriptionNeedsUpdate) {
            const upd: any = { id: existing.id };
            if (descriptionNeedsUpdate) {
              upd.description = description;
            }
            if (typeNeedsUpdate) {
              upd.type = finalType;
              upd.typeId = finalTypeId;
              upd.detectedTypes = finalTypes;
              upd.assigneeName = supervisorList.map(supervisor => supervisor.name).filter(Boolean).join("، ") || null;
              upd.assignedSupervisorIds = supervisorIds;
            }
            toUpdate.push(upd);
          } else {
            skippedInDB++;
          }
          continue;
        }

        // Inherit waiting status for new tickets matching same unit/client
        const inheritWaiting =
          (unitId && waitingByUnit.get(unitId)) ||
          (clientId && waitingByClient.get(clientId)) ||
          false;

        toCreate.push({
          ticketId,
          projectId,
          unitId,
          clientId,
          issuedAt,
          description,
          type: finalType,
          typeId: finalTypeId,
          subTypeId: finalSubTypeId,
          status: inheritWaiting ? "waiting" : status,
          priority: 3,
          assigneeName: supervisorList.map(supervisor => supervisor.name).filter(Boolean).join('، ') || null,
          assignedSupervisorIds: supervisorIds,
          detectedTypes: finalTypes,
          closedAt: closedAt ? new Date(closedAt) : null,
        });
      } catch (err: any) {
        errors.push(String(err.message));
      }
    }

    sendProgress(0.4);

    // Repair relationship gaps on already-existing tickets only when the
    // imported unit belongs to this project and the ticket has no conflict.
    let linkedExisting = 0;
    for (let i = 0; i < toLink.length; i += 100) {
      const batch = toLink.slice(i, i + 100);
      const results = await Promise.all(batch.map(async link => {
        try {
          await prisma.ticket.update({
            where: { id: link.id },
            data: {
              ...(link.unitId ? { unitId: link.unitId } : {}),
              ...(link.clientId ? { clientId: link.clientId } : {}),
            },
          });
          return true;
        } catch (error: any) {
          errors.push(`تعذر استعادة ربط التذكرة ${link.id}: ${error.message}`);
          return false;
        }
      }));
      linkedExisting += results.filter(Boolean).length;
    }

    // ── 6. Bulk create in batches ──────────────────────────────────────────────
    const BATCH = 200;
    let added = 0;
    let failed = 0;

    for (let i = 0; i < toCreate.length; i += BATCH) {
      const batch = toCreate.slice(i, i + BATCH);
      try {
        const result = await prisma.ticket.createMany({ data: batch, skipDuplicates: true });
        added += result.count;
      } catch (err: any) {
        failed += batch.length;
        errors.push(`batch ${i}-${i + BATCH}: ${err.message}`);
      }
    }

    // ── 7. Bulk update status/type ─────────────────────────────────────────────
    let updated = 0;
    if (toUpdate.length > 0) {
      const BATCH_UPD = 100;
      for (let i = 0; i < toUpdate.length; i += BATCH_UPD) {
        const batch = toUpdate.slice(i, i + BATCH_UPD);
        const updatePromises = batch.map((u) =>
          updateClassifiedTicket(u.id, {
              ...(u.status && !existingRows.some(t => t.id === u.id && (t.assignedSupervisorIds.length > 1 || closures(t.supervisorClosures).length)) ? { status: u.status as any, closedAt: u.closedAt ? new Date(u.closedAt) : null } : {}),
              ...(u.description ? { description: u.description } : {}),
              ...(u.type && u.type !== "unclassified"
                ? {
                    type: u.type,
                    typeId: u.typeId || null,
                    detectedTypes: u.detectedTypes ?? [u.type],
                    assigneeName: u.assigneeName,
                    assignedSupervisorIds: u.assignedSupervisorIds,
                  }
                : {}),
          }).catch((err) => {
            console.error(`[ImportUpdateError] ticket ${u.id}:`, err);
            return null;
          })
        );
        const results = await Promise.all(updatePromises);
        updated += results.filter(Boolean).length;
        sendProgress(0.7 + (i / toUpdate.length) * 0.25);
      }
    }

    // ── 7.5 Close every project ticket absent from the complete uploaded file ──
    // Use allTicketIds (before the recent-date optimization) so an old row that
    // exists in Excel is never mistaken for a missing ticket.
    let closedMissingCount = 0;
    let missingCount = 0;
    {
      const fileTicketIds = new Set(allTicketIds);
      const missingToUpdate = existingRows.filter(
        t => !fileTicketIds.has(normalizeTicketId(String(t.ticketId).trim()))
      );
      missingCount = missingToUpdate.length;

      if (closeMissingTickets && missingToUpdate.length > 0) {
        const missingIds = missingToUpdate.map(t => t.id);
        const BATCH_MIS = 200;
        for (let i = 0; i < missingIds.length; i += BATCH_MIS) {
          const batch = missingIds.slice(i, i + BATCH_MIS);
          const changed = await prisma.$transaction(async tx => {
            for (const id of [...batch].sort()) {
              await tx.$queryRaw`SELECT id FROM "Ticket" WHERE id = ${id} FOR UPDATE`;
            }
            const current = await tx.ticket.findMany({ where: { id: { in: batch } } });
            const changed: Array<{ id: string; oldStatus: string; newStatus: string }> = [];
            for (const ticket of current) {
              // Keep special outcomes distinct while closing every supervisor role.
              const special = ['absent', 'out_of_scope'].includes(String(ticket.status).toLowerCase());
              const nextStatus = special ? ticket.status : 'closed';
              const history = closures(ticket.supervisorClosures);
              const completedUids = new Set(history.map(item => item.supervisorUid));
              const currentStatuses = ticket.supervisorStatuses &&
                typeof ticket.supervisorStatuses === 'object' &&
                !Array.isArray(ticket.supervisorStatuses)
                  ? ticket.supervisorStatuses as Record<string, string>
                  : {};
              const allRoleUids = [...new Set([
                ...ticket.assignedSupervisorIds,
                ...history.map(item => item.supervisorUid),
                ...Object.keys(currentStatuses),
              ])];
              const newlyClosedUids = allRoleUids.filter(uid => !completedUids.has(uid));
              const now = new Date();
              const reason = nextStatus === 'absent'
                ? 'إغلاق تلقائي — عدم تواجد'
                : nextStatus === 'out_of_scope'
                  ? 'إغلاق تلقائي — سوء استخدام / خارج الاختصاص'
                  : 'إغلاق تلقائي بسبب عدم وجود التذكرة في ملف الإكسيل';
              const nextHistory = [
                ...history,
                ...newlyClosedUids.map(supervisorUid => ({
                  supervisorUid,
                  completedAt: now.toISOString(),
                  completedByUid: 'system:excel-import',
                  notes: reason,
                  items: [],
                })),
              ];
              const nextStatuses = {
                ...currentStatuses,
                ...Object.fromEntries(allRoleUids.map(uid => [uid, nextStatus])),
              };
              const needsUpdate = ticket.status !== nextStatus || !ticket.closedAt ||
                ticket.assignedSupervisorIds.length > 0 || newlyClosedUids.length > 0 ||
                allRoleUids.some(uid => currentStatuses[uid] !== nextStatus);
              if (needsUpdate) {
                await tx.ticket.update({
                  where: { id: ticket.id },
                  data: {
                    status: nextStatus,
                    closedAt: ticket.closedAt || now,
                    assignedSupervisorIds: [],
                    supervisorClosures: nextHistory,
                    supervisorStatuses: nextStatuses,
                  },
                });
                changed.push({ id: ticket.id, oldStatus: ticket.status, newStatus: nextStatus });
              }
            }
            return { processed: current.length, changed };
          });
          const auditData = changed.changed.map(item => ({
            ticketId: item.id,
            field: item.oldStatus === item.newStatus
              ? "تأكيد إغلاق تلقائي — التذكرة غير موجودة في ملف الإكسيل"
              : "status",
            oldValue: item.oldStatus,
            newValue: item.newStatus,
            changedBy: "النظام (إغلاق تلقائي بسبب عدم وجود التذكرة في ملف الإكسيل المرفوع)",
          }));
          if (auditData.length > 0) await prisma.ticketAudit.createMany({ data: auditData });
          closedMissingCount += changed.processed;
        }
      }
    }

    sendProgress(0.98);

    // ── 8. Log ─────────────────────────────────────────────────────────────────
    const classifiedCount = toCreate.filter(t => t.type !== 'unclassified').length;
    const unclassifiedCount = toCreate.filter(t => t.type === 'unclassified').length;
    console.log(
      `[ImportExcel] ${project.name} | ` +
      `ملف: ${rows.length} صف | تجاوز لقدامتها: ${skippedByDateFilter} | جديد: ${added} (مصنف: ${classifiedCount}, غير مصنف: ${unclassifiedCount}) | ` +
      `تحديث: ${updated} | إغلاق مفقود: ${closedMissingCount} | مكرر في الملف: ${skippedInFile} | موجود بدون تغيير: ${skippedInDB} | فشل: ${failed}`
    );
    if (unresolvedUnitRefs.size > 0) {
      console.warn(
        `[ImportExcel] ${project.name} | وحدات غير موجودة في النظام (${[...unresolvedUnitRefs.values()].reduce((a, b) => a + b, 0)} تذكرة):`,
        [...unresolvedUnitRefs.entries()].map(([ref, count]) => `${ref} (×${count})`).join(", ")
      );
    }
    if (unitsWithoutClient.size > 0) {
      console.warn(
        `[ImportExcel] ${project.name} | وحدات موجودة بدون عميل مرتبط (${[...unitsWithoutClient.values()].reduce((a, b) => a + b, 0)} تذكرة):`,
        [...unitsWithoutClient.entries()].map(([ref, count]) => `${ref} (×${count})`).join(", ")
      );
    }

    // Save to import history
    try {
      const existing = await prisma.systemSetting.findUnique({ where: { key: "importHistory" } });
      const history: any[] = (existing?.value as any[]) || [];
      history.unshift({
        timestamp: new Date().toISOString(),
        project: project.name,
        fileRows: rows.length,
        skippedByDateFilter,
        added, updated, closedMissing: closedMissingCount, skippedInFile, skippedInDB, failed,
        mode: "server-side",
      });
      await prisma.systemSetting.upsert({
        where: { key: "importHistory" },
        create: { key: "importHistory", value: history.slice(0, 50) },
        update: { value: history.slice(0, 50) },
      });
    } catch { /* non-critical */ }

    res.write(JSON.stringify({
      done: true,
      result: {
        ok: true,
        added,
        updated,
        linkedExisting,
        closedMissing: closedMissingCount,
        missingNotClosed: missingCount - closedMissingCount,
        skippedByDateFilter,
        skippedInFile,
        skippedInDB,
        failed,
        classified: classifiedCount,
        unclassified: unclassifiedCount,
        errors: errors.slice(0, 10),
        unresolvedUnits: [...unresolvedUnitRefs.entries()].slice(0, 20).map(([ref, count]) => ({ ref, count })),
        unitsWithoutClient: [...unitsWithoutClient.entries()].slice(0, 20).map(([ref, count]) => ({ ref, count })),
      }
    }) + "\n");
    res.end();
  } catch (err: any) {
    // Clean up temp file on error
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    console.error("[ImportExcel] error:", err);
    res.write(JSON.stringify({ error: err.message || "فشل الاستيراد" }) + "\n");
    res.end();
  }
});

export default router;
