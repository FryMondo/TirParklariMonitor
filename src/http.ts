import { parseResponse } from './model.js';
import { availabilityUrl, getTargetBaseUrl, isReal } from './config.js';
import { extractErrorCode } from './logger.js';

export type ErrorKind = 'rate_limit' | 'unauthorized' | 'forbidden' | 'server' | 'http' | 'tls' | 'timeout' | 'network' | 'html' | 'content_type' | 'json' | 'validation';
export class HttpError extends Error {
  constructor(
    message: string,
    public status = 0,
    public retryAfterMs = 0,
    public temporary = false,
    public certificateError = false,
    public kind: ErrorKind = status === 429 ? 'rate_limit' : status === 401 ? 'unauthorized'
      : status === 403 ? 'forbidden' : status >= 500 ? 'server' : status ? 'http'
      : certificateError ? 'tls' : 'network',
  ) { super(message); }
}
const certificateCodes = new Set(['UNABLE_TO_VERIFY_LEAF_SIGNATURE','UNABLE_TO_GET_ISSUER_CERT','UNABLE_TO_GET_ISSUER_CERT_LOCALLY','CERT_HAS_EXPIRED','CERT_NOT_YET_VALID','DEPTH_ZERO_SELF_SIGNED_CERT','SELF_SIGNED_CERT_IN_CHAIN','CERT_UNTRUSTED','CERT_REVOKED','ERR_TLS_CERT_ALTNAME_INVALID']);
export function retryAfter(value: string | null, now = Date.now()): number {
  if (!value) return 0;
  if (/^\d+$/.test(value.trim())) return Math.min(Number.MAX_SAFE_INTEGER, Number(value)*1000);
  if (!/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\b/i.test(value.trim()) && !/^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),/i.test(value.trim())) return 0;
  const date = Date.parse(value); return Number.isNaN(date) ? 0 : Math.max(0,date-now);
}
export type AvailabilityData = ReturnType<typeof parseResponse> & { httpStatus?: number };
export async function fetchDate(date: string, timeoutMs: number, signal: AbortSignal, client: typeof fetch = fetch, validationTime?: (ms:number)=>void): Promise<AvailabilityData> {
  const url = availabilityUrl(date);
  let response: Response;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  try { response = await client(url, { redirect:'manual', signal: AbortSignal.any([signal, timeoutSignal]), headers: { accept:'application/json' } }); }
  catch (e) {
    if (signal.aborted) throw e;
    const code = extractErrorCode(e);
    const timeout = timeoutSignal.aborted || (e instanceof Error && e.name === 'TimeoutError');
    const detail = timeout ? 'request timeout' : code ? `code ${code}` : 'no details';
    const certificateError = code !== undefined && (certificateCodes.has(code) || /^(ERR_TLS_|ERR_SSL_)/.test(code));
    const mockHint =
      code === 'ECONNREFUSED' && !isReal()
        ? ` - local mock_site at ${getTargetBaseUrl()} is not running. Start it with "npm run mock:site" or "docker compose up -d"`
        : '';
    throw new HttpError(
      `Network error (${detail})${mockHint}`,
      0,
      0,
      !certificateError,
      certificateError,
      certificateError ? 'tls' : timeout ? 'timeout' : 'network',
    );
  }
  const retryMs = retryAfter(response.headers.get('retry-after'));
  if (!response.ok) {
    await response.body?.cancel().catch(()=>{});
    throw new HttpError(`HTTP ${response.status}`, response.status, retryMs, response.status >= 500);
  }
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  if (!contentType.includes('application/json')) {
    await response.body?.cancel().catch(()=>{});
    throw new HttpError('Response is not JSON. Possible protection page.', response.status, retryMs, false, false, contentType.includes('text/html')?'html':'content_type');
  }
  let raw: unknown;
  try { raw = await response.json(); }
  catch(e) {
    signal.throwIfAborted();
    if (timeoutSignal.aborted) throw new HttpError('Response read timeout', response.status, retryMs, true, false, 'timeout');
    if (e instanceof SyntaxError) throw new HttpError('Invalid JSON', response.status, retryMs, false, false, 'json');
    throw new HttpError('Network error while reading response', response.status, retryMs, true, false, 'network');
  }
  const validationStart=performance.now();
  try { return {...parseResponse(raw, date), httpStatus: response.status}; }
  catch { throw new HttpError('Response does not match availability schema', response.status, retryMs, false, false, 'validation'); }
  finally {validationTime?.(performance.now()-validationStart);}
}
