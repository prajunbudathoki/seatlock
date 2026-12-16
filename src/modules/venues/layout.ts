import type { Layout } from './venues.schemas.js';

export interface SeatSpec {
  section: string;
  row: string;
  number: number;
  /** 0-based order in the layout: sections, then rows, then seats, as the organizer listed them. */
  position: number;
}

/** Turns { Floor: { A: 3 } } into Floor-A-1, Floor-A-2, Floor-A-3. Pure, so trivially testable. */
export function expandLayout(layout: Layout): SeatSpec[] {
  const seats: SeatSpec[] = [];
  for (const section of layout) {
    for (const row of section.rows) {
      for (let number = 1; number <= row.seats; number++) {
        seats.push({ section: section.name, row: row.label, number, position: seats.length });
      }
    }
  }
  return seats;
}
