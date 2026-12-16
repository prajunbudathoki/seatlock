import { describe, expect, it } from 'vitest';
import { expandLayout } from '../../src/modules/venues/layout.js';
import { createVenueBody, MAX_VENUE_SEATS } from '../../src/modules/venues/venues.schemas.js';

describe('expandLayout', () => {
  it('numbers seats 1..n per row and keeps the layout order in `position`', () => {
    const seats = expandLayout([
      {
        name: 'Floor',
        rows: [
          { label: 'B', seats: 2 },
          { label: 'AA', seats: 1 },
        ],
      },
      { name: 'Balcony', rows: [{ label: 'A', seats: 1 }] },
    ]);
    expect(seats).toEqual([
      { section: 'Floor', row: 'B', number: 1, position: 0 },
      { section: 'Floor', row: 'B', number: 2, position: 1 },
      { section: 'Floor', row: 'AA', number: 1, position: 2 },
      { section: 'Balcony', row: 'A', number: 1, position: 3 },
    ]);
  });
});

describe('venue layout validation', () => {
  const valid = { name: 'Hall', sections: [{ name: 'Floor', rows: [{ label: 'A', seats: 10 }] }] };

  it('accepts a valid layout', () => {
    expect(createVenueBody.safeParse(valid).success).toBe(true);
  });

  it.each([
    [
      'duplicate section names',
      [
        { name: 'X', rows: [{ label: 'A', seats: 1 }] },
        { name: 'X', rows: [{ label: 'A', seats: 1 }] },
      ],
    ],
    [
      'duplicate row labels',
      [
        {
          name: 'X',
          rows: [
            { label: 'A', seats: 1 },
            { label: 'A', seats: 1 },
          ],
        },
      ],
    ],
    ['a row with zero seats', [{ name: 'X', rows: [{ label: 'A', seats: 0 }] }]],
    ['no sections', []],
  ])('rejects %s', (_label, sections) => {
    expect(createVenueBody.safeParse({ ...valid, sections }).success).toBe(false);
  });

  it(`rejects more than ${MAX_VENUE_SEATS} seats in total`, () => {
    // 21 rows x 500 seats = 10,500.
    const rows = Array.from({ length: 21 }, (_, i) => ({ label: `R${i}`, seats: 500 }));
    expect(createVenueBody.safeParse({ ...valid, sections: [{ name: 'Big', rows }] }).success).toBe(
      false,
    );
  });
});
