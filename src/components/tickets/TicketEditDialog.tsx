import {AssignContractorDialog, type ContractorSelection} from './AssignContractorDialog';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { CalendarClock, Check, Link2, Paperclip, Upload, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { TypesSelector } from '@/components/tickets/TypesSelector';
import { UnifiedAppointmentDialog } from '@/components/tickets/UnifiedAppointmentDialog';
import { ticketEditApi, ProjectSupervisorOption } from '@/lib/ticketEditApi';
import { classifyTicketMedia, extractTicketMedia, isDisplayableTicketMedia } from '@/lib/ticketMedia';
import { ticketsApi, usersApi } from '@/lib/api';
import { invalidateTicketCache } from '@/lib/ticketCache';
import { ticketDetailText } from '@/i18n/ticketDetail';
import { ticketEditText } from '@/i18n/ticketEdit';
import { Ticket, TicketType } from '@/types';
import { cn } from '@/lib/utils';
import { toast } from 'sonner';
import { isActiveAppointmentTicketStatus } from '@/lib/ticket-appointment-state';

const t = ticketEditText.ar;
const detailText = ticketDetailText.ar;
const STATUS_OPTIONS = ['open', 'in_progress', 'waiting', 'pending', 'completed', 'closed', 'absent', 'out_of_scope', 'contractor', 'note'] as const;
const PRIORITY_OPTIONS = ['9', '7', '6', '4', '3'] as const;
const MAX_FILES = 6;
const MAX_FILE_SIZE = 25 * 1024 * 1024;
const ALLOWED_FILE_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/ogg',
]);

interface TicketEditDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  ticket: Ticket;
  onSaved: () => void | Promise<void>;
}

function normalizeStatus(status: string): string {
  if (status === 'in-progress') return 'in_progress';
  if (status === 'out-of-scope') return 'out_of_scope';
  return status;
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

function sameStringSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const right = new Set(b);
  return a.every(value => right.has(value));
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isSafeMediaLink(url: string): boolean {
  try {
    const parsed = new URL(url, window.location.origin);
    if (parsed.origin === window.location.origin) return parsed.protocol === 'https:' || parsed.protocol === 'http:';
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function TicketEditDialog({ open, onOpenChange, ticket, onSaved }: TicketEditDialogProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [status, setStatus] = useState('open');
  const [contractorOpen, setContractorOpen] = useState(false);
  const [appointmentOpen, setAppointmentOpen] = useState(false);
  const [contractorMode, setContractorMode] = useState<'contractor' | 'note'>('contractor');
  const [contractorSelection, setContractorSelection] = useState<ContractorSelection | null>(null);
  const [priority, setPriority] = useState('3');
  const [description, setDescription] = useState('');
  const [types, setTypes] = useState<TicketType[]>([]);
  const [subTypeIds, setSubTypeIds] = useState<string[]>([]);
  const [supervisors, setSupervisors] = useState<ProjectSupervisorOption[]>([]);
  const [supervisorIds, setSupervisorIds] = useState<string[]>([]);
  const [initialSupervisorIds, setInitialSupervisorIds] = useState<string[]>([]);
  const [supervisorsLoading, setSupervisorsLoading] = useState(false);
  const [attachmentLinks, setAttachmentLinks] = useState<string[]>([]);
  const [attachmentInput, setAttachmentInput] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [saving, setSaving] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);
  const [isSupervisor, setIsSupervisor] = useState(false);
  const [canEditSupervisors, setCanEditSupervisors] = useState(false);
  const [adminRoleResolved, setAdminRoleResolved] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [pendingStatusChange, setPendingStatusChange] = useState<{
    newStatus: string;
    selectedUids: string[];
  } | null>(null);

  useEffect(() => {
    if (!open) return;
    let active = true;
    setAdminRoleResolved(false);
    usersApi.getMe()
      .then(user => {
        if (!active) return;
        setIsAdmin(user?.role === 'admin');
        setIsSupervisor(user?.role === 'supervisor');
        const assignedIds = ticket.assignedSupervisorIds?.length
          ? ticket.assignedSupervisorIds
          : ticket.assignedSupervisorId ? [ticket.assignedSupervisorId] : [];
        setCanEditSupervisors(user?.role !== 'supervisor' || assignedIds.includes(user?.uid));
      })
      .catch(() => { if (active) setIsAdmin(false); })
      .finally(() => { if (active) setAdminRoleResolved(true); });

    const parsed = extractTicketMedia(ticket.description);
    const initialTypes = ticket.detectedTypes?.length
      ? unique(ticket.detectedTypes as TicketType[])
      : [ticket.type as TicketType].filter(Boolean);
    const existingSupervisorIds = unique(
      ticket.assignedSupervisorIds?.length
        ? ticket.assignedSupervisorIds
        : ticket.assignedSupervisorId
          ? [ticket.assignedSupervisorId]
          : [],
    );

    setStatus(normalizeStatus(ticket.status));
    setContractorSelection(null);
    setContractorOpen(false);
    setAppointmentOpen(false);
    setPendingStatusChange(null);
    setPriority(String(ticket.priority));
    setDescription(parsed.cleanText);
    setTypes(initialTypes);
    setSubTypeIds(unique(ticket.detectedSubTypeIds ?? []));
    setSupervisorIds(existingSupervisorIds);
    setInitialSupervisorIds(existingSupervisorIds);
    setAttachmentLinks(unique(parsed.items.map(item => item.url)));
    setAttachmentInput('');
    setFiles([]);
    return () => { active = false; };
  }, [open, ticket]);

  useEffect(() => {
    if (!open || !ticket.projectId) return;
    let active = true;
    setSupervisorsLoading(true);

    ticketEditApi.getProjectSupervisors(ticket.projectId)
      .then(items => {
        if (active) setSupervisors(items);
      })
      .catch(() => {
        if (active) {
          setSupervisors([]);
          toast.error(t.supervisorsFailed);
        }
      })
      .finally(() => {
        if (active) setSupervisorsLoading(false);
      });

    return () => {
      active = false;
    };
  }, [open, ticket.projectId]);

  const selectedSupervisorNames = useMemo(
    () => supervisors.filter(item => supervisorIds.includes(item.uid)),
    [supervisors, supervisorIds],
  );

  const allRoleUids = useMemo(() => {
    const assigned = ticket.assignedSupervisorIds ?? [];
    const completed = (ticket.supervisorClosures ?? []).map(h => h.supervisorUid);
    return [...new Set([...assigned, ...completed])];
  }, [ticket.assignedSupervisorIds, ticket.supervisorClosures]);

  const isSharedTicket = allRoleUids.length > 1;

  const supervisorNameMap = useMemo(() => {
    const map = new Map<string, string>();
    (ticket.assignedSupervisors ?? []).forEach(s => map.set(s.id, s.name));
    (ticket.supervisorClosures ?? []).forEach(h => {
      if (h.supervisorName) map.set(h.supervisorUid, h.supervisorName);
    });
    supervisors.forEach(s => map.set(s.uid, s.displayName));
    return map;
  }, [ticket.assignedSupervisors, ticket.supervisorClosures, supervisors]);

  const addAttachmentLink = () => {
    const value = attachmentInput.trim();
    const item = classifyTicketMedia(value);
    if (!item || !isDisplayableTicketMedia(item) || !isSafeMediaLink(item.url)) {
      toast.error(t.invalidMediaLink);
      return;
    }
    if (attachmentLinks.includes(item.url)) {
      toast.error(t.duplicateMediaLink);
      return;
    }
    setAttachmentLinks(current => [...current, item.url]);
    setAttachmentInput('');
  };

  const handleFiles = (selected: FileList | null) => {
    if (!selected?.length) return;
    const incoming = Array.from(selected);
    if (files.length + incoming.length > MAX_FILES) {
      toast.error(t.tooManyFiles);
      if (fileInputRef.current) fileInputRef.current.value = '';
      return;
    }

    const invalid = incoming.some(file => !ALLOWED_FILE_TYPES.has(file.type) || file.size > MAX_FILE_SIZE || file.size <= 0);
    if (invalid) {
      toast.error(t.invalidFile);
      if (fileInputRef.current) fileInputRef.current.value = '';
      return;
    }

    setFiles(current => [...current, ...incoming]);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const toggleSupervisor = (uid: string) => {
    setSupervisorIds(current => current.includes(uid) ? current.filter(id => id !== uid) : [...current, uid]);
  };

  const selectStatus = (value: string) => {
    if (value === 'contractor' || value === 'note') {
      setContractorMode(value);
      setContractorOpen(true);
      return;
    }
    setStatus(value);
    setContractorSelection(null);
  };

  const applyPendingStatusChange = async () => {
    if (!pendingStatusChange || !pendingStatusChange.selectedUids.length || saving) return;
    setSaving(true);
    try {
      for (const uid of pendingStatusChange.selectedUids) {
        await ticketsApi.bulkStatus([ticket.id], pendingStatusChange.newStatus, uid);
      }
      invalidateTicketCache();
      toast.success(t.saved);
      setPendingStatusChange(null);
      onOpenChange(false);
      await onSaved();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t.saveFailed);
    } finally {
      setSaving(false);
    }
  };

  const save = async () => {
    if (!types.length || !adminRoleResolved) return;
    setSaving(true);

    try {
      let uploadedLinks: string[] = [];
      if (files.length) {
        setUploading(true);
        try {
          const uploaded = await ticketEditApi.uploadAttachments(ticket.id, files);
          uploadedLinks = uploaded.map(item => new URL(item.url, window.location.origin).toString());
        } catch {
          toast.error(t.uploadFailed);
          return;
        } finally {
          setUploading(false);
        }
      }

      const finalLinks = unique([...attachmentLinks, ...uploadedLinks]);
      const finalDescription = [description.trim(), ...finalLinks].filter(Boolean).join('\n');
      const selected = supervisors.filter(item => supervisorIds.includes(item.uid));
      const supervisorsChanged = !sameStringSet(initialSupervisorIds, supervisorIds);

      const statusChanged = normalizeStatus(ticket.status) !== status;
      const needsSupervisorTarget = statusChanged && isSharedTicket && !isAdmin;

      await ticketsApi.update(ticket.id, {
        ...(statusChanged && !needsSupervisorTarget ? {status} : {}),
        priority: Number.isFinite(Number(priority)) ? Number(priority) : priority,
        description: finalDescription,
        ...(!isSupervisor ? {
          type: types[0],
          detectedTypes: types,
          detectedSubTypeIds: subTypeIds,
        } : {}),
        ...(supervisorsChanged && canEditSupervisors ? {
          assignedSupervisorIds: supervisorIds,
          ...(!isSupervisor ? {assigneeName: selected.map(supervisor => supervisor.displayName).filter(Boolean).join('، ') || null} : {}),
        } : {}),
        ...(!needsSupervisorTarget && contractorSelection && contractorSelection.status === status ? contractorSelection : {}),
      });

      invalidateTicketCache();

      if (needsSupervisorTarget) {
        toast.success(t.saved + ' — اختر المشرف لتطبيق تغيير الحالة');
        setPendingStatusChange({newStatus: status, selectedUids: []});
        return;
      }

      toast.success(t.saved);
      onOpenChange(false);
      await onSaved();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t.saveFailed);
    } finally {
      setSaving(false);
      setUploading(false);
    }
  };

  return (
    <>
    <Dialog open={open && !contractorOpen && !appointmentOpen} onOpenChange={nextOpen => { if (!saving && !appointmentOpen) onOpenChange(nextOpen); }}>
      <DialogContent
        className="max-h-[92dvh] w-[calc(100vw-1.25rem)] max-w-[calc(100vw-1.25rem)] overflow-x-hidden overflow-y-auto rounded-3xl p-0 sm:max-w-2xl"
        dir="rtl"
      >
        <DialogHeader className="sticky top-0 z-20 min-w-0 max-w-full border-b border-border/60 bg-background/95 px-4 py-4 backdrop-blur sm:px-6">
          <DialogTitle className="min-w-0 break-words text-right text-lg font-black">{t.title}</DialogTitle>
        </DialogHeader>

        <div className="min-w-0 max-w-full space-y-5 overflow-x-hidden px-4 py-4 sm:px-6">
          <div className="grid min-w-0 max-w-full grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="min-w-0 max-w-full space-y-1.5">
              <label className="text-xs font-bold text-muted-foreground">{t.status}</label>
              <Select value={status} onValueChange={selectStatus}>
                <SelectTrigger className="w-full min-w-0 max-w-full rounded-xl"><SelectValue placeholder={t.selectStatus} /></SelectTrigger>
                <SelectContent>
                  {STATUS_OPTIONS.map(value => <SelectItem key={value} value={value}>{detailText.statuses[value]}</SelectItem>)}
                </SelectContent>
              </Select>
              {(status === 'contractor' || status === 'note') && (
                <>
                  <Button type="button" variant="outline" size="sm" className="w-full rounded-xl" onClick={() => selectStatus(status)}>
                    {status === 'contractor' ? 'اختيار / تغيير المقاول' : 'تعديل الملاحظة'}
                  </Button>
                  <p className="break-words text-xs text-muted-foreground">
                    {contractorSelection ? (status === 'note' ? contractorSelection.contractorNote : contractorSelection.assigneeName) : (status === 'note' ? ticket.contractorNote : ticket.contractorName)}
                  </p>
                </>
              )}
            </div>
            <div className="min-w-0 max-w-full space-y-1.5">
              <label className="text-xs font-bold text-muted-foreground">{t.priority}</label>
              <Select value={priority} onValueChange={setPriority}>
                <SelectTrigger className="w-full min-w-0 max-w-full rounded-xl"><SelectValue placeholder={t.selectPriority} /></SelectTrigger>
                <SelectContent>
                  {PRIORITY_OPTIONS.map(value => <SelectItem key={value} value={value}>{detailText.priorities[value]}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-amber-500/20 bg-amber-500/5 p-3 sm:p-4">
            <div className="flex min-w-0 items-center gap-2 text-right">
              <CalendarClock className="h-5 w-5 shrink-0 text-amber-600" />
              <div>
                <p className="text-sm font-bold">موعد الصيانة</p>
                <p className="text-xs text-muted-foreground">
                  {ticket.appointmentTime || (ticket.appointment?.date
                    ? [ticket.appointment.date, ticket.appointment.time].filter(Boolean).join(' ')
                    : 'لا يوجد موعد مرتبط بالتذكرة')}
                </p>
              </div>
            </div>
            {isActiveAppointmentTicketStatus(ticket as any) && (
              <Button type="button" variant="outline" className="rounded-xl"
                disabled={saving || uploading} onClick={() => setAppointmentOpen(true)}>
                {ticket.appointmentId ? 'تعديل الموعد' : 'حجز موعد'}
              </Button>
            )}
          </div>

          <div className="min-w-0 max-w-full space-y-1.5 overflow-hidden">
            <label className="text-xs font-bold text-muted-foreground">{t.description}</label>
            <Textarea
              value={description}
              onChange={event => setDescription(event.target.value)}
              placeholder={t.descriptionPlaceholder}
              className="min-h-36 w-full min-w-0 max-w-full resize-y overflow-x-hidden whitespace-pre-wrap break-words rounded-xl text-right leading-6 [overflow-wrap:anywhere]"
            />
          </div>

          <div className="min-w-0 max-w-full rounded-2xl border border-border/60 p-3 sm:p-4">
            <TypesSelector
              label={t.typeSelectorLabel}
              value={types}
              onChange={setTypes}
              min={1}
              showSubTypes
              selectedSubTypeIds={subTypeIds}
              onSubTypeChange={setSubTypeIds}
              className="min-w-0 max-w-full [&>div]:min-w-0 [&>div]:max-w-full [&_button]:max-w-full"
            />
            <p className="mt-2 break-words text-[11px] leading-5 text-muted-foreground">{t.classificationHint}</p>
          </div>

          <div className="min-w-0 max-w-full space-y-2 overflow-hidden rounded-2xl border border-border/60 p-3 sm:p-4">
            <p className="text-xs font-bold text-muted-foreground">{t.supervisors}</p>
            {isSupervisor && !canEditSupervisors && <p className="text-[11px] text-muted-foreground">تعديل المشرفين متاح للمشرفين المسندين حاليًا للتذكرة فقط.</p>}
            {supervisorsLoading ? (
              <p className="text-xs text-muted-foreground">{t.supervisorsLoading}</p>
            ) : supervisors.length ? (
              <div className="grid min-w-0 max-w-full grid-cols-1 gap-2 sm:grid-cols-2">
                {supervisors.map(supervisor => {
                  const selected = supervisorIds.includes(supervisor.uid);
                  return (
                    <button
                      key={supervisor.uid}
                      type="button"
                      onClick={() => toggleSupervisor(supervisor.uid)}
                      disabled={!canEditSupervisors || supervisorsLoading || saving}
                      className={cn(
                        'flex min-w-0 max-w-full items-center justify-between gap-3 overflow-hidden rounded-xl border px-3 py-2.5 text-right transition-colors disabled:cursor-not-allowed disabled:opacity-60',
                        selected ? 'border-primary/35 bg-primary/10 text-primary' : 'border-border bg-background hover:bg-muted/50',
                      )}
                    >
                      <span className="min-w-0 flex-1 break-words text-sm font-bold [overflow-wrap:anywhere]">{supervisor.displayName}</span>
                      <span className={cn('flex h-5 w-5 shrink-0 items-center justify-center rounded-md border', selected ? 'border-primary bg-primary text-primary-foreground' : 'border-border')}>
                        {selected && <Check className="h-3.5 w-3.5" />}
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">{t.supervisorsEmpty}</p>
            )}
            {selectedSupervisorNames.length > 0 && (
              <div className="flex min-w-0 max-w-full flex-wrap gap-1.5 overflow-hidden pt-1">
                {selectedSupervisorNames.map(supervisor => (
                  <span key={supervisor.uid} className="max-w-full break-words rounded-full bg-primary/10 px-2.5 py-1 text-[11px] font-bold text-primary [overflow-wrap:anywhere]">
                    {supervisor.displayName}
                  </span>
                ))}
              </div>
            )}
          </div>

          <div className="min-w-0 max-w-full space-y-3 overflow-hidden rounded-2xl border border-border/60 p-3 sm:p-4">
            <div className="flex min-w-0 max-w-full items-center gap-2">
              <Link2 className="h-4 w-4 shrink-0 text-primary" />
              <p className="min-w-0 break-words text-xs font-bold text-muted-foreground">{t.mediaLinks}</p>
            </div>
            <div className="flex w-full min-w-0 max-w-full flex-col gap-2 sm:flex-row">
              <Input
                value={attachmentInput}
                onChange={event => setAttachmentInput(event.target.value)}
                onKeyDown={event => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    addAttachmentLink();
                  }
                }}
                placeholder={t.mediaLinkPlaceholder}
                dir="ltr"
                className="w-full min-w-0 max-w-full flex-1 rounded-xl sm:w-0"
              />
              <Button type="button" variant="outline" className="max-w-full shrink-0 rounded-xl" onClick={addAttachmentLink}>
                <Link2 className="me-1.5 h-4 w-4 shrink-0" />
                <span className="min-w-0 truncate">{t.addLink}</span>
              </Button>
            </div>
            <p className="break-words text-[11px] leading-5 text-muted-foreground">{t.mediaLinkHint}</p>

            {attachmentLinks.length > 0 && (
              <div className="min-w-0 max-w-full space-y-2 overflow-hidden">
                {attachmentLinks.map(link => (
                  <div key={link} className="flex w-full min-w-0 max-w-full items-start gap-2 overflow-hidden rounded-xl bg-muted/40 px-3 py-2">
                    <span className="min-w-0 flex-1 whitespace-normal break-all text-xs leading-5 [overflow-wrap:anywhere]" dir="ltr">{link}</span>
                    <button
                      type="button"
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                      aria-label={t.removeLink}
                      title={t.removeLink}
                      onClick={() => setAttachmentLinks(current => current.filter(item => item !== link))}
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="min-w-0 max-w-full space-y-3 overflow-hidden rounded-2xl border border-border/60 p-3 sm:p-4">
            <div className="flex min-w-0 max-w-full items-center gap-2">
              <Paperclip className="h-4 w-4 shrink-0 text-primary" />
              <p className="min-w-0 break-words text-xs font-bold text-muted-foreground">{t.uploadFiles}</p>
            </div>
            <input
              ref={fileInputRef}
              type="file"
              className="hidden"
              multiple
              accept="image/jpeg,image/png,image/webp,image/gif,video/mp4,video/webm,video/quicktime,video/ogg"
              onChange={event => handleFiles(event.target.files)}
            />
            <Button type="button" variant="outline" className="w-full min-w-0 max-w-full rounded-xl border-dashed" onClick={() => fileInputRef.current?.click()}>
              <Upload className="me-2 h-4 w-4 shrink-0" />
              <span className="min-w-0 truncate">{t.chooseFiles}</span>
            </Button>
            <p className="break-words text-[11px] leading-5 text-muted-foreground">{t.uploadHint}</p>

            {files.length > 0 && (
              <div className="min-w-0 max-w-full space-y-2 overflow-hidden">
                <p className="text-[11px] font-bold text-muted-foreground">{t.selectedFiles}</p>
                {files.map((file, index) => (
                  <div key={`${file.name}-${file.lastModified}-${index}`} className="flex w-full min-w-0 max-w-full items-start gap-2 overflow-hidden rounded-xl bg-muted/40 px-3 py-2">
                    <span className="min-w-0 flex-1 break-all text-xs font-medium leading-5 [overflow-wrap:anywhere]">{file.name}</span>
                    <span className="shrink-0 text-[10px] text-muted-foreground" dir="ltr">{formatFileSize(file.size)}</span>
                    <button
                      type="button"
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                      aria-label={t.removeFile}
                      title={t.removeFile}
                      onClick={() => setFiles(current => current.filter((_, itemIndex) => itemIndex !== index))}
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {pendingStatusChange && (
          <div className="border-t border-border/60 bg-muted/30 px-4 py-4 sm:px-6" dir="rtl">
            <p className="mb-3 text-sm font-semibold text-right">
              تم حفظ البيانات — اختر المشرف لتطبيق تغيير الحالة:
            </p>
            <div className="mb-3 space-y-2">
              {allRoleUids.map(uid => {
                const isSelected = pendingStatusChange.selectedUids.includes(uid);
                return (
                  <Button key={uid} type="button"
                    variant={isSelected ? 'default' : 'outline'}
                    disabled={saving}
                    className="w-full justify-start text-right rounded-xl"
                    onClick={() => setPendingStatusChange(prev => prev ? {
                      ...prev,
                      selectedUids: isSelected
                        ? prev.selectedUids.filter(id => id !== uid)
                        : [...prev.selectedUids, uid],
                    } : null)}>
                    {supervisorNameMap.get(uid) || uid}
                  </Button>
                );
              })}
            </div>
            <div className="flex gap-2 justify-end">
              <Button type="button" variant="ghost" disabled={saving}
                onClick={() => { setPendingStatusChange(null); onOpenChange(false); void onSaved(); }}>
                تخطي
              </Button>
              <Button type="button" disabled={!pendingStatusChange.selectedUids.length || saving}
                onClick={applyPendingStatusChange}>
                {saving ? t.saving : 'تطبيق الحالة'}
              </Button>
            </div>
          </div>
        )}

        <DialogFooter className="sticky bottom-0 z-20 min-w-0 max-w-full border-t border-border/60 bg-background/95 px-4 py-3 backdrop-blur sm:px-6">
          <Button onClick={save} disabled={saving || !types.length || !adminRoleResolved || !!pendingStatusChange} className="w-full min-w-0 max-w-full rounded-xl sm:w-auto">
            {uploading ? t.uploading : saving ? t.saving : t.save}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <UnifiedAppointmentDialog
      open={open && appointmentOpen}
      onOpenChange={setAppointmentOpen}
      tickets={[{
        id: ticket.id,
        ticketId: ticket.ticketId,
        projectId: ticket.projectId,
        clientId: ticket.clientId || undefined,
        clientName: ticket.clientName,
        unitId: ticket.unitId,
        unitNumber: ticket.unitNumber,
        appointmentId: ticket.appointmentId,
        appointmentTime: ticket.appointmentTime || undefined,
        assignedSupervisorIds: ticket.assignedSupervisorIds,
        type: ticket.type,
        detectedTypes: ticket.detectedTypes,
        status: ticket.status,
      }]}
      onSuccess={() => {
        invalidateTicketCache();
        setAppointmentOpen(false);
        void onSaved();
      }}
    />
    <AssignContractorDialog
      open={open && contractorOpen}
      onOpenChange={setContractorOpen}
      tickets={[ticket]}
      projectId={ticket.projectId}
      initialMode={contractorMode}
      onSuccess={() => {}}
      onSelection={selection => {
        setContractorSelection(selection);
        setStatus(selection.status);
      }}
    />
    </>
  );
}
