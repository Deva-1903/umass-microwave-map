// Starting pins for demo mode (no shared database connected).
// The live database gets the same rows from supabase/schema.sql.
window.MW_SEEDS = [
  {
    building: 'Campus Center',
    floor: '',
    spot: 'Outside Harvest Market, in Blue Wall',
    qty: 'one',
    notes: '',
    lat: 42.39174,
    lng: -72.52701,
  },
  {
    building: 'South College',
    floor: '',
    spot: 'Somewhere inside (exact spot not recorded yet)',
    qty: 'few',
    notes: 'A few microwaves in this building.',
    lat: 42.38956,
    lng: -72.52939,
  },
  {
    building: 'Computer Science Laboratories',
    floor: '',
    spot: 'Somewhere inside (exact spot not recorded yet)',
    qty: 'few',
    notes: 'A few microwaves in the CSL building.',
    lat: 42.3954,
    lng: -72.53042,
  },
  {
    building: 'Bartlett Hall',
    floor: '1st floor',
    spot: 'Room 105, Off Campus Student Center',
    qty: 'one',
    notes: 'Fridge here too. Listed on the Dean of Students Off Campus Student Life page.',
    lat: 42.38798,
    lng: -72.52854,
  },
];
