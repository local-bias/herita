import { describe, expect, it } from 'vitest';
import {
  classifyAttachmentPreview,
  extractNormalizedAttachmentExtension,
  isSafePlainTextAttachment,
  verifyAttachmentMagicBytes,
} from './attachment-safety.ts';

describe('@herita/archive-core attachment-safety', () => {
  it('strips path prefixes, trailing dots, whitespace, and control chars in linear time', () => {
    expect(extractNormalizedAttachmentExtension('report.pdf')).toBe('pdf');
    expect(extractNormalizedAttachmentExtension('evil.html.')).toBe('html');
    expect(extractNormalizedAttachmentExtension('evil.html. . ')).toBe('html');
    expect(extractNormalizedAttachmentExtension('evil.html\t.')).toBe('html');
    expect(extractNormalizedAttachmentExtension('evil.svg\n.')).toBe('svg');
    expect(extractNormalizedAttachmentExtension('evil.html\u00a0.')).toBe('html');
    expect(extractNormalizedAttachmentExtension('evil.html\0.')).toBe('html');
    expect(extractNormalizedAttachmentExtension('dir.html/foo')).toBe('');
    expect(extractNormalizedAttachmentExtension('dir.html\\safe.txt')).toBe('txt');

    const start = performance.now();
    expect(extractNormalizedAttachmentExtension(`x${'.'.repeat(50_000)}a`)).toBe('a');
    expect(performance.now() - start).toBeLessThan(200);
  });

  it('blocks dangerous extensions and MIME types even with obfuscated trailing characters', () => {
    for (const fileName of [
      'evil.html\t.',
      'evil.svg\n.',
      'payload.mhtml',
      'payload.shtml',
      'payload.xht',
      'payload.xsl',
      'payload.hta',
      'payload.vbs',
      'payload.jar',
      'payload.php',
    ]) {
      expect(classifyAttachmentPreview(fileName, 'text/plain')).toBe('download-only');
      expect(classifyAttachmentPreview(fileName, 'image/png')).toBe('download-only');
      expect(isSafePlainTextAttachment(fileName, 'text/plain')).toBe(false);
    }

    expect(classifyAttachmentPreview('memo.tsv', 'text/tab-separated-values')).toBe('text');
    expect(classifyAttachmentPreview('photo.webp', 'image/webp')).toBe('image');
    expect(classifyAttachmentPreview('doc.pdf', 'application/pdf')).toBe('pdf');
    expect(isSafePlainTextAttachment('memo.tsv', 'text/tab-separated-values')).toBe(true);
    expect(isSafePlainTextAttachment('README', 'text/plain')).toBe(true);
    expect(isSafePlainTextAttachment('archive.bin', 'text/plain')).toBe(false);
  });

  it('verifies PNG, JPEG, GIF, WebP, and PDF magic bytes', () => {
    expect(
      verifyAttachmentMagicBytes(
        'image',
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      )
    ).toBe(true);
    expect(verifyAttachmentMagicBytes('image', new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe(
      true
    );
    expect(
      verifyAttachmentMagicBytes('image', new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]))
    ).toBe(true);
    expect(
      verifyAttachmentMagicBytes(
        'image',
        new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])
      )
    ).toBe(true);
    expect(verifyAttachmentMagicBytes('image', new Uint8Array([0x3c, 0x73, 0x76, 0x67]))).toBe(
      false
    );
    expect(verifyAttachmentMagicBytes('pdf', new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]))).toBe(
      true
    );
    expect(verifyAttachmentMagicBytes('pdf', new Uint8Array([0x3c, 0x68, 0x74, 0x6d, 0x6c]))).toBe(
      false
    );
  });
});
