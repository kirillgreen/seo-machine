// Plural forms for the counts the scripts print in Russian and English.

// Russian: one (1, 21), few (2–4, 22–24), many (the rest).
export function ruPlural(n, one, few, many) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

export const enPlural = (n, one, many) => (n === 1 ? one : many);
