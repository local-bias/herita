import { makeZip } from 'client-zip';

export type ZipStreamEntry = {
  name: string;
  input: Uint8Array | Blob | ReadableStream<Uint8Array>;
  lastModified?: Date;
  size?: number;
};

class UtcDosDate extends Date {
  override getFullYear(): number {
    const year = super.getUTCFullYear();
    if (year < 1980) return 1980;
    if (year > 2107) return 2107;
    return year;
  }
  override getMonth(): number {
    const year = super.getUTCFullYear();
    if (year < 1980) return 0;
    if (year > 2107) return 11;
    return super.getUTCMonth();
  }
  override getDate(): number {
    const year = super.getUTCFullYear();
    if (year < 1980) return 1;
    if (year > 2107) return 31;
    return super.getUTCDate();
  }
  override getHours(): number {
    const year = super.getUTCFullYear();
    if (year < 1980) return 0;
    if (year > 2107) return 23;
    return super.getUTCHours();
  }
  override getMinutes(): number {
    const year = super.getUTCFullYear();
    if (year < 1980) return 0;
    if (year > 2107) return 59;
    return super.getUTCMinutes();
  }
  override getSeconds(): number {
    const year = super.getUTCFullYear();
    if (year < 1980) return 0;
    if (year > 2107) return 58;
    return super.getUTCSeconds();
  }
}

const toDeterministicZipDate = (date: Date | undefined): Date => {
  const base = date ?? new Date();
  return Number.isNaN(base.getTime())
    ? new UtcDosDate(Date.UTC(1980, 0, 1))
    : new UtcDosDate(base.getTime());
};

/**
 * 全エントリを無圧縮（STORE）のストリーミング ZIP として ReadableStream に変換する。
 * `records.sqlite` の HTTP Range 読み取りおよびブラウザでの `File.slice()` ゼロコピー読込を満たすため
 * 常に `compress: false` を適用する。
 * また実行環境のタイムゾーンや夏時間に依存せず決定的な DOS タイムスタンプを書き込むため、
 * UTC 成分を直接返す Date ラッパーを渡す。
 */
export const createUncompressedZipStream = (
  entries: AsyncIterable<ZipStreamEntry> | Iterable<ZipStreamEntry>
): ReadableStream<Uint8Array> => {
  async function* normalizedEntries() {
    for await (const entry of entries) {
      yield {
        name: entry.name,
        input: entry.input,
        lastModified: toDeterministicZipDate(entry.lastModified),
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
