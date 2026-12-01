// Whether a live row was sent to search engines at the version that is live, shared by
// run.mjs (is publish due again) and the track report («отправлено <дата>»), so the two
// never disagree. A sitemap that lists the page, or IndexNow's 2xx, counts when recorded
// since the row went live (publish records both in the same pass that marks it live); an
// IndexNow refusal (403) or a network error does not. A product that pings IndexNow
// itself has sent it when it went live.

const timeOf = (iso) => (typeof iso === 'string' && Number.isFinite(Date.parse(iso)) ? Date.parse(iso) : null);

// The receipt that shows the row was sent, as { kind, at } with `at` the ISO time it was
// sent (null when nothing recorded one), or null when it was not sent.
export function submittedReceipt(row) {
  const receipts = row?.receipts ?? {};
  const since = timeOf(row?.live?.at) ?? 0;
  const atVersion = (receipt) => (timeOf(receipt?.at) ?? -Infinity) >= since;
  const ping = receipts.indexnow;
  if (ping?.skipped === 'product_pings') return { kind: 'product_pings', at: typeof row?.live?.at === 'string' ? row.live.at : null };
  const sent = [];
  if (atVersion(receipts.gsc_sitemap)) sent.push({ kind: 'gsc_sitemap', at: receipts.gsc_sitemap.at });
  if (atVersion(ping) && ping.status >= 200 && ping.status < 300) sent.push({ kind: 'indexnow', at: ping.at });
  return sent.sort((a, b) => timeOf(a.at) - timeOf(b.at))[0] ?? null;
}
