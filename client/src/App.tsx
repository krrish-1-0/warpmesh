import React, { useState } from 'react';
import { X } from 'lucide-react';
import { BrowserBanner } from './components/BrowserBanner';
import { DiagnosticsModal } from './components/DiagnosticsModal';
import { DropZone } from './components/DropZone';
import { ManualPairModal } from './components/ManualPairModal';
import { PeerPanel } from './components/PeerPanel';
import { RoomHeader } from './components/RoomHeader';
import { SpeedChart } from './components/SpeedChart';
import { TransferQueue } from './components/TransferQueue';
import { useWakeLock } from './hooks/useWakeLock';
import { useWarpMesh } from './hooks/useWarpMesh';
import type { ToastMessage } from './types';

function toastStyle(type: ToastMessage['type']): string {
  switch (type) {
    case 'success':
      return 'border-emerald-500/40 bg-[#0f131b]/95 text-emerald-100';
    case 'warning':
      return 'border-amber-500/40 bg-[#0f131b]/95 text-amber-100';
    case 'error':
      return 'border-rose-500/45 bg-[#0f131b]/95 text-rose-100';
    default:
      return 'border-cyan-500/35 bg-[#0f131b]/95 text-slate-100';
  }
}

function toastAccent(type: ToastMessage['type']): string {
  switch (type) {
    case 'success':
      return 'bg-emerald-400';
    case 'warning':
      return 'bg-amber-400';
    case 'error':
      return 'bg-rose-500';
    default:
      return 'bg-cyan-400';
  }
}

export const App: React.FC = () => {
  const mesh = useWarpMesh();
  const { wakeLockActive } = useWakeLock(mesh.hasActiveTransfers);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [manualPairOpen, setManualPairOpen] = useState(false);

  return (
    <div className="min-h-screen text-slate-100">
      <RoomHeader
        roomId={mesh.roomId}
        roomUrl={mesh.roomUrl}
        isHost={mesh.isHost}
        signalingState={mesh.signalingState}
        settings={mesh.settings}
        deviceName={mesh.deviceName}
        signalingUrl={mesh.signalingUrl}
        wakeLockActive={wakeLockActive}
        onUpdateSettings={mesh.updateSettings}
        onChangeDeviceName={mesh.setDeviceName}
        onChangeSignalingUrl={mesh.setSignalingUrl}
        onResetSignalingUrlToDefault={mesh.resetSignalingUrlToDefault}
        onCreateNewRoom={mesh.createNewRoom}
        onOpenDiagnostics={() => setDiagnosticsOpen(true)}
        onOpenManualPair={() => setManualPairOpen(true)}
      />

      <main className="mx-auto max-w-[1440px] space-y-4 px-4 py-4 sm:px-6 sm:py-5">
        <BrowserBanner
          capabilities={mesh.capabilities}
          peers={mesh.peers}
          signalingState={mesh.signalingState}
          signalingUrl={mesh.signalingUrl}
          signalingError={mesh.signalingError}
          reconnectAttempt={mesh.reconnectAttempt}
          onRetrySignaling={mesh.retrySignaling}
          onChangeSignalingUrl={mesh.setSignalingUrl}
          onResetSignalingUrlToDefault={mesh.resetSignalingUrlToDefault}
          onOpenManualPair={() => setManualPairOpen(true)}
        />

        {/* Responsive 2-column desktop workspace */}
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          {/* Left Column: DropZone + TransferQueue + SpeedChart */}
          <div className="space-y-4 lg:col-span-8">
            <DropZone
              peers={mesh.peers}
              onSendFiles={mesh.sendFiles}
              onSendClipboardText={mesh.sendClipboardText}
            />

            <TransferQueue
              pendingOffers={mesh.pendingOffers}
              transfers={mesh.transfers}
              capabilities={mesh.capabilities}
              onAcceptOffer={mesh.acceptOffer}
              onRejectOffer={mesh.rejectOffer}
              onPauseTransfer={mesh.pauseTransfer}
              onResumeTransfer={mesh.resumeTransfer}
              onCancelTransfer={mesh.cancelTransfer}
              onClearCompleted={mesh.clearCompletedTransfers}
            />

            <SpeedChart
              speedHistory={mesh.speedHistory}
              peers={mesh.peers}
              transfers={mesh.transfers}
            />
          </div>

          {/* Right Column: Pairing / Connected Devices + Live Clipboard */}
          <div className="lg:col-span-4">
            <PeerPanel
              peers={mesh.peers}
              isHost={mesh.isHost}
              roomUrl={mesh.roomUrl}
              roomId={mesh.roomId}
              clipboardHistory={mesh.clipboardHistory}
              onTogglePeerTarget={mesh.togglePeerTarget}
              onSelectAllPeers={mesh.selectAllPeers}
              onApprovePeer={mesh.approvePeer}
              onRejectOrKickPeer={mesh.rejectOrKickPeer}
              onClearClipboard={mesh.clearClipboardHistory}
              onOpenManualPair={() => setManualPairOpen(true)}
              onRetryPeer={mesh.forceIceRestart}
            />
          </div>
        </div>
      </main>

      <DiagnosticsModal
        open={diagnosticsOpen}
        peers={mesh.peers}
        signalingState={mesh.signalingState}
        signalingUrl={mesh.signalingUrl}
        signalingError={mesh.signalingError}
        reconnectAttempt={mesh.reconnectAttempt}
        settings={mesh.settings}
        onClose={() => setDiagnosticsOpen(false)}
        onForceIceRestart={mesh.forceIceRestart}
        onRetrySignaling={mesh.retrySignaling}
        onResetSignalingUrlToDefault={mesh.resetSignalingUrlToDefault}
      />

      <ManualPairModal
        open={manualPairOpen}
        onClose={() => setManualPairOpen(false)}
        onCreateManualOffer={mesh.createManualOffer}
        onAcceptManualOffer={mesh.acceptManualOffer}
        onCompleteManualOffer={mesh.completeManualOffer}
      />

      {/* Floating Toast Notifications Stack */}
      {mesh.toasts.length > 0 && (
        <div
          className="pointer-events-none fixed bottom-4 left-4 right-4 z-50 flex flex-col gap-2 sm:left-auto sm:right-4 sm:w-full sm:max-w-sm"
          aria-live="polite"
        >
          {mesh.toasts.map((toast) => (
            <div
              key={toast.id}
              className={`wm-toast-enter pointer-events-auto flex items-start gap-3 rounded-xl border p-3 shadow-2xl shadow-black/60 backdrop-blur-md ${toastStyle(
                toast.type,
              )}`}
            >
              <span
                className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${toastAccent(
                  toast.type,
                )}`}
              />
              <div className="min-w-0 flex-1">
                <div className="text-xs font-semibold">{toast.title}</div>
                {toast.description && (
                  <p className="mt-0.5 text-[11px] text-slate-300">
                    {toast.description}
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={() => mesh.dismissToast(toast.id)}
                className="shrink-0 rounded-md p-0.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
                aria-label="Dismiss notification"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export default App;
