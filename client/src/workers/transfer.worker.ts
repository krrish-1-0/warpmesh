/// <reference lib="webworker" />

import { decryptPayload, encryptPayload, importAesGcmKey } from '../core/CryptoAuth';
import { decodeBinaryFrame, encodeBinaryFrame } from '../core/Protocol';
import type { WorkerInMessage, WorkerOutMessage } from '../types';

const workerSelf = self as unknown as DedicatedWorkerGlobalScope;

let aesKey: CryptoKey | null = null;

function post(msg: WorkerOutMessage, transfer?: Transferable[]): void {
  if (transfer && transfer.length > 0) {
    workerSelf.postMessage(msg, transfer);
  } else {
    workerSelf.postMessage(msg);
  }
}

workerSelf.onmessage = async (event: MessageEvent<WorkerInMessage>) => {
  const msg = event.data;

  try {
    switch (msg.type) {
      case 'SET_AES_KEY': {
        if (msg.rawKey) {
          aesKey = await importAesGcmKey(msg.rawKey);
        } else {
          aesKey = null;
        }
        post({ type: 'AES_KEY_READY' });
        break;
      }

      case 'ENCODE_SLICE': {
        const offsetBig = BigInt(msg.byteOffset);
        const start = Number(offsetBig);
        const end = Math.min(msg.file.size, start + msg.chunkSize);
        const slice = msg.file.slice(start, end);
        const rawBuf = await slice.arrayBuffer();
        const rawBytes = new Uint8Array(rawBuf);

        let payloadBytes: Uint8Array = rawBytes;
        if (msg.encrypt && aesKey) {
          payloadBytes = await encryptPayload(aesKey, msg.fileId, offsetBig, rawBytes);
        }

        const frame = encodeBinaryFrame(msg.fileId, offsetBig, payloadBytes);
        const eof = end >= msg.file.size;

        post(
          {
            type: 'ENCODED_FRAME',
            requestId: msg.requestId,
            fileId: msg.fileId,
            byteOffset: msg.byteOffset,
            rawLength: rawBytes.byteLength,
            frame,
            eof,
          },
          [frame]
        );
        break;
      }

      case 'DECODE_FRAME': {
        const decoded = decodeBinaryFrame(msg.buffer);
        let finalPayload: Uint8Array = decoded.payload;
        let crcValid = decoded.crcValid;

        if (crcValid && msg.decrypt) {
          if (!aesKey) {
            crcValid = false;
            finalPayload = new Uint8Array(0);
          } else {
            try {
              finalPayload = await decryptPayload(
                aesKey,
                decoded.header.fileId,
                decoded.header.byteOffset,
                decoded.payload
              );
            } catch {
              crcValid = false;
              finalPayload = new Uint8Array(0);
            }
          }
        }

        // Copy payload into a tightly sized standalone ArrayBuffer for zero-copy transfer
        const outBuf = new ArrayBuffer(finalPayload.byteLength);
        new Uint8Array(outBuf).set(finalPayload);

        post(
          {
            type: 'DECODED_FRAME',
            requestId: msg.requestId,
            fileId: decoded.header.fileId,
            byteOffset: decoded.header.byteOffset.toString(),
            payloadLength: outBuf.byteLength,
            crcValid,
            payload: outBuf,
          },
          [outBuf]
        );
        break;
      }
    }
  } catch (err) {
    const requestId = 'requestId' in msg ? msg.requestId : 0;
    post({
      type: 'WORKER_ERROR',
      requestId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
