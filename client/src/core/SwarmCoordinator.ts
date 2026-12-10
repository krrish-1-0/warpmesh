import type { FileManifestEntry } from '../types';
import { SWARM_PIECE_SIZE } from './Protocol';

export const PIECE_MISSING = 0;
export const PIECE_IN_FLIGHT = 1;
export const PIECE_HAVE = 2;

export interface SwarmPeerMetric {
  peerId: string;
  rttMs: number;
  inFlightCount: number;
}

interface FileSwarmState {
  fileId: number;
  size: number;
  pieceSize: number;
  totalPieces: number;
  localBitmap: Uint8Array;
  pieceBytesWritten: Uint32Array;
  peerPieces: Map<string, Set<number>>;
  inFlightPeer: Map<number, string>;
}

interface BatchSwarmState {
  batchId: string;
  files: Map<number, FileSwarmState>;
}

export class SwarmCoordinator {
  private readonly batches = new Map<string, BatchSwarmState>();
  private readonly peerInFlight = new Map<string, number>();

  registerBatch(batchId: string, files: FileManifestEntry[]): void {
    const fileMap = new Map<number, FileSwarmState>();

    for (const file of files) {
      const safeSize = Math.max(0, file.size);
      const pieceSize = file.pieceSize > 0 ? file.pieceSize : SWARM_PIECE_SIZE;
      // 0-byte files have 0 pieces so they never hang waiting for swarm pulls
      const totalPieces = safeSize > 0 ? Math.ceil(safeSize / pieceSize) : 0;
      fileMap.set(file.fileId, {
        fileId: file.fileId,
        size: safeSize,
        pieceSize,
        totalPieces,
        localBitmap: new Uint8Array(totalPieces),
        pieceBytesWritten: new Uint32Array(totalPieces),
        peerPieces: new Map<string, Set<number>>(),
        inFlightPeer: new Map<number, string>(),
      });
    }

    this.batches.set(batchId, {
      batchId,
      files: fileMap,
    });
  }

  /**
   * Records written bytes and returns any 4 MiB piece indices that just reached 100% completion.
   */
  markLocalChunkWritten(
    batchId: string,
    fileId: number,
    byteOffset: bigint,
    length: number
  ): number[] {
    const fileState = this.batches.get(batchId)?.files.get(fileId);
    if (!fileState || fileState.size <= 0 || length <= 0) return [];

    const completed: number[] = [];
    let cursor = Number(byteOffset);
    let remaining = length;

    while (remaining > 0 && cursor < fileState.size) {
      const pieceIndex = Math.floor(cursor / fileState.pieceSize);
      if (pieceIndex < 0 || pieceIndex >= fileState.totalPieces) break;

      const pieceStart = pieceIndex * fileState.pieceSize;
      const pieceEnd = Math.min(fileState.size, pieceStart + fileState.pieceSize);
      const expectedPieceLen = Math.max(0, pieceEnd - pieceStart);
      const sliceInPiece = Math.min(remaining, pieceEnd - cursor);

      if (expectedPieceLen <= 0 || sliceInPiece <= 0) break;

      if (fileState.localBitmap[pieceIndex] !== PIECE_HAVE) {
        fileState.pieceBytesWritten[pieceIndex] = Math.min(
          expectedPieceLen,
          fileState.pieceBytesWritten[pieceIndex] + sliceInPiece
        );

        if (fileState.pieceBytesWritten[pieceIndex] >= expectedPieceLen) {
          fileState.localBitmap[pieceIndex] = PIECE_HAVE;
          fileState.inFlightPeer.delete(pieceIndex);
          completed.push(pieceIndex);
        }
      }

      cursor += sliceInPiece;
      remaining -= sliceInPiece;
    }

    return completed;
  }

  markPeerHasPiece(
    peerId: string,
    batchId: string,
    fileId: number,
    pieceIndex: number
  ): void {
    const fileState = this.batches.get(batchId)?.files.get(fileId);
    if (!fileState) return;
    if (pieceIndex < 0 || pieceIndex >= fileState.totalPieces) return;

    let set = fileState.peerPieces.get(peerId);
    if (!set) {
      set = new Set<number>();
      fileState.peerPieces.set(peerId, set);
    }
    set.add(pieceIndex);
  }

  /**
   * Picks the next missing piece that at least one peer has, preferring the peer
   * with lowest RTT + lowest in-flight queue depth.
   */
  selectNextPieceRequest(
    batchId: string,
    fileId: number,
    peerStats: SwarmPeerMetric[]
  ): { peerId: string; pieceIndex: number } | null {
    const fileState = this.batches.get(batchId)?.files.get(fileId);
    if (!fileState || fileState.totalPieces === 0 || peerStats.length === 0) return null;

    // Rank peers by combined latency and current in-flight queue depth
    const rankedPeers = [...peerStats].sort((a, b) => {
      const aInFlight = a.inFlightCount + (this.peerInFlight.get(a.peerId) ?? 0);
      const bInFlight = b.inFlightCount + (this.peerInFlight.get(b.peerId) ?? 0);
      const scoreA = aInFlight * 100 + (a.rttMs > 0 ? a.rttMs : 50);
      const scoreB = bInFlight * 100 + (b.rttMs > 0 ? b.rttMs : 50);
      return scoreA - scoreB;
    });

    for (let pieceIndex = 0; pieceIndex < fileState.totalPieces; pieceIndex++) {
      if (fileState.localBitmap[pieceIndex] !== PIECE_MISSING) continue;

      for (const peer of rankedPeers) {
        const peerSet = fileState.peerPieces.get(peer.peerId);
        if (peerSet && peerSet.has(pieceIndex)) {
          fileState.localBitmap[pieceIndex] = PIECE_IN_FLIGHT;
          fileState.inFlightPeer.set(pieceIndex, peer.peerId);
          this.peerInFlight.set(peer.peerId, (this.peerInFlight.get(peer.peerId) ?? 0) + 1);
          return { peerId: peer.peerId, pieceIndex };
        }
      }
    }

    return null;
  }

  markPieceComplete(
    batchId: string,
    fileId: number,
    pieceIndex: number,
    fromPeerId?: string
  ): void {
    const fileState = this.batches.get(batchId)?.files.get(fileId);
    let assignedPeer = fromPeerId;
    if (fileState && pieceIndex >= 0 && pieceIndex < fileState.totalPieces) {
      fileState.localBitmap[pieceIndex] = PIECE_HAVE;
      if (!assignedPeer) {
        assignedPeer = fileState.inFlightPeer.get(pieceIndex);
      }
      fileState.inFlightPeer.delete(pieceIndex);
    }
    if (assignedPeer) {
      const current = this.peerInFlight.get(assignedPeer) ?? 0;
      this.peerInFlight.set(assignedPeer, Math.max(0, current - 1));
    }
  }

  markPieceFailed(
    batchId: string,
    fileId: number,
    pieceIndex: number,
    fromPeerId?: string
  ): void {
    const fileState = this.batches.get(batchId)?.files.get(fileId);
    let assignedPeer = fromPeerId;
    if (
      fileState &&
      pieceIndex >= 0 &&
      pieceIndex < fileState.totalPieces &&
      fileState.localBitmap[pieceIndex] === PIECE_IN_FLIGHT
    ) {
      fileState.localBitmap[pieceIndex] = PIECE_MISSING;
      if (!assignedPeer) {
        assignedPeer = fileState.inFlightPeer.get(pieceIndex);
      }
      fileState.inFlightPeer.delete(pieceIndex);
    }
    if (assignedPeer) {
      const current = this.peerInFlight.get(assignedPeer) ?? 0;
      this.peerInFlight.set(assignedPeer, Math.max(0, current - 1));
    }
  }

  hasLocalPiece(batchId: string, fileId: number, pieceIndex: number): boolean {
    const fileState = this.batches.get(batchId)?.files.get(fileId);
    if (!fileState || pieceIndex < 0 || pieceIndex >= fileState.totalPieces) return false;
    return fileState.localBitmap[pieceIndex] === PIECE_HAVE;
  }

  removePeer(peerId: string): void {
    this.peerInFlight.delete(peerId);
    for (const batch of this.batches.values()) {
      for (const fileState of batch.files.values()) {
        fileState.peerPieces.delete(peerId);
        // Release any pieces that were in-flight from the disconnected peer
        for (const [pieceIndex, assignedPeer] of fileState.inFlightPeer.entries()) {
          if (assignedPeer === peerId) {
            if (fileState.localBitmap[pieceIndex] === PIECE_IN_FLIGHT) {
              fileState.localBitmap[pieceIndex] = PIECE_MISSING;
            }
            fileState.inFlightPeer.delete(pieceIndex);
          }
        }
      }
    }
  }

  clearBatch(batchId: string): void {
    this.batches.delete(batchId);
  }
}
