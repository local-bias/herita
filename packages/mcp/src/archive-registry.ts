import { realpath } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import type { LoadedArchiveCollection, OpenedArchive } from '@herita/archive-core';
import { openArchiveFromPath } from '@herita/archive-core/node';

export type MountedArchive = {
  mountId: string;
  sourcePath: string | null;
  archive: OpenedArchive;
};

export type ArchiveRegistryFromPathsOptions = {
  /** true の場合、起動時チェックサム不一致のアーカイブも警告付きでマウントを許可する（既定: false＝拒否） */
  allowTampered?: boolean;
};

const sanitizeMountId = (raw: string): string => {
  const cleaned = raw
    .trim()
    .replace(/\.zip$/i, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '');
  if (cleaned.length === 0 || /^\.+$/.test(cleaned)) {
    return 'archive';
  }
  return cleaned.slice(0, 80);
};

/**
 * MCP サーバーがマウントしている 1 つ以上のローカルアーカイブを管理するレジストリ。
 */
export class ArchiveRegistry {
  readonly #mounts = new Map<string, MountedArchive>();
  readonly #order: string[] = [];

  mount(archive: OpenedArchive, sourcePath: string | null = null): MountedArchive {
    // パス指定マウント時は信頼できない manifest.archiveId ではなくパス由来IDを使い、衝突・なりすましを防ぐ
    const baseId = sourcePath
      ? sanitizeMountId(basename(resolve(sourcePath)))
      : sanitizeMountId(archive.manifest.archiveId || 'archive');
    let mountId = baseId;
    let suffix = 2;
    while (this.#mounts.has(mountId)) {
      mountId = `${baseId}#${suffix++}`;
    }
    const entry: MountedArchive = { mountId, sourcePath, archive };
    this.#mounts.set(mountId, entry);
    this.#order.push(mountId);
    return entry;
  }

  static async fromPaths(
    paths: readonly string[],
    options: ArchiveRegistryFromPathsOptions = {}
  ): Promise<ArchiveRegistry> {
    const registry = new ArchiveRegistry();
    const seenCanonicalPaths = new Set<string>();
    const throwOnChecksumMismatch = options.allowTampered !== true;
    try {
      for (const p of paths) {
        const canonical = await realpath(resolve(p)).catch(() => resolve(p));
        if (seenCanonicalPaths.has(canonical)) {
          throw new Error(`同一アーカイブ "${p}" が重複指定されています。`);
        }
        seenCanonicalPaths.add(canonical);
        try {
          const archive = await openArchiveFromPath(p, { throwOnChecksumMismatch });
          registry.mount(archive, canonical);
        } catch (error) {
          throw new Error(
            `アーカイブ "${p}" の読み込みに失敗しました: ${error instanceof Error ? error.message : String(error)}`
          );
        }
      }
      return registry;
    } catch (error) {
      await registry.closeAll();
      throw error;
    }
  }

  list(): MountedArchive[] {
    return this.#order
      .map((id) => this.#mounts.get(id))
      .filter((m): m is MountedArchive => m !== undefined);
  }

  get(mountId?: string): MountedArchive {
    if (!mountId) {
      if (this.#order.length === 1) {
        return this.#mounts.get(this.#order[0]!)!;
      }
      if (this.#order.length === 0) {
        throw new Error('マウントされているアーカイブがありません。');
      }
      throw new Error(
        `複数アーカイブがマウントされているため archiveId を指定してください。利用可能: ${this.#order.join(', ')}`
      );
    }

    const found = this.#mounts.get(mountId);
    if (!found) {
      throw new Error(
        `指定された archiveId "${mountId}" は見つかりません。利用可能: ${this.#order.join(', ')}`
      );
    }
    return found;
  }

  resolveCollection(archive: OpenedArchive, selector: string): LoadedArchiveCollection {
    const collections = archive.getCollections();
    const byArchiveId = collections.find((c) => c.manifest.archiveCollectionId === selector);
    if (byArchiveId) return byArchiveId;

    const bySourceId = collections.filter((c) => c.manifest.sourceCollectionId === selector);
    if (bySourceId.length === 1) return bySourceId[0]!;
    if (bySourceId.length > 1) {
      throw new Error(
        `元コレクションID「${selector}」に複数一致しました。archiveCollectionId (${bySourceId.map((c) => c.manifest.archiveCollectionId).join(', ')}) で指定してください。`
      );
    }

    const byName = collections.filter((c) => c.manifest.name === selector);
    if (byName.length === 1) return byName[0]!;
    if (byName.length > 1) {
      throw new Error(
        `コレクション名「${selector}」に複数一致しました。archiveCollectionId (${byName.map((c) => c.manifest.archiveCollectionId).join(', ')}) で指定してください。`
      );
    }

    const available = collections
      .map((c) => `${c.manifest.archiveCollectionId} (${c.manifest.name})`)
      .join(', ');
    throw new Error(
      `指定されたコレクション "${selector}" が見つかりません。収録コレクション: ${available}`
    );
  }

  async closeAll(): Promise<void> {
    const all = this.list();
    this.#mounts.clear();
    this.#order.length = 0;
    for (const item of all) {
      await item.archive.closeAsync().catch(() => {});
    }
  }
}
