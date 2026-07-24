import { isIP } from 'node:net';

import type { DnsAddress, ExternalServices } from './external-services.js';

const GLOBAL_UNICAST_IPV6 = toIpv6Range('2000::', 3);
const SPECIAL_USE_IPV6_RANGES = [
  toIpv6Range('2001::', 23),
  toIpv6Range('2001:db8::', 32),
  toIpv6Range('2002::', 16),
  toIpv6Range('3ffe::', 16),
  toIpv6Range('3fff::', 20),
];

export class SafeDnsError extends Error {
  constructor(readonly failure: 'lookup_failed' | 'unsafe_address') {
    super(failure);
    this.name = 'SafeDnsError';
  }
}

export async function resolvePublicAddresses(
  resolveDns: ExternalServices['resolveDns'],
  hostname: string,
  signal: AbortSignal,
): Promise<readonly DnsAddress[]> {
  let addresses: readonly DnsAddress[];
  try {
    addresses = await resolveDns(hostname, signal);
  } catch {
    throw new SafeDnsError('lookup_failed');
  }

  if (addresses.length === 0) throw new SafeDnsError('lookup_failed');
  if (addresses.some(({ address }) => !isPublicAddress(address))) {
    throw new SafeDnsError('unsafe_address');
  }
  return addresses;
}

function isPublicAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return isPublicIpv4(address);
  if (version === 6) return isPublicIpv6(address);
  return false;
}

function isPublicIpv4(address: string): boolean {
  const octets = address.split('.').map(Number);
  const [first, second = 0, third = 0] = octets;
  if (first === undefined) return false;

  return !(
    first === 0 ||
    first === 10 ||
    first === 127 ||
    (first === 100 && second >= 64 && second <= 127) ||
    (first === 169 && second === 254) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 0 && third === 0) ||
    (first === 192 && second === 0 && third === 2) ||
    (first === 192 && second === 88 && third === 99) ||
    (first === 192 && second === 168) ||
    (first === 198 && (second === 18 || second === 19)) ||
    (first === 198 && second === 51 && third === 100) ||
    (first === 203 && second === 0 && third === 113) ||
    first >= 224
  );
}

function isPublicIpv6(address: string): boolean {
  const normalized = address.toLowerCase();
  const mappedIpv4 = normalized.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/)?.[1];
  if (mappedIpv4) return isPublicIpv4(mappedIpv4);

  const value = parseIpv6(normalized);
  return (
    matchesIpv6Range(value, GLOBAL_UNICAST_IPV6) &&
    !SPECIAL_USE_IPV6_RANGES.some((range) => matchesIpv6Range(value, range))
  );
}

interface Ipv6Range {
  network: bigint;
  prefixLength: number;
}

function toIpv6Range(network: string, prefixLength: number): Ipv6Range {
  return { network: parseIpv6(network), prefixLength };
}

function matchesIpv6Range(value: bigint, range: Ipv6Range): boolean {
  const shift = BigInt(128 - range.prefixLength);
  return value >> shift === range.network >> shift;
}

function parseIpv6(address: string): bigint {
  let expandedAddress = address;
  const embeddedIpv4 = address.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (embeddedIpv4?.[1] && embeddedIpv4[2]) {
    const octets = embeddedIpv4[2].split('.').map(Number);
    expandedAddress = `${embeddedIpv4[1]}${((octets[0] ?? 0) * 256 + (octets[1] ?? 0)).toString(16)}:${((octets[2] ?? 0) * 256 + (octets[3] ?? 0)).toString(16)}`;
  }

  const [head = '', tail = ''] = expandedAddress.split('::');
  const headParts = head.split(':').filter(Boolean);
  const tailParts = tail.split(':').filter(Boolean);
  const omittedCount = expandedAddress.includes('::') ? 8 - headParts.length - tailParts.length : 0;
  const parts = [...headParts, ...Array<string>(omittedCount).fill('0'), ...tailParts];

  return parts.reduce((value, part) => (value << 16n) | BigInt(`0x${part}`), 0n);
}
