import type { SignalingClientMessage, SignalingServerMessage } from '../types';

export type SignalingConnectionState =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected';

export interface SignalingClientCallbacks {
  onOpen?: () => void;
  onClose?: (event: CloseEvent) => void;
  onReconnecting?: (attempt: number, delayMs: number, lastError: string | null) => void;
  onMessage?: (msg: SignalingServerMessage) => void;
  onError?: (err: Event | Error, message: string) => void;
}

const INITIAL_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 15_000;
const KEEPALIVE_INTERVAL_MS = 20_000;

export class SignalingClient {
  private readonly url: string;
  private readonly callbacks: SignalingClientCallbacks;
  private ws: WebSocket | null = null;
  private state: SignalingConnectionState = 'disconnected';
  private reconnectAttempt = 0;
  private lastError: string | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private manualClose = false;

  constructor(url: string, callbacks: SignalingClientCallbacks) {
    this.url = url;
    this.callbacks = callbacks;
  }

  getState(): SignalingConnectionState {
    return this.state;
  }

  getLastError(): string | null {
    return this.lastError;
  }

  getReconnectAttempt(): number {
    return this.reconnectAttempt;
  }

  connect(): void {
    this.manualClose = false;
    this.reconnectAttempt = 0;
    this.lastError = null;
    this.clearReconnectTimer();
    this.clearKeepaliveTimer();
    this.teardownCurrentSocket();
    this.openSocket(false);
  }

  retryNow(): void {
    this.manualClose = false;
    this.clearReconnectTimer();
    this.clearKeepaliveTimer();
    this.reconnectAttempt = 0;
    this.lastError = null;
    this.teardownCurrentSocket();
    this.openSocket(false);
  }

  send(msg: SignalingClientMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    try {
      this.ws.send(JSON.stringify(msg));
      return true;
    } catch (err) {
      const errorObj = err instanceof Error ? err : new Error(String(err));
      this.lastError = errorObj.message || 'Failed to send signaling message';
      this.callbacks.onError?.(errorObj, this.lastError);
      return false;
    }
  }

  disconnect(): void {
    this.manualClose = true;
    this.clearReconnectTimer();
    this.clearKeepaliveTimer();
    this.reconnectAttempt = 0;
    this.lastError = null;
    this.state = 'disconnected';
    this.teardownCurrentSocket();
  }

  private formatCloseError(event: CloseEvent): string {
    if (event.reason && event.reason.trim().length > 0) {
      return event.reason.trim();
    }
    if (event.code === 1006) {
      return `Unable to reach signaling server (${this.url})`;
    }
    return `Signaling connection closed (code ${event.code})`;
  }

  private teardownCurrentSocket(): void {
    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      try {
        if (
          socket.readyState === WebSocket.OPEN ||
          socket.readyState === WebSocket.CONNECTING
        ) {
          socket.close(1000, 'Client disconnected');
        }
      } catch {
        // Ignore close errors
      }
    }
  }

  private openSocket(isReconnect: boolean): void {
    // Prevent duplicate simultaneous WebSocket instances during rapid reconnects
    this.teardownCurrentSocket();
    this.state = isReconnect ? 'reconnecting' : 'connecting';

    let socket: WebSocket;
    try {
      socket = new WebSocket(this.url);
    } catch (err) {
      const errorObj = err instanceof Error ? err : new Error(String(err));
      this.lastError = errorObj.message || `Invalid signaling URL (${this.url})`;
      this.callbacks.onError?.(errorObj, this.lastError);
      this.scheduleReconnect();
      return;
    }

    this.ws = socket;

    socket.onopen = () => {
      if (this.ws !== socket) return;
      this.reconnectAttempt = 0;
      this.lastError = null;
      this.state = 'connected';
      this.startKeepalive();
      this.callbacks.onOpen?.();
    };

    socket.onmessage = (event: MessageEvent) => {
      if (this.ws !== socket) return;
      if (typeof event.data !== 'string') return;
      try {
        const parsed = JSON.parse(event.data) as SignalingServerMessage;
        if (parsed && typeof parsed === 'object' && 'type' in parsed) {
          this.callbacks.onMessage?.(parsed);
        }
      } catch (err) {
        const errorObj = err instanceof Error ? err : new Error('Invalid signaling JSON');
        this.lastError = errorObj.message;
        this.callbacks.onError?.(errorObj, this.lastError);
      }
    };

    socket.onerror = (event: Event) => {
      if (this.ws !== socket || this.manualClose) return;
      const msg = `Could not connect to signaling server at ${this.url}`;
      this.lastError = msg;
      this.callbacks.onError?.(event, msg);
    };

    socket.onclose = (event: CloseEvent) => {
      if (this.ws !== socket) return;
      this.ws = null;
      this.clearKeepaliveTimer();

      if (this.manualClose) {
        this.state = 'disconnected';
        this.lastError = null;
        this.callbacks.onClose?.(event);
        return;
      }

      if (!this.lastError) {
        this.lastError = this.formatCloseError(event);
      }

      this.callbacks.onClose?.(event);
      this.scheduleReconnect();
    };
  }

  private startKeepalive(): void {
    this.clearKeepaliveTimer();
    this.keepaliveTimer = setInterval(() => {
      this.send({ type: 'ping' });
    }, KEEPALIVE_INTERVAL_MS);
  }

  private clearKeepaliveTimer(): void {
    if (this.keepaliveTimer !== null) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.manualClose) return;
    this.clearReconnectTimer();

    const delayMs = Math.min(
      MAX_BACKOFF_MS,
      INITIAL_BACKOFF_MS * Math.pow(2, this.reconnectAttempt)
    );
    this.reconnectAttempt += 1;
    this.state = 'reconnecting';
    this.callbacks.onReconnecting?.(this.reconnectAttempt, delayMs, this.lastError);

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.manualClose) {
        this.openSocket(true);
      }
    }, delayMs);
  }
}
