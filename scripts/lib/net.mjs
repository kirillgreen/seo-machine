// Shared network helpers for the Search Console and IndexNow calls: a 30 s
// timeout signal, and the one definition of a network error (as opposed to a
// bug or a local failure, which must propagate).

export const NETWORK_TIMEOUT_MS = 30_000;

export const timeoutSignal = () => AbortSignal.timeout(NETWORK_TIMEOUT_MS);

// Node's fetch rejects with TypeError('fetch failed') when the connection
// fails; an abort or an elapsed timeout signal rejects with AbortError or
// TimeoutError.
export function isNetworkError(err) {
  return (err instanceof TypeError && err.message === 'fetch failed') || err?.name === 'AbortError' || err?.name === 'TimeoutError';
}
