import { randomUUID } from 'node:crypto';
import type { FileSource } from '../core/ingestion/file-source.ts';

const PREFIX = 'mcp:';

export interface HeldFile {
  fileId: string;
  drop(): void;
}

/** The bytes of files that MCP callers sent, kept in memory for the one ingest that reads them. */
export interface McpFiles {
  hold(bytes: Uint8Array): HeldFile;
  /** A source that serves the held files and sends every other id to `other`. */
  routed(other: FileSource): FileSource;
}

export function createMcpFiles(): McpFiles {
  const held = new Map<string, Uint8Array>();

  return {
    hold(bytes) {
      const fileId = `${PREFIX}${randomUUID()}`;

      held.set(fileId, bytes);

      return {
        fileId,
        drop() {
          held.delete(fileId);
        },
      };
    },

    routed(other) {
      return {
        download(fileId) {
          if (!fileId.startsWith(PREFIX)) {
            return other.download(fileId);
          }

          const bytes = held.get(fileId);

          return bytes === undefined
            ? Promise.reject(new Error('The MCP file is not held any more'))
            : Promise.resolve(bytes);
        },
      };
    },
  };
}
