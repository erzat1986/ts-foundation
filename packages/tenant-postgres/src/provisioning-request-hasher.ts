import { createHash } from 'node:crypto';
import type { ProvisioningRequestHasher as ProvisioningRequestHasherPort } from '@ts-foundation/tenant-core';

/** Node适配器只接受该用例的版本化编码，防止不同payload规范意外共用指纹空间。 */
export class PgProvisioningRequestHasher implements ProvisioningRequestHasherPort {
  async hash(canonicalInput: string): Promise<string> {
    if (!canonicalInput.startsWith('tenant-provision-request:v2\n')) throw new TypeError('Unsupported provisioning request encoding');
    return createHash('sha256').update(canonicalInput, 'utf8').digest('hex');
  }
}
