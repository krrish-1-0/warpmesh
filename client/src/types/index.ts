export type ChannelCount = 1 | 4 | 8;

export type ConnectionRoute = 'lan' | 'p2p' | 'turn' | 'unknown';

export type PeerAuthState =
  | 'connecting'
  | 'authenticating'
  | 'pending-approval'
  | 'authenticated'
  | 'rejected'
  | 'disconnected';

export type TransferDirection = 'send' | 'receive';

export type TransferStatus =
  | 'queued'
  | 'offering'
  | 'transferring'
  | 'paused'
  | 'completed'
  | 'cancelled'
  | 'error';

export type SaveMode = 'direct-disk' | 'opfs' | 'zip-stream';

export interface CustomIceServer {
  urls: string;
  username?: string;
  credential?: string;
}

export interface RoomSettings {
  pin: string;
  requireApproval: boolean;
  swarmEnabled: boolean;
  extraEncryption: boolean;
  channelCount: ChannelCount;
  maxUploadBytesPerSec: number; // 0 = Unlimited
  soundAlerts: boolean;
  customIceServers: CustomIceServer[];
}

export interface FileManifestEntry {
  fileId: number;
  relativePath: string;
  size: number;
  lastModified: number;
  pieceSize: number;
}

export interface LocalFileEntry {
  fileId: number;
  file: File;
  relativePath: string;
  size: number;
  lastModified: number;
}

// Control Channel Discriminated Union (strict typed handlers)
export type ControlMessage =
  | {
      type: 'HELLO';
      peerId: string;
      deviceName: string;
      browser: string;
      supportsDirectDisk: boolean;
      maxSctpMessageSize: number;
    }
  | {
      type: 'AUTH_CHALLENGE';
      nonce: string;
    }
  | {
      type: 'AUTH_RESPONSE';
      hmac: string;
    }
  | {
      type: 'AUTH_RESULT';
      accepted: boolean;
      reason?: string;
    }
  | {
      type: 'MANIFEST_OFFER';
      batchId: string;
      totalBytes: number;
      files: FileManifestEntry[];
    }
  | {
      type: 'MANIFEST_ACCEPT';
      batchId: string;
      resumeOffsets: Record<number, string>;
    }
  | {
      type: 'MANIFEST_REJECT';
      batchId: string;
    }
  | {
      type: 'RESUME_REQUEST';
      batchId: string;
      fileId: number;
      byteOffset: string;
    }
  | {
      type: 'PAUSE_TRANSFER';
      batchId: string;
      fileId?: number;
    }
  | {
      type: 'RESUME_TRANSFER';
      batchId: string;
      fileId?: number;
    }
  | {
      type: 'CANCEL_TRANSFER';
      batchId: string;
      fileId?: number;
    }
  | {
      type: 'CHUNK_ERROR';
      fileId: number;
      byteOffset: string;
    }
  | {
      type: 'FILE_COMPLETE';
      batchId: string;
      fileId: number;
      totalBytes: string;
    }
  | {
      type: 'SWARM_HAVE';
      batchId: string;
      fileId: number;
      pieceIndex: number;
    }
  | {
      type: 'SWARM_REQUEST';
      batchId: string;
      fileId: number;
      pieceIndex: number;
    }
  | {
      type: 'CLIPBOARD_MESSAGE';
      id: string;
      senderName: string;
      text: string;
      timestamp: number;
    };

// Signaling WebSocket Protocol
export interface SignalingPeerInfo {
  peerId: string;
  deviceName: string;
  isHost: boolean;
}

export type SignalingClientMessage =
  | {
      type: 'join';
      roomId: string;
      peerId: string;
      deviceName: string;
      isHost?: boolean;
    }
  | {
      type: 'offer';
      from: string;
      to: string;
      sdp: RTCSessionDescriptionInit;
    }
  | {
      type: 'answer';
      from: string;
      to: string;
      sdp: RTCSessionDescriptionInit;
    }
  | {
      type: 'ice-candidate';
      from: string;
      to: string;
      candidate: RTCIceCandidateInit;
    }
  | {
      type: 'ping';
    };

export type SignalingServerMessage =
  | {
      type: 'room-peers';
      roomId: string;
      peers: SignalingPeerInfo[];
      hostId: string;
    }
  | {
      type: 'peer-joined';
      peer: SignalingPeerInfo;
    }
  | {
      type: 'peer-left';
      peerId: string;
      newHostId?: string;
    }
  | {
      type: 'offer';
      from: string;
      to: string;
      sdp: RTCSessionDescriptionInit;
    }
  | {
      type: 'answer';
      from: string;
      to: string;
      sdp: RTCSessionDescriptionInit;
    }
  | {
      type: 'ice-candidate';
      from: string;
      to: string;
      candidate: RTCIceCandidateInit;
    }
  | {
      type: 'pong';
    }
  | {
      type: 'error';
      message: string;
    };

// Binary Frame Types
export interface BinaryFrameHeader {
  magic: number;
  fileId: number;
  byteOffset: bigint;
  payloadLength: number;
  crc32: number;
}

export interface DecodedBinaryFrame {
  header: BinaryFrameHeader;
  payload: Uint8Array;
  crcValid: boolean;
}

// Peer & Telemetry Types
export interface PeerTelemetry {
  bytesSent: number;
  bytesReceived: number;
  sendSpeedBps: number;
  receiveSpeedBps: number;
  rttMs: number;
  route: ConnectionRoute;
  localCandidateType: string;
  remoteCandidateType: string;
  activeChannels: number;
  bufferedBytes: number;
  negotiatedChunkSize: number;
  history: number[]; // Rolling 60-second aggregate throughput (bytes/sec)
}

export interface PeerInfo {
  peerId: string;
  deviceName: string;
  browser: string;
  supportsDirectDisk: boolean;
  maxSctpMessageSize: number;
  isHost: boolean;
  authState: PeerAuthState;
  connectionState: RTCPeerConnectionState;
  iceConnectionState: RTCIceConnectionState;
  selectedAsTarget: boolean;
  telemetry: PeerTelemetry;
}

// Transfer State Types
export interface FileTransferState {
  fileId: number;
  relativePath: string;
  size: number;
  lastModified: number;
  pieceSize: number;
  bytesTransferred: number;
  status: TransferStatus;
  crcVerified: boolean;
  speedBps: number;
  etaSeconds: number | null;
  error?: string;
  peerProgress: Record<string, number>;
}

export interface TransferBatch {
  batchId: string;
  direction: TransferDirection;
  peerIds: string[];
  senderPeerId: string;
  senderName: string;
  totalBytes: number;
  bytesTransferred: number;
  status: TransferStatus;
  createdAt: number;
  files: FileTransferState[];
  speedBps: number;
  etaSeconds: number | null;
  saveMode?: SaveMode;
}

export interface PendingOffer {
  batchId: string;
  fromPeerId: string;
  senderName: string;
  totalBytes: number;
  files: FileManifestEntry[];
  receivedAt: number;
}

export interface ClipboardItem {
  id: string;
  senderPeerId: string;
  senderName: string;
  text: string;
  timestamp: number;
  isSelf: boolean;
}

export interface ToastMessage {
  id: string;
  type: 'info' | 'success' | 'warning' | 'error';
  title: string;
  description?: string;
  timestamp: number;
}

export interface ResumeCheckpoint {
  roomId: string;
  batchId: string;
  fileId: number;
  relativePath: string;
  bytesWritten: string; // BigInt serialized as decimal string
  totalSize: number;
  updatedAt: number;
}

export interface BrowserCapabilities {
  browserName: string;
  supportsDirectDisk: boolean;
  supportsOPFS: boolean;
  supportsWakeLock: boolean;
  supportsWebCrypto: boolean;
  recommendedMode: SaveMode;
  notice?: string;
}

// Worker Messages
export type WorkerInMessage =
  | {
      type: 'SET_AES_KEY';
      rawKey: ArrayBuffer | null;
    }
  | {
      type: 'ENCODE_SLICE';
      requestId: number;
      file: File;
      fileId: number;
      byteOffset: string; // BigInt decimal string
      chunkSize: number;
      encrypt: boolean;
    }
  | {
      type: 'DECODE_FRAME';
      requestId: number;
      buffer: ArrayBuffer;
      decrypt: boolean;
    };

export type WorkerOutMessage =
  | {
      type: 'AES_KEY_READY';
    }
  | {
      type: 'ENCODED_FRAME';
      requestId: number;
      fileId: number;
      byteOffset: string;
      rawLength: number;
      frame: ArrayBuffer;
      eof: boolean;
    }
  | {
      type: 'DECODED_FRAME';
      requestId: number;
      fileId: number;
      byteOffset: string;
      payloadLength: number;
      crcValid: boolean;
      payload: ArrayBuffer;
    }
  | {
      type: 'WORKER_ERROR';
      requestId: number;
      error: string;
    };
