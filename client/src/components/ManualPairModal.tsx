import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Copy,
  Link2,
  Loader2,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';

export interface ManualPairModalProps {
  open: boolean;
  onClose: () => void;
  onCreateManualOffer: () => Promise<{ peerId: string; code: string }>;
  onAcceptManualOffer: (code: string) => Promise<{ peerId: string; answerCode: string }>;
  onCompleteManualOffer: (peerId: string, answerCode: string) => Promise<void>;
}

type PairTab = 'host' | 'join';

async function copyTextToClipboard(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
  }
}

export const ManualPairModal: React.FC<ManualPairModalProps> = ({
  open,
  onClose,
  onCreateManualOffer,
  onAcceptManualOffer,
  onCompleteManualOffer,
}) => {
  const [activeTab, setActiveTab] = useState<PairTab>('host');

  // Host state
  const [pendingPeerId, setPendingPeerId] = useState<string | null>(null);
  const [offerCode, setOfferCode] = useState('');
  const [answerInput, setAnswerInput] = useState('');
  const [generatingOffer, setGeneratingOffer] = useState(false);
  const [completingPair, setCompletingPair] = useState(false);
  const [hostError, setHostError] = useState<string | null>(null);
  const [hostSuccess, setHostSuccess] = useState(false);
  const [copiedOffer, setCopiedOffer] = useState(false);

  // Join state
  const [offerInput, setOfferInput] = useState('');
  const [answerCode, setAnswerCode] = useState('');
  const [generatingAnswer, setGeneratingAnswer] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [copiedAnswer, setCopiedAnswer] = useState(false);

  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const handleEsc = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', handleEsc);
    return () => document.removeEventListener('keydown', handleEsc);
  }, [open, onClose]);

  if (!open) return null;

  const handleGenerateOffer = async (): Promise<void> => {
    setHostError(null);
    setHostSuccess(false);
    setGeneratingOffer(true);
    try {
      const result = await onCreateManualOffer();
      setPendingPeerId(result.peerId);
      setOfferCode(result.code);
      setAnswerInput('');
    } catch (err) {
      setHostError(
        err instanceof Error ? err.message : 'Failed to generate Offer code.',
      );
    } finally {
      setGeneratingOffer(false);
    }
  };

  const handleCopyOffer = async (): Promise<void> => {
    if (!offerCode) return;
    await copyTextToClipboard(offerCode);
    setCopiedOffer(true);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedOffer(false);
    }, 2000);
  };

  const handleCompletePairing = async (): Promise<void> => {
    setHostError(null);
    const trimmed = answerInput.trim();
    if (!pendingPeerId) {
      setHostError('Generate an Offer code first before pasting an Answer code.');
      return;
    }
    if (!trimmed) {
      setHostError('Paste the Answer code (starting with WM1:) from the second device.');
      return;
    }
    if (!trimmed.startsWith('WM1:')) {
      setHostError('Malformed code: pairing codes must start with "WM1:".');
      return;
    }

    setCompletingPair(true);
    try {
      await onCompleteManualOffer(pendingPeerId, trimmed);
      setHostSuccess(true);
      setPendingPeerId(null);
      setOfferCode('');
      setAnswerInput('');
      window.setTimeout(() => {
        onClose();
        setHostSuccess(false);
      }, 900);
    } catch (err) {
      setHostError(
        err instanceof Error ? err.message : 'Failed to complete pairing.',
      );
    } finally {
      setCompletingPair(false);
    }
  };

  const handleGenerateAnswer = async (): Promise<void> => {
    setJoinError(null);
    setAnswerCode('');
    const trimmed = offerInput.trim();
    if (!trimmed) {
      setJoinError('Paste the Host Offer code (starting with WM1:) first.');
      return;
    }
    if (!trimmed.startsWith('WM1:')) {
      setJoinError('Malformed code: pairing codes must start with "WM1:".');
      return;
    }

    setGeneratingAnswer(true);
    try {
      const result = await onAcceptManualOffer(trimmed);
      setAnswerCode(result.answerCode);
    } catch (err) {
      setJoinError(
        err instanceof Error ? err.message : 'Failed to generate Answer code.',
      );
    } finally {
      setGeneratingAnswer(false);
    }
  };

  const handleCopyAnswer = async (): Promise<void> => {
    if (!answerCode) return;
    await copyTextToClipboard(answerCode);
    setCopiedAnswer(true);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedAnswer(false);
    }, 2000);
  };

  return (
    <div
      className="wm-backdrop-enter fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Direct Serverless Pairing"
    >
      <div
        className="wm-modal-enter flex max-h-[88vh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-slate-700/80 bg-[#0f131b] shadow-2xl shadow-black/80"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-2 border-b border-slate-800/90 px-5 py-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <Link2 className="h-4 w-4 text-cyan-400" aria-hidden="true" />
              <h2 className="text-sm font-semibold text-slate-100">
                Direct Pair (No Server)
              </h2>
              <span className="rounded-full border border-emerald-500/35 bg-emerald-500/10 px-2 py-0.5 font-mono text-[10px] font-semibold text-emerald-300">
                Zero-Server WebRTC
              </span>
            </div>
            <p className="mt-0.5 text-xs text-slate-400">
              Connect two browsers directly over WebRTC without any signaling server by exchanging a one-time Offer &amp; Answer code.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="shrink-0 rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
            aria-label="Close direct pairing modal"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {/* 2-Tab Selector */}
        <div className="grid grid-cols-2 gap-1.5 border-b border-slate-800/90 bg-slate-950/75 p-2.5">
          <button
            type="button"
            onClick={() => setActiveTab('host')}
            className={`rounded-xl px-3 py-2 text-xs font-semibold transition-colors ${
              activeTab === 'host'
                ? 'border border-cyan-500/45 bg-cyan-500/15 text-cyan-200 shadow-sm'
                : 'border border-transparent text-slate-400 hover:bg-slate-900 hover:text-slate-200'
            }`}
          >
            1. Host / Create Offer
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('join')}
            className={`rounded-xl px-3 py-2 text-xs font-semibold transition-colors ${
              activeTab === 'join'
                ? 'border border-cyan-500/45 bg-cyan-500/15 text-cyan-200 shadow-sm'
                : 'border border-transparent text-slate-400 hover:bg-slate-900 hover:text-slate-200'
            }`}
          >
            2. Join / Paste Offer
          </button>
        </div>

        {/* Tab Body */}
        <div className="overflow-y-auto p-5 text-xs">
          {activeTab === 'host' ? (
            <div className="space-y-4">
              {/* Step 1: Generate Offer */}
              <div className="space-y-2 rounded-xl border border-slate-800/90 bg-slate-950/60 p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-slate-200">
                    Step 1 — Generate Offer Code
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleGenerateOffer()}
                    disabled={generatingOffer}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-cyan-400/45 bg-cyan-400/15 px-3 py-1.5 text-xs font-semibold text-cyan-100 hover:bg-cyan-400/25 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {generatingOffer ? (
                      <>
                        <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                        <span>Gathering ICE…</span>
                      </>
                    ) : (
                      <>
                        <Sparkles className="h-3.5 w-3.5 text-cyan-300" aria-hidden="true" />
                        <span>{offerCode ? 'Regenerate Offer Code' : 'Generate Offer Code'}</span>
                      </>
                    )}
                  </button>
                </div>

                {offerCode ? (
                  <div className="space-y-2 pt-1">
                    <textarea
                      readOnly
                      value={offerCode}
                      rows={3}
                      onFocus={(e) => e.currentTarget.select()}
                      aria-label="Generated Host Offer Code"
                      className="w-full resize-none rounded-lg border border-slate-700/80 bg-slate-950 p-2.5 font-mono text-[11px] text-cyan-200 focus:border-cyan-500 focus:outline-none"
                    />
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] text-slate-400">
                        Send this <code className="text-slate-300">WM1:</code> code to the second device (chat, AirDrop, email).
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleCopyOffer()}
                        className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-semibold ${
                          copiedOffer
                            ? 'border-emerald-500/50 bg-emerald-500/20 text-emerald-200'
                            : 'border-slate-700 bg-slate-900 text-slate-200 hover:border-cyan-500/45 hover:text-cyan-100'
                        }`}
                      >
                        {copiedOffer ? (
                          <>
                            <Check className="h-3.5 w-3.5 text-emerald-300" aria-hidden="true" />
                            <span>Copied</span>
                          </>
                        ) : (
                          <>
                            <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Copy Offer</span>
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                ) : (
                  <p className="text-[11px] text-slate-400">
                    Creates a WebRTC offer with embedded ICE candidates and your encrypted room key.
                  </p>
                )}
              </div>

              {/* Step 2: Paste Answer */}
              <div className="space-y-2 rounded-xl border border-slate-800/90 bg-slate-950/60 p-3.5">
                <label
                  htmlFor="warpmesh-manual-answer-input"
                  className="block font-semibold text-slate-200"
                >
                  Step 2 — Paste Peer&apos;s Answer Code
                </label>
                <textarea
                  id="warpmesh-manual-answer-input"
                  value={answerInput}
                  onChange={(e) => {
                    setAnswerInput(e.target.value);
                    if (hostError) setHostError(null);
                  }}
                  rows={3}
                  placeholder="Paste the WM1:... Answer code returned by the second device"
                  className="w-full resize-none rounded-lg border border-slate-700/80 bg-slate-950 p-2.5 font-mono text-[11px] text-slate-100 placeholder:text-slate-600 focus:border-cyan-500 focus:outline-none"
                />

                {hostError && (
                  <div className="flex items-start gap-2 rounded-lg border border-rose-500/35 bg-rose-950/30 p-2.5 text-[11px] text-rose-200">
                    <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" aria-hidden="true" />
                    <span>{hostError}</span>
                  </div>
                )}

                {hostSuccess && (
                  <div className="flex items-start gap-2 rounded-lg border border-emerald-500/35 bg-emerald-950/30 p-2.5 text-[11px] text-emerald-200">
                    <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" aria-hidden="true" />
                    <span>Answer accepted — direct P2P handshake starting!</span>
                  </div>
                )}

                <button
                  type="button"
                  onClick={() => void handleCompletePairing()}
                  disabled={completingPair || !offerCode || !answerInput.trim()}
                  className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-emerald-500/45 bg-emerald-500/20 px-4 py-2 text-xs font-semibold text-emerald-100 hover:bg-emerald-500/30 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {completingPair ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                      <span>Completing Pairing…</span>
                    </>
                  ) : (
                    <>
                      <ShieldCheck className="h-3.5 w-3.5 text-emerald-300" aria-hidden="true" />
                      <span>Complete Pairing</span>
                    </>
                  )}
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              {/* Step 1: Paste Host Offer */}
              <div className="space-y-2 rounded-xl border border-slate-800/90 bg-slate-950/60 p-3.5">
                <label
                  htmlFor="warpmesh-manual-offer-input"
                  className="block font-semibold text-slate-200"
                >
                  Step 1 — Paste Host&apos;s Offer Code
                </label>
                <textarea
                  id="warpmesh-manual-offer-input"
                  value={offerInput}
                  onChange={(e) => {
                    setOfferInput(e.target.value);
                    if (joinError) setJoinError(null);
                  }}
                  rows={3}
                  placeholder="Paste the WM1:... Offer code from the host device"
                  className="w-full resize-none rounded-lg border border-slate-700/80 bg-slate-950 p-2.5 font-mono text-[11px] text-slate-100 placeholder:text-slate-600 focus:border-cyan-500 focus:outline-none"
                />

                {joinError && (
                  <div className="flex items-start gap-2 rounded-lg border border-rose-500/35 bg-rose-950/30 p-2.5 text-[11px] text-rose-200">
                    <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" aria-hidden="true" />
                    <span>{joinError}</span>
                  </div>
                )}

                <button
                  type="button"
                  onClick={() => void handleGenerateAnswer()}
                  disabled={generatingAnswer || !offerInput.trim()}
                  className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-cyan-400/45 bg-cyan-400/15 px-4 py-2 text-xs font-semibold text-cyan-100 hover:bg-cyan-400/25 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {generatingAnswer ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                      <span>Gathering ICE &amp; Generating Answer…</span>
                    </>
                  ) : (
                    <>
                      <Sparkles className="h-3.5 w-3.5 text-cyan-300" aria-hidden="true" />
                      <span>Generate Answer Code</span>
                    </>
                  )}
                </button>
              </div>

              {/* Step 2: Copy Answer Back to Host */}
              {answerCode && (
                <div className="space-y-2 rounded-xl border border-emerald-500/35 bg-emerald-950/15 p-3.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-emerald-200">
                      Step 2 — Copy Answer Code Back to Host
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleCopyAnswer()}
                      className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-semibold ${
                        copiedAnswer
                          ? 'border-emerald-500/50 bg-emerald-500/25 text-emerald-100'
                          : 'border-emerald-500/40 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25'
                      }`}
                    >
                      {copiedAnswer ? (
                        <>
                          <Check className="h-3.5 w-3.5 text-emerald-300" aria-hidden="true" />
                          <span>Answer Copied</span>
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Copy Answer</span>
                        </>
                      )}
                    </button>
                  </div>

                  <textarea
                    readOnly
                    value={answerCode}
                    rows={3}
                    onFocus={(e) => e.currentTarget.select()}
                    aria-label="Generated Peer Answer Code"
                    className="w-full resize-none rounded-lg border border-emerald-500/30 bg-slate-950 p-2.5 font-mono text-[11px] text-emerald-200 focus:border-emerald-400 focus:outline-none"
                  />

                  <p className="text-[11px] text-slate-300">
                    Send this Answer code back to the Host. As soon as the Host clicks{' '}
                    <strong className="text-slate-100">Complete Pairing</strong>, both devices will authenticate via HMAC and connect directly P2P.
                  </p>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between border-t border-slate-800/90 bg-slate-950/60 px-5 py-3 text-[11px] text-slate-400">
          <span className="inline-flex items-center gap-1.5">
            <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
            <span>DTLS + HMAC-SHA256 authenticated P2P channels</span>
          </span>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-1 text-xs font-medium text-slate-200 hover:bg-slate-800"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
};
