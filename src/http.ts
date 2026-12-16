import { parseResponse } from './model.js';
import { availabilityUrl } from './config.js';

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
    const cause = e instanceof Error ? e.cause : undefined;
    const code = typeof cause === 'object' && cause !== null && 'code' in cause && typeof cause.code === 'string' && /^[A-Z0-9_]+$/.test(cause.code) ? cause.code : undefined;
    const timeout = timeoutSignal.aborted || (e instanceof Error && e.name === 'TimeoutError');
    const detail = timeout ? 'таймаут запиту' : code ? `код ${code}` : 'подробиці відсутні';
    const certificateError = code !== undefined && (certificateCodes.has(code) || /^(ERR_TLS_|ERR_SSL_)/.test(code));
    throw new HttpError(`Мережева помилка (${detail})`,0,0,!certificateError,certificateError,certificateError?'tls':timeout?'timeout':'network');
  }
  const retryMs = retryAfter(response.headers.get('retry-after'));
  if (!response.ok) {
    await response.body?.cancel().catch(()=>{});
    throw new HttpError(`HTTP ${response.status}`, response.status, retryMs, response.status >= 500);
  }
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  if (!contentType.includes('application/json')) {
    await response.body?.cancel().catch(()=>{});
    throw new HttpError('Відповідь не є JSON. Можлива захисна сторінка.', response.status, retryMs, false, false, contentType.includes('text/html')?'html':'content_type');
  }
  let raw: unknown;
  try { raw = await response.json(); }
  catch(e) {
    signal.throwIfAborted();
    if (timeoutSignal.aborted) throw new HttpError('Таймаут читання відповіді', response.status, retryMs, true, false, 'timeout');
    if (e instanceof SyntaxError) throw new HttpError('Некоректний JSON', response.status, retryMs, false, false, 'json');
    throw new HttpError('Мережева помилка читання відповіді', response.status, retryMs, true, false, 'network');
  }
  const validationStart=performance.now();
  try { return {...parseResponse(raw, date), httpStatus: response.status}; }
  catch { throw new HttpError('Відповідь не відповідає схемі доступності', response.status, retryMs, false, false, 'validation'); }
  finally {validationTime?.(performance.now()-validationStart);}
}
