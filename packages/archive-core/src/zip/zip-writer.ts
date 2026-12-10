import { makeZip } from 'client-zip';

export type ZipStreamEntry = {
  name: string;
  input: Uint8Array | Blob | ReadableStream<Uint8Array>;
  lastModified?: Date;
  size?: number;
};

/**
 * 全エントリを無圧縮（STORE）のストリーミング ZIP として ReadableStream に変換する。
 * `records.sqlite` の HTTP Range 読み取りおよびブラウザでの `File.slice()` ゼロコピー読込を満たすため
 * 常に `compress: false` を適用する。
 */
export const createUncompressedZipStream = (
  entries: AsyncIterable<ZipStreamEntry> | Iterable<ZipStreamEntry>
): ReadableStream<Uint8Array> => {
  async function* normalizedEntries() {
    for await (const entry of entries) {
      yield {
        name: entry.name,
        input: entry.input,
        lastModified: entry.lastModified ?? new Date(),
        ...(entry.size !== undefined ? { size: entry.size } : {}),
        compress: false,
      };
    }
  }
  return makeZip(normalizedEntries(), { compress: false });
};

/**
 * ストリーミング ZIP をメモリ上の単一 `Uint8Array` として収集する（テスト・デモ生成用）。
 */
export const collectZipBytes = async (
  entries: AsyncIterable<ZipStreamEntry> | Iterable<ZipStreamEntry>
): Promise<Uint8Array> => {
  const stream = createUncompressedZipStream(entries);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};
