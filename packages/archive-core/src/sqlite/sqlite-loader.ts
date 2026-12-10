import sqlite3InitModule, { type Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import { SQLITE_WASM_GZIP_BASE64 } from './generated/sqlite3-wasm-gzip.ts';

let sqlitePromise: Promise<Sqlite3Static> | null = null;

export const decodeBase64ToBytes = (base64: string): Uint8Array => {
  const binaryString = atob(base64);
  const bytes = new Uint8Array(binaryString.length);
  for (let i = 0; i < binaryString.length; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes;
};

export const gunzipBytes = async (compressed: Uint8Array): Promise<Uint8Array> => {
  const copy = new Uint8Array(compressed.byteLength);
  copy.set(compressed);
  const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream('gzip'));
  const buffer = await new Response(stream).arrayBuffer();
  return new Uint8Array(buffer);
};

const createOfflineModuleArg = (
  wasmBinary: Uint8Array,
  onError: (error: unknown) => void
): Record<string, unknown> => {
  const moduleArg: Record<string, unknown> = {
    print: () => {},
    printErr: () => {},
  };

  const instantiateWasm = (
    imports: WebAssembly.Imports,
    onSuccess: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void
  ) => {
    const bufferCopy = new Uint8Array(wasmBinary).buffer;
    WebAssembly.instantiate(bufferCopy, imports).then(
      (result) => {
        onSuccess(result.instance, result.module);
      },
      (error) => {
        onError(error);
      }
    );
    return {};
  };

  Object.defineProperty(moduleArg, 'instantiateWasm', {
    configurable: false,
    enumerable: true,
    get: () => instantiateWasm,
    set: () => {
      // sqlite3.mjs の pre-js による fetch 実装への上書きを抑止する
    },
  });

  return moduleArg;
};

const initOfflineSqlite = async (wasmBinary: Uint8Array): Promise<Sqlite3Static> => {
  const init = sqlite3InitModule as unknown as (
    options?: Record<string, unknown>
  ) => Promise<Sqlite3Static>;

  let rejectWasm!: (error: unknown) => void;
  const wasmFailure = new Promise<never>((_, reject) => {
    rejectWasm = reject;
  });

  const moduleArg = createOfflineModuleArg(wasmBinary, (error) => {
    rejectWasm(error instanceof Error ? error : new Error(String(error)));
  });

  const initPromise = init(moduleArg);
  initPromise.catch(() => {});

  return Promise.race([initPromise, wasmFailure]);
};

/**
 * インライン同梱された SQLite WASM を初期化する（初回のみ展開・初期化し結果をキャッシュする）。
 * fetch() を一切使わないため、単一HTML（file://）やオフライン環境でも動作する。
 */
export const loadSqlite3 = async (overrideWasmBinary?: Uint8Array): Promise<Sqlite3Static> => {
  if (overrideWasmBinary) {
    return initOfflineSqlite(overrideWasmBinary);
  }

  if (!sqlitePromise) {
    sqlitePromise = (async () => {
      const compressed = decodeBase64ToBytes(SQLITE_WASM_GZIP_BASE64);
      const wasmBinary = await gunzipBytes(compressed);
      return initOfflineSqlite(wasmBinary);
    })().catch((error) => {
      sqlitePromise = null;
      throw error;
    });
  }

  return sqlitePromise;
};
