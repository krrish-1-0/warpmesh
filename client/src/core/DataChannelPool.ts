export const LOW_WATER_MARK = 1024 * 1024; // 1 MiB
export const HIGH_WATER_MARK = 8 * 1024 * 1024; // 8 MiB
const BACKPRESSURE_FALLBACK_TIMEOUT_MS = 3000;

export class DataChannelPool {
  private readonly channels = new Map<string, RTCDataChannel>();
  private binaryHandlers = new Set<(buffer: ArrayBuffer, channelLabel: string) => void>();
  private openChangeHandlers = new Set<(openCount: number) => void>();
  private closeWaiters = new Set<() => void>();
  private closed = false;

  addChannel(channel: RTCDataChannel): void {
    if (this.closed) {
      try {
        channel.close();
      } catch {
        // Ignore
      }
      return;
    }

    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = LOW_WATER_MARK;
    this.channels.set(channel.label, channel);

    channel.onopen = () => {
      this.emitOpenChange();
    };

    channel.onclose = () => {
      this.channels.delete(channel.label);
      this.emitOpenChange();
    };

    channel.onerror = () => {
      this.emitOpenChange();
    };

    channel.onmessage = (event: MessageEvent) => {
      if (event.data instanceof ArrayBuffer) {
        for (const handler of this.binaryHandlers) {
          handler(event.data, channel.label);
        }
      } else if (event.data instanceof Blob) {
        void event.data
          .arrayBuffer()
          .then((buf) => {
            if (this.closed) return;
            for (const handler of this.binaryHandlers) {
              handler(buf, channel.label);
            }
          })
          .catch(() => {
            // Ignore transient Blob read errors
          });
      }
    };

    if (channel.readyState === 'open') {
      this.emitOpenChange();
    }
  }

  get openCount(): number {
    let count = 0;
    for (const ch of this.channels.values()) {
      if (ch.readyState === 'open') count++;
    }
    return count;
  }

  get totalBufferedBytes(): number {
    let total = 0;
    for (const ch of this.channels.values()) {
      if (ch.readyState === 'open') {
        total += ch.bufferedAmount;
      }
    }
    return total;
  }

  onBinaryMessage(cb: (buffer: ArrayBuffer, channelLabel: string) => void): () => void {
    this.binaryHandlers.add(cb);
    return () => {
      this.binaryHandlers.delete(cb);
    };
  }

  onOpenChange(cb: (openCount: number) => void): () => void {
    this.openChangeHandlers.add(cb);
    return () => {
      this.openChangeHandlers.delete(cb);
    };
  }

  private pickLeastBufferedChannel(): RTCDataChannel | null {
    let best: RTCDataChannel | null = null;
    for (const ch of this.channels.values()) {
      if (ch.readyState !== 'open') continue;
      if (!best || ch.bufferedAmount < best.bufferedAmount) {
        best = ch;
      }
    }
    return best;
  }

  private waitForLowBuffer(channel: RTCDataChannel, signal?: AbortSignal): Promise<void> {
    if (this.closed || channel.bufferedAmount < HIGH_WATER_MARK || channel.readyState !== 'open') {
      return Promise.resolve();
    }

    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException('Transfer aborted', 'AbortError'));
        return;
      }

      let settled = false;
      const cleanup = () => {
        channel.removeEventListener('bufferedamountlow', onLow);
        channel.removeEventListener('close', onClose);
        channel.removeEventListener('error', onClose);
        signal?.removeEventListener('abort', onAbort);
        this.closeWaiters.delete(onPoolClosed);
        clearTimeout(timer);
      };

      const finish = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };

      const onLow = () => finish();
      const onClose = () => finish();
      const onPoolClosed = () => finish();
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new DOMException('Transfer aborted', 'AbortError'));
      };

      const timer = setTimeout(() => {
        finish();
      }, BACKPRESSURE_FALLBACK_TIMEOUT_MS);

      channel.addEventListener('bufferedamountlow', onLow);
      channel.addEventListener('close', onClose);
      channel.addEventListener('error', onClose);
      this.closeWaiters.add(onPoolClosed);
      signal?.addEventListener('abort', onAbort, { once: true });

      // Re-check after attaching listeners to prevent missed transition races
      if (this.closed || channel.readyState !== 'open' || channel.bufferedAmount < HIGH_WATER_MARK) {
        finish();
      }
    });
  }

  async waitForOpen(timeoutMs = 15_000, signal?: AbortSignal): Promise<void> {
    if (this.closed) {
      throw new Error('DataChannelPool is closed');
    }
    if (this.openCount > 0) return;

    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException('Aborted while waiting for data channel', 'AbortError'));
        return;
      }

      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.closeWaiters.delete(onPoolClosed);
        unsub();
      };

      const unsub = this.onOpenChange((count) => {
        if (count > 0 && !settled) {
          settled = true;
          cleanup();
          resolve();
        }
      });

      const onPoolClosed = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error('DataChannelPool closed while waiting for data channel'));
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new DOMException('Aborted while waiting for data channel', 'AbortError'));
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error('Timed out waiting for RTCDataChannel to open'));
      }, timeoutMs);

      this.closeWaiters.add(onPoolClosed);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  async sendFrame(frame: ArrayBuffer, signal?: AbortSignal): Promise<void> {
    if (this.closed) {
      throw new Error('DataChannelPool is closed');
    }
    if (signal?.aborted) {
      throw new DOMException('Transfer aborted', 'AbortError');
    }

    let channel = this.pickLeastBufferedChannel();
    if (!channel) {
      await this.waitForOpen(10_000, signal);
      channel = this.pickLeastBufferedChannel();
      if (!channel) {
        throw new Error('No open RTCDataChannel available');
      }
    }

    while (channel.bufferedAmount >= HIGH_WATER_MARK && channel.readyState === 'open') {
      await this.waitForLowBuffer(channel, signal);
      if (this.closed) {
        throw new Error('DataChannelPool closed during backpressure wait');
      }
      if (signal?.aborted) {
        throw new DOMException('Transfer aborted', 'AbortError');
      }
      const better = this.pickLeastBufferedChannel();
      if (!better) {
        throw new Error('All data channels closed during backpressure wait');
      }
      channel = better;
    }

    if (this.closed) {
      throw new Error('DataChannelPool is closed');
    }

    // If the selected channel closed right before send, fail over to another open channel
    if (channel.readyState !== 'open') {
      const fallback = this.pickLeastBufferedChannel();
      if (!fallback) {
        throw new Error('Selected RTCDataChannel closed before send');
      }
      channel = fallback;
    }

    try {
      channel.send(frame);
    } catch (err) {
      if (this.closed || signal?.aborted) {
        throw err;
      }
      const fallback = this.pickLeastBufferedChannel();
      if (fallback && fallback !== channel && fallback.readyState === 'open') {
        fallback.send(frame);
        return;
      }
      throw err;
    }
  }

  closeAll(): void {
    this.closed = true;
    for (const wake of this.closeWaiters) {
      wake();
    }
    this.closeWaiters.clear();

    for (const ch of this.channels.values()) {
      ch.onopen = null;
      ch.onclose = null;
      ch.onerror = null;
      ch.onmessage = null;
      try {
        ch.close();
      } catch {
        // Ignore close errors
      }
    }
    this.channels.clear();
    this.binaryHandlers.clear();
    this.openChangeHandlers.clear();
  }

  private emitOpenChange(): void {
    const count = this.openCount;
    for (const handler of this.openChangeHandlers) {
      handler(count);
    }
  }
}
