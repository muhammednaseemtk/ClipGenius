import { describe, expect, it } from 'vitest';
import {
  UrlImportError,
  isPrivateOrReservedIp,
  validatePublicVideoUrl,
} from '../services/urlImport.js';

describe('URL import validation and SSRF protection', () => {
  it('detects private and loopback IP addresses', () => {
    expect(isPrivateOrReservedIp('127.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('10.0.0.5')).toBe(true);
    expect(isPrivateOrReservedIp('172.16.4.10')).toBe(true);
    expect(isPrivateOrReservedIp('192.168.1.25')).toBe(true);
    expect(isPrivateOrReservedIp('169.254.169.254')).toBe(true);
    expect(isPrivateOrReservedIp('::1')).toBe(true);
    expect(isPrivateOrReservedIp('fe80::1')).toBe(true);
    expect(isPrivateOrReservedIp('8.8.8.8')).toBe(false);
  });

  it('rejects non-HTTP schemes, embedded credentials, and localhost URLs', async () => {
    await expect(validatePublicVideoUrl('file:///etc/passwd')).rejects.toBeInstanceOf(UrlImportError);
    await expect(validatePublicVideoUrl('http://localhost:4000/test.mp4')).rejects.toBeInstanceOf(
      UrlImportError,
    );
    await expect(validatePublicVideoUrl('https://127.0.0.1/video.mp4')).rejects.toBeInstanceOf(
      UrlImportError,
    );
    await expect(
      validatePublicVideoUrl('https://user:pass@8.8.8.8/private.mp4'),
    ).rejects.toBeInstanceOf(UrlImportError);
    const valid = await validatePublicVideoUrl('https://8.8.8.8/sample.mp4');
    expect(valid.hostname).toBe('8.8.8.8');
  });
});
