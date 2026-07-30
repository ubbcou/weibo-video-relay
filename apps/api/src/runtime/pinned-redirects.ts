import type {
  DnsAddress,
  ExternalServices,
  PinnedHttpRequest,
  PinnedHttpResponse,
} from './external-services.js';
import { resolvePublicAddresses } from './safe-dns.js';

type RequestOptions = Omit<PinnedHttpRequest, 'approvedAddresses' | 'signal' | 'url'>;

export class PinnedRedirectError extends Error {
  constructor(readonly failure: 'missing_location' | 'too_many_redirects') {
    super(failure);
    this.name = 'PinnedRedirectError';
  }
}

export async function requestPinnedRedirects(options: {
  externalServices: ExternalServices;
  initialUrl: URL;
  maxRedirects: number;
  request: RequestOptions;
  signal: AbortSignal;
  stopRedirect?: (response: PinnedHttpResponse, url: URL) => boolean;
  validateUrl: (url: URL) => void;
}): Promise<{
  addresses: readonly DnsAddress[];
  response: PinnedHttpResponse;
  url: URL;
}> {
  let url = options.initialUrl;

  for (let redirectCount = 0; ; redirectCount += 1) {
    options.validateUrl(url);
    const addresses = await resolvePublicAddresses(
      options.externalServices.resolveDns,
      url.hostname,
      options.signal,
    );
    const response = await options.externalServices.requestPinnedHttp({
      ...options.request,
      approvedAddresses: addresses,
      signal: options.signal,
      url,
    });

    if (
      response.statusCode < 300 ||
      response.statusCode >= 400 ||
      options.stopRedirect?.(response, url)
    ) {
      return { addresses, response, url };
    }
    if (!response.location) throw new PinnedRedirectError('missing_location');
    if (redirectCount >= options.maxRedirects) {
      throw new PinnedRedirectError('too_many_redirects');
    }
    url = new URL(response.location, url);
  }
}
