// Reading a URL Inspection result. A page counts as indexed only on a PASS
// verdict whose coverage state says indexed ("Submitted and indexed"), never
// on "Discovered - currently not indexed" or a page that was only submitted.

export function isIndexed(inspection) {
  const coverage = String(inspection.coverageState ?? '').toLowerCase();
  return inspection.verdict === 'PASS' && coverage.includes('indexed') && !coverage.includes('not indexed');
}
