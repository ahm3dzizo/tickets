import React, { useEffect, useState, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import { MessageSquare, X, Loader2, CheckCircle2, Copy, Check, QrCode, Phone, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { whatsappApi } from '@/lib/api';
import { cn } from '@/lib/utils';
import { toast } from 'sonner';
import { io } from 'socket.io-client';
import { useAuth } from '@/contexts/AuthContext';

type BannerState = 'hidden' | 'visible' | 'dismissed';
type DialogStep = 'phone' | 'code' | 'verifying' | 'connected';
type PairMethod = 'code' | 'qr';

const DISMISS_KEY = 'wa_banner_dismissed';

export function WhatsAppBanner() {
  const [banner, setBanner] = useState<BannerState>('hidden');
  const [dialogOpen, setDialogOpen] = useState(false);
  const [step, setStep] = useState<DialogStep>('phone');
  const [phone, setPhone] = useState('');
  const [pairingCode, setPairingCode] = useState('');
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  const [pairMethod, setPairMethod] = useState<PairMethod>('code');
  const [qr, setQr] = useState<string | null>(null);
  const [loadingQR, setLoadingQR] = useState(false);
  const qrPollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const { user } = useAuth();

  // Check WA status once on mount
  const checkStatus = useCallback(async () => {
    if (sessionStorage.getItem(DISMISS_KEY)) return;
    try {
      const s = await whatsappApi.getStatus();
      if (!s.connected) setBanner('visible');
    } catch {}
  }, []);

  useEffect(() => { checkStatus(); }, [checkStatus]);

  // ── Socket.IO Real-time Updates ──────────────────────────────────────────
  useEffect(() => {
    if (!user?.uid) return;
    const socket = io(window.location.origin, {
      auth: { token: localStorage.getItem('retal_auth_token') }
    });

    socket.on(`wa-status-${user.uid}`, (newStatus: any) => {
      if (newStatus?.qr && typeof newStatus.qr === 'string') {
        setQr(newStatus.qr.startsWith('data:') ? newStatus.qr : `data:image/png;base64,${newStatus.qr}`);
        setLoadingQR(false);
        if (qrPollRef.current) { clearInterval(qrPollRef.current); qrPollRef.current = null; }
      }
      if (newStatus.connected) {
        if (qrPollRef.current) { clearInterval(qrPollRef.current); qrPollRef.current = null; }
        setStep('connected');
        setBanner('dismissed');
        sessionStorage.setItem(DISMISS_KEY, '1');
      } else if (!newStatus.connected) {
        if (!sessionStorage.getItem(DISMISS_KEY)) {
          setBanner('visible');
        }
      }
    });

    return () => { socket.disconnect(); };
  }, [user?.uid]);

  const dismiss = () => {
    sessionStorage.setItem(DISMISS_KEY, '1');
    setBanner('dismissed');
  };

  const openDialog = () => {
    setStep('phone');
    setPhone('');
    setPairingCode('');
    setQr(null);
    setPairMethod('code');
    setDialogOpen(true);
  };

  const stopQrPolling = () => {
    if (qrPollRef.current) { clearInterval(qrPollRef.current); qrPollRef.current = null; }
  };

  const fetchQr = async () => {
    stopQrPolling();
    setLoadingQR(true);
    const applyQr = (value?: string) => {
      if (!value || typeof value !== 'string') return false;
      setQr(value.startsWith('data:') ? value : `data:image/png;base64,${value}`);
      return true;
    };
    try {
      const first = await whatsappApi.getQR();
      if (!applyQr(first?.qr)) {
        let attempts = 0;
        setLoadingQR(true);
        qrPollRef.current = setInterval(async () => {
          attempts++;
          try {
            const next = await whatsappApi.getQR();
            if (applyQr(next?.qr) || attempts >= 10) {
              stopQrPolling();
              setLoadingQR(false);
            }
          } catch {
            if (attempts >= 10) { stopQrPolling(); setLoadingQR(false); }
          }
        }, 1500);
      }
    } catch (err: any) {
      toast.error(err?.message ?? 'تعذّر جلب رمز QR');
    } finally {
      // Keep the loading state active while waiting for the gateway to emit its QR.
    }
  };

  const choosePairMethod = (method: PairMethod) => {
    setPairMethod(method);
    if (method === 'code') {
      stopQrPolling();
      setStep('phone');
    } else {
      setQr(null);
      fetchQr();
    }
  };

  const closeDialog = () => {
    stopQrPolling();
    setDialogOpen(false);
  };

  useEffect(() => () => stopQrPolling(), []);

  const requestCode = async () => {
    if (!phone.trim()) return;
    setLoading(true);
    try {
      const data = await whatsappApi.pairByPhone(phone.trim());
      setPairingCode(data.code);
      setStep('code');
    } catch (err: any) {
      toast.error(err?.message ?? 'تعذّر طلب كود الربط — تأكد من تشغيل خدمة الواتساب');
    } finally {
      setLoading(false);
    }
  };

  const verifyConnection = async () => {
    setStep('verifying');
    try {
      // Use /verify endpoint which polls for up to 30s until API comes up
      const result = await whatsappApi.verify();
      if (result.connected) {
        setStep('connected');
        setBanner('dismissed');
        sessionStorage.setItem(DISMISS_KEY, '1');
        toast.success('تم ربط واتسابك بنجاح 🎉');
      } else {
        toast.error('لم يتم الربط بعد — أدخل الكود في واتساب أولاً ثم حاول مجدداً');
        setStep('code');
      }
    } catch {
      toast.error('تعذّر التحقق — حاول مرة أخرى');
      setStep('code');
    }
  };

  const copyCode = () => {
    navigator.clipboard.writeText(pairingCode).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };

  if (banner !== 'visible') return null;

  return (
    <>
      {/* ── Banner ─────────────────────────────────────────────────────── */}
      <div className="mb-4 sm:mb-6 rounded-2xl bg-emerald-600/90 backdrop-blur-sm border border-emerald-500/40 shadow-lg shadow-emerald-950/20 px-4 py-3 flex items-center justify-between gap-3 shrink-0 print:hidden">
        {/* Dismiss */}
        <button
          onClick={dismiss}
          className="text-emerald-100 hover:text-white hover:bg-emerald-500/30 rounded-lg p-1.5 transition-colors shrink-0"
          aria-label="إغلاق"
        >
          <X className="w-4 h-4" />
        </button>

        {/* Center: message */}
        <div className="flex min-w-0 items-center gap-2.5 flex-1 justify-center text-center">
          <MessageSquare className="w-4 h-4 text-emerald-100 shrink-0" />
          <span className="text-white text-xs sm:text-sm font-bold leading-relaxed">
            واتسابك غير مرتبط — الرسائل التلقائية لن ترسل حتى تقوم بالربط
          </span>
        </div>

        {/* CTA */}
        <Button
          size="sm"
          onClick={openDialog}
          className="bg-emerald-950 text-white hover:bg-emerald-900 border border-white/25 font-extrabold rounded-xl h-9 px-4 text-xs shrink-0 shadow-md transition-all"
        >
          ربط الآن
        </Button>
      </div>

      {/* ── Dialog ─────────────────────────────────────────────────────── */}
      {dialogOpen && createPortal(
        <div className="fixed inset-0 z-[10000] isolate flex items-center justify-center overflow-y-auto overscroll-contain bg-black/60 p-4 pt-[calc(env(safe-area-inset-top)+1rem)] pb-[calc(env(safe-area-inset-bottom)+1rem)] backdrop-blur-sm">
          {/* Backdrop */}
          <div
            className="absolute inset-0"
            onClick={() => step !== 'verifying' && closeDialog()}
          />

          {/* Panel */}
          <div className="relative my-auto max-h-[calc(100dvh-env(safe-area-inset-top)-env(safe-area-inset-bottom)-2rem)] w-full max-w-md overflow-y-auto overscroll-contain rounded-3xl border border-border bg-card p-6 shadow-2xl space-y-5 animate-in fade-in zoom-in-95 duration-200">
            {/* Header */}
            <div className="flex items-center justify-between">
              <button
                onClick={closeDialog}
                className="text-muted-foreground hover:text-foreground transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
              <div className="flex items-center gap-2">
                <h2 className="text-foreground font-bold text-lg">ربط واتساب</h2>
                <div className="w-9 h-9 rounded-xl bg-emerald-500/10 flex items-center justify-center">
                  <MessageSquare className="w-5 h-5 text-emerald-400" />
                </div>
              </div>
            </div>

            {step !== 'verifying' && step !== 'connected' && (
              <div className="grid grid-cols-2 gap-2 rounded-xl bg-muted/60 p-1" dir="rtl">
                <button type="button" onClick={() => choosePairMethod('code')}
                  className={cn('flex items-center justify-center gap-2 rounded-lg px-3 py-2.5 text-sm font-bold transition-colors', pairMethod === 'code' ? 'bg-card text-emerald-500 shadow-sm' : 'text-muted-foreground hover:text-foreground')}>
                  <Phone className="w-4 h-4" /> الربط برقم الهاتف
                </button>
                <button type="button" onClick={() => choosePairMethod('qr')}
                  className={cn('flex items-center justify-center gap-2 rounded-lg px-3 py-2.5 text-sm font-bold transition-colors', pairMethod === 'qr' ? 'bg-card text-emerald-500 shadow-sm' : 'text-muted-foreground hover:text-foreground')}>
                  <QrCode className="w-4 h-4" /> الربط برمز QR
                </button>
              </div>
            )}

            {pairMethod === 'qr' && step !== 'verifying' && step !== 'connected' && (
              <div className="space-y-4">
                <p className="text-muted-foreground text-sm text-center">افتح واتساب على هاتفك ثم الأجهزة المرتبطة ← ربط جهاز، وامسح الرمز.</p>
                <div className="min-h-56 flex items-center justify-center">
                  {loadingQR ? (
                    <div className="flex flex-col items-center gap-3 py-10"><Loader2 className="w-8 h-8 animate-spin text-emerald-500" /><p className="text-muted-foreground text-xs">جاري تحميل رمز QR...</p></div>
                  ) : qr ? (
                    <div className="rounded-2xl bg-white p-3 shadow-lg"><img src={qr} alt="WhatsApp QR Code" className="h-52 w-52 object-contain" /></div>
                  ) : (
                    <div className="text-center space-y-3 py-8"><p className="text-muted-foreground text-sm">رمز QR غير جاهز حالياً.</p><Button onClick={fetchQr} className="bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl">إعادة المحاولة</Button></div>
                  )}
                </div>
                {qr && <div className="flex items-center justify-center gap-2 text-xs text-muted-foreground"><Loader2 className="w-3.5 h-3.5 animate-spin" /> في انتظار مسح الرمز...</div>}
                <Button variant="outline" onClick={fetchQr} disabled={loadingQR} className="w-full rounded-xl h-10 gap-2"><RefreshCw className="w-4 h-4" /> تحديث الرمز</Button>
              </div>
            )}

            {/* ── Step: phone ── */}
            {pairMethod === 'code' && step === 'phone' && (
              <div className="space-y-4">
                <p className="text-muted-foreground text-sm text-right leading-relaxed">
                  أدخل رقم هاتفك المرتبط بواتساب، وسنرسل لك كود ربط مكون من 8 أرقام.
                </p>

                <div className="space-y-1.5">
                  <Label className="text-muted-foreground text-xs font-bold text-right block">رقم الهاتف</Label>
                  <Input
                    value={phone}
                    onChange={e => setPhone(e.target.value)}
                    onKeyDown={e => e.key === 'Enter' && requestCode()}
                    placeholder="05xxxxxxxx أو 01xxxxxxxxx أو مع كود الدولة"
                    dir="ltr"
                    className="bg-muted/50 border-transparent focus:border-emerald-500/40 rounded-xl h-11 text-foreground text-left font-mono"
                  />
                </div>

                <Button
                  onClick={requestCode}
                  disabled={loading || !phone.trim()}
                  className="w-full bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl h-11 font-bold gap-2 shadow-md"
                >
                  {loading
                    ? <Loader2 className="w-4 h-4 animate-spin" />
                    : <MessageSquare className="w-4 h-4" />}
                  طلب كود الربط
                </Button>
              </div>
            )}

            {/* ── Step: code ── */}
            {pairMethod === 'code' && step === 'code' && (
              <div className="space-y-4">
                <div className="bg-emerald-500/10 border border-emerald-500/20 rounded-2xl p-4 text-center space-y-2">
                  <p className="text-emerald-400 text-xs font-bold">كود الربط المخصص لهاتفك</p>
                  <div className="flex items-center justify-center gap-3">
                    <button
                      onClick={copyCode}
                      className="bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 p-2 rounded-xl transition-all"
                      title="نسخ الكود"
                    >
                      {copied ? <Check className="w-5 h-5 text-emerald-400" /> : <Copy className="w-5 h-5" />}
                    </button>
                    <span className="font-mono text-3xl font-black text-foreground tracking-[0.25em] select-all bg-card/60 px-4 py-1.5 rounded-xl border border-emerald-500/30">
                      {pairingCode.length === 8 ? `${pairingCode.slice(0, 4)} - ${pairingCode.slice(4)}` : pairingCode}
                    </span>
                  </div>
                </div>

                <div className="bg-muted/50 rounded-2xl p-4 space-y-2 text-right">
                  <p className="text-foreground font-bold text-sm">خطوات الربط:</p>
                  <ol className="text-muted-foreground text-sm space-y-1 list-decimal list-inside">
                    <li>افتح واتساب على هاتفك</li>
                    <li>اضغط على ⋮ ← الأجهزة المرتبطة</li>
                    <li>اختر «ربط جهاز»</li>
                    <li>اضغط «ربط عبر رقم الهاتف»</li>
                    <li>أدخل الكود أعلاه</li>
                  </ol>
                </div>

                <div className="flex gap-3">
                  <Button
                    variant="outline"
                    onClick={() => { setPairMethod('code'); setStep('phone'); }}
                    className="flex-1 rounded-xl h-10 text-sm"
                  >
                    رقم مختلف
                  </Button>
                  <Button
                    onClick={verifyConnection}
                    className="flex-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl h-10 font-bold text-sm"
                  >
                    تم الربط ✓
                  </Button>
                </div>
              </div>
            )}

            {/* ── Step: verifying ── */}
            {step === 'verifying' && (
              <div className="flex flex-col items-center justify-center py-8 gap-3">
                <Loader2 className="w-8 h-8 animate-spin text-emerald-400" />
                <p className="text-muted-foreground text-sm">جاري التحقق من الاتصال…</p>
              </div>
            )}

            {/* ── Step: connected ── */}
            {step === 'connected' && (
              <div className="flex flex-col items-center justify-center py-8 gap-3">
                <div className="w-14 h-14 rounded-full bg-emerald-500/20 flex items-center justify-center">
                  <CheckCircle2 className="w-8 h-8 text-emerald-400" />
                </div>
                <p className="text-foreground font-bold">تم الربط بنجاح!</p>
                <p className="text-muted-foreground text-sm text-center">
                  الرسائل التلقائية ستنطلق من واتسابك الآن.
                </p>
                <Button
                  onClick={() => setDialogOpen(false)}
                  className="bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl h-10 px-8 font-bold"
                >
                  رائع!
                </Button>
              </div>
            )}
          </div>
        </div>,
        document.body
      )}
    </>
  );
}
