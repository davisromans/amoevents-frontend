// Mirrors src/utils/seatType.js on the backend exactly — same rule, so a
// guest's seat-type label never differs between what the frontend shows
// (guest list, detail sheet, scanner) and what's actually printed on their
// card or sent in a message. The word "Multiple" never appears — Single,
// Double, Triple, then even counts above 3 as a multiple of Double
// ("Double x10" for 20 people). Odd counts show the exact family size.
export function seatTypeLabel(guest) {
  if (guest?.type === 'double') return 'Double';
  if (guest?.type !== 'family') return 'Single';

  const n = Number(guest.familySize) || 1;
  if (n <= 1) return 'Single';
  if (n === 2) return 'Double';
  if (n === 3) return 'Triple';
  return n % 2 ? `Family ${n}` : `Double x${n / 2}`;
}
