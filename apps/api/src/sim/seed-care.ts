// Demo data for driver food along the corridors, hygiene reviews, service plans, inspections and job cards. Idempotent.
// Outlets and FSSAI numbers are fictitious demo values.

import { INSPECTION_ITEMS, PLACES, SERVICE_ITEMS, haversineKm, placeByCode, type Cuisine, type MenuAttrs } from '@fleetmatch/shared';
import { S } from '../platform/services.ts';

type Row = Record<string, any>;
const hash = (s: string) => { let h = 2166136261; for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0; return h; };
type Item = [string, number, MenuAttrs];
const B = 'BREAKFAST' as const;
const L = 'LUNCH' as const;
const D = 'DINNER' as const;
const S_ = 'SNACK' as const;

// [place, name, corridor, dLat, dLon, amenities, eatRight, menu]
const OUTLETS: Array<[string, string, string, number, number, string[], boolean, Item[]]> = [
  ['VLR', 'Saravana Highway Bhavan', 'NH48', 0.03, -0.05, ['VEG', 'TRUCK_PARKING', 'CLEAN_TOILETS', '24x7'], true, [['Mini meals (rice, sambar, rasam, poriyal)', 110, { diet: 'VEG', cuisine: 'SOUTH_INDIAN', spice: 1, meal: [L, D], healthy: ['LOW_OIL'] }], ['Idli (3) with sambar', 50, { diet: 'VEG', cuisine: 'SOUTH_INDIAN', spice: 1, meal: [B], healthy: ['LOW_OIL', 'DIABETIC'] }], ['Pongal & vada', 70, { diet: 'VEG', cuisine: 'SOUTH_INDIAN', spice: 1, meal: [B] }], ['Filter coffee', 20, { diet: 'VEG', cuisine: 'SOUTH_INDIAN', meal: [S_] }]]],
  ['VLR', 'Ambur Star Biryani Point', 'NH48', -0.04, 0.06, ['NON_VEG', 'TRUCK_PARKING', '24x7'], false, [['Ambur mutton biryani', 220, { diet: 'NON_VEG', cuisine: 'SOUTH_INDIAN', spice: 2, meal: [L, D], healthy: ['HIGH_PROTEIN'] }], ['Chicken biryani', 170, { diet: 'NON_VEG', cuisine: 'SOUTH_INDIAN', spice: 2, meal: [L, D], healthy: ['HIGH_PROTEIN'] }], ['Egg biryani', 120, { diet: 'EGG', cuisine: 'SOUTH_INDIAN', spice: 2, meal: [L, D] }], ['Tea', 12, { diet: 'VEG', meal: [S_] }]]],
  ['ATP', 'Andhra Bhojanalu Highway Mess', 'NH44', 0.05, 0.02, ['VEG', 'NON_VEG', 'TRUCK_PARKING', 'SHOWERS', '24x7'], true, [['Andhra meals (unlimited rice, pappu, sambar)', 130, { diet: 'VEG', cuisine: 'ANDHRA', spice: 3, meal: [L, D] }], ['Gongura chicken & rice', 180, { diet: 'NON_VEG', cuisine: 'ANDHRA', spice: 3, meal: [L, D], healthy: ['HIGH_PROTEIN'] }], ['Pesarattu', 60, { diet: 'VEG', cuisine: 'ANDHRA', spice: 1, meal: [B], healthy: ['DIABETIC', 'HIGH_PROTEIN'] }], ['Curd rice', 60, { diet: 'VEG', cuisine: 'SOUTH_INDIAN', spice: 0, meal: [L, D], healthy: ['LOW_OIL'] }]]],
  ['KNL', 'Hotel Rayalaseema Truckers Inn', 'NH44', -0.03, 0.04, ['NON_VEG', 'TRUCK_PARKING', '24x7'], false, [['Ragi sangati & natukodi curry', 190, { diet: 'NON_VEG', cuisine: 'ANDHRA', spice: 3, meal: [L, D], healthy: ['HIGH_PROTEIN'] }], ['Veg thali', 110, { diet: 'VEG', cuisine: 'ANDHRA', spice: 2, meal: [L, D] }], ['Upma', 40, { diet: 'VEG', cuisine: 'SOUTH_INDIAN', spice: 1, meal: [B], healthy: ['LOW_OIL'] }]]],
  ['TMK', 'Kamat Upachar Highway', 'NH48', 0.04, -0.03, ['VEG', 'TRUCK_PARKING', 'CLEAN_TOILETS'], true, [['North Karnataka meals (jolada rotti)', 120, { diet: 'VEG', cuisine: 'SOUTH_INDIAN', spice: 2, meal: [L, D], healthy: ['DIABETIC'] }], ['Masala dosa', 70, { diet: 'VEG', cuisine: 'SOUTH_INDIAN', spice: 1, meal: [B] }], ['Bisi bele bath', 70, { diet: 'VEG', cuisine: 'SOUTH_INDIAN', spice: 2, meal: [L, D] }]]],
  ['HBL', 'Shiv Sagar Dhaba', 'NH48', -0.05, 0.03, ['VEG', 'NON_VEG', 'TRUCK_PARKING', '24x7', 'SHOWERS'], false, [['Punjabi thali', 150, { diet: 'VEG', cuisine: 'PUNJABI', spice: 2, meal: [L, D] }], ['Butter chicken & roti', 210, { diet: 'NON_VEG', cuisine: 'PUNJABI', spice: 1, meal: [L, D], healthy: ['HIGH_PROTEIN'] }], ['Aloo paratha with curd', 70, { diet: 'VEG', cuisine: 'PUNJABI', spice: 1, meal: [B] }], ['Jowar roti & palya', 90, { diet: 'VEG', cuisine: 'SOUTH_INDIAN', spice: 1, meal: [L, D], healthy: ['DIABETIC', 'LOW_OIL'] }]]],
  ['KLH', 'Hotel Tambda Pandhra Rassa', 'NH48', 0.03, 0.04, ['NON_VEG', 'TRUCK_PARKING'], false, [['Kolhapuri mutton thali', 240, { diet: 'NON_VEG', cuisine: 'MAHARASHTRIAN', spice: 3, meal: [L, D], healthy: ['HIGH_PROTEIN'] }], ['Misal pav', 70, { diet: 'VEG', cuisine: 'MAHARASHTRIAN', spice: 3, meal: [B, S_] }], ['Pithla bhakri', 80, { diet: 'VEG', cuisine: 'MAHARASHTRIAN', spice: 2, meal: [L, D], healthy: ['DIABETIC'] }]]],
  ['NSK', 'Sai Krupa Truck Stop', 'NH160', -0.04, -0.04, ['VEG', 'TRUCK_PARKING', 'CLEAN_TOILETS', '24x7'], true, [['Maharashtrian thali', 120, { diet: 'VEG', cuisine: 'MAHARASHTRIAN', spice: 2, meal: [L, D] }], ['Poha', 35, { diet: 'VEG', cuisine: 'MAHARASHTRIAN', spice: 1, meal: [B], healthy: ['LOW_OIL'] }], ['Sabudana khichdi (fasting)', 60, { diet: 'JAIN', cuisine: 'MAHARASHTRIAN', spice: 0, meal: [B, L] }]]],
  ['VAP', 'Hotel Kathiyawadi Rasoi', 'NH48', 0.03, 0.02, ['VEG', 'TRUCK_PARKING', '24x7'], true, [['Kathiyawadi thali', 150, { diet: 'VEG', cuisine: 'GUJARATI', spice: 2, meal: [L, D] }], ['Jain thali (no onion-garlic)', 160, { diet: 'JAIN', cuisine: 'GUJARATI', spice: 1, meal: [L, D] }], ['Thepla & chai', 50, { diet: 'VEG', cuisine: 'GUJARATI', spice: 1, meal: [B] }]]],
  ['AJM', 'Rajputana Highway Dhaba', 'NH48', 0.04, -0.05, ['VEG', 'TRUCK_PARKING', 'SHOWERS', '24x7'], false, [['Dal baati churma', 140, { diet: 'VEG', cuisine: 'RAJASTHANI', spice: 2, meal: [L, D] }], ['Gatte ki sabzi & roti', 110, { diet: 'VEG', cuisine: 'RAJASTHANI', spice: 2, meal: [L, D] }], ['Pyaaz kachori', 30, { diet: 'VEG', cuisine: 'RAJASTHANI', spice: 2, meal: [B, S_] }]]],
  ['PNP', 'Haveli Truckers Dhaba', 'NH44', -0.03, 0.05, ['VEG', 'NON_VEG', 'TRUCK_PARKING', 'SHOWERS', 'CLEAN_TOILETS', '24x7'], true, [['Sarson da saag & makki roti', 150, { diet: 'VEG', cuisine: 'PUNJABI', spice: 1, meal: [L, D], healthy: ['DIABETIC'] }], ['Dal makhani & tandoori roti', 130, { diet: 'VEG', cuisine: 'PUNJABI', spice: 1, meal: [L, D] }], ['Chicken curry & rice', 200, { diet: 'NON_VEG', cuisine: 'PUNJABI', spice: 2, meal: [L, D], healthy: ['HIGH_PROTEIN'] }], ['Paneer paratha & lassi', 110, { diet: 'VEG', cuisine: 'PUNJABI', spice: 1, meal: [B], healthy: ['HIGH_PROTEIN'] }]]],
  ['AMB', 'Pahalwan Vaishno Dhaba', 'NH44', 0.02, -0.04, ['VEG', 'TRUCK_PARKING', '24x7'], false, [['Rajma chawal', 100, { diet: 'VEG', cuisine: 'NORTH_INDIAN', spice: 1, meal: [L, D], healthy: ['HIGH_PROTEIN'] }], ['Chole bhature', 90, { diet: 'VEG', cuisine: 'PUNJABI', spice: 2, meal: [B, L] }]]],
  ['AGR', 'Yamuna Expressway Food Court', 'Yamuna Expressway', 0.05, 0.05, ['VEG', 'NON_VEG', 'TRUCK_PARKING', 'CLEAN_TOILETS', '24x7'], true, [['Veg thali', 120, { diet: 'VEG', cuisine: 'NORTH_INDIAN', spice: 1, meal: [L, D] }], ['Bedai & aloo sabzi', 50, { diet: 'VEG', cuisine: 'NORTH_INDIAN', spice: 2, meal: [B] }], ['Egg curry & roti', 110, { diet: 'EGG', cuisine: 'NORTH_INDIAN', spice: 2, meal: [L, D], healthy: ['HIGH_PROTEIN'] }]]],
  ['GWL', 'Chambal Highway Bhojnalaya', 'NH44', -0.04, 0.03, ['VEG', 'TRUCK_PARKING'], false, [['Dal-bati & khichdi', 100, { diet: 'VEG', cuisine: 'NORTH_INDIAN', spice: 1, meal: [L, D], healthy: ['LOW_OIL'] }], ['Poha jalebi', 40, { diet: 'VEG', cuisine: 'NORTH_INDIAN', spice: 1, meal: [B] }]]],
  ['VNS', 'Bihari Litti Corner NH19', 'NH19', 0.04, 0.04, ['VEG', 'NON_VEG', 'TRUCK_PARKING', '24x7'], false, [['Litti chokha', 70, { diet: 'VEG', cuisine: 'BIHARI', spice: 2, meal: [L, D, S_], healthy: ['LOW_OIL'] }], ['Champaran mutton & rice', 230, { diet: 'NON_VEG', cuisine: 'BIHARI', spice: 2, meal: [L, D], healthy: ['HIGH_PROTEIN'] }], ['Sattu paratha', 60, { diet: 'VEG', cuisine: 'BIHARI', spice: 1, meal: [B], healthy: ['HIGH_PROTEIN', 'DIABETIC'] }]]],
  ['ASN', 'Maa Tara Line Hotel', 'NH19', -0.03, 0.03, ['NON_VEG', 'TRUCK_PARKING', '24x7'], false, [['Fish curry & rice', 150, { diet: 'NON_VEG', cuisine: 'BENGALI', spice: 2, meal: [L, D], healthy: ['HIGH_PROTEIN'] }], ['Egg tadka & roti', 100, { diet: 'EGG', cuisine: 'BENGALI', spice: 2, meal: [L, D] }], ['Luchi alur dom', 60, { diet: 'VEG', cuisine: 'BENGALI', spice: 1, meal: [B] }]]],
  ['BBI', 'Odia Highway Bhojana', 'NH16', 0.05, -0.03, ['VEG', 'NON_VEG', 'TRUCK_PARKING'], false, [['Dalma & rice', 90, { diet: 'VEG', cuisine: 'ODIA', spice: 1, meal: [L, D], healthy: ['LOW_OIL', 'DIABETIC'] }], ['Pakhala with fried fish', 140, { diet: 'NON_VEG', cuisine: 'ODIA', spice: 1, meal: [L] }]]],
  ['NLR', 'Nellore Chepala Pulusu Hotel', 'NH16', 0.03, 0.04, ['NON_VEG', 'VEG', 'TRUCK_PARKING', '24x7'], false, [['Fish pulusu meals', 170, { diet: 'NON_VEG', cuisine: 'ANDHRA', spice: 3, meal: [L, D], healthy: ['HIGH_PROTEIN'] }], ['Andhra veg meals', 110, { diet: 'VEG', cuisine: 'ANDHRA', spice: 3, meal: [L, D] }], ['Idli & karam podi', 45, { diet: 'VEG', cuisine: 'SOUTH_INDIAN', spice: 2, meal: [B] }]]],
  ['PGT', 'Kerala Thattukada NH544', 'NH544', -0.03, -0.03, ['NON_VEG', 'VEG', 'TRUCK_PARKING', '24x7'], false, [['Kerala meals (matta rice)', 120, { diet: 'VEG', cuisine: 'KERALA', spice: 1, meal: [L, D], healthy: ['DIABETIC'] }], ['Porotta & beef fry', 160, { diet: 'NON_VEG', cuisine: 'KERALA', spice: 2, meal: [D] }], ['Appam & egg curry', 90, { diet: 'EGG', cuisine: 'KERALA', spice: 1, meal: [B, D] }]]],
  ['IDR', 'Malwa Truck Point', 'NH52', 0.04, 0.03, ['VEG', 'TRUCK_PARKING', 'SHOWERS', '24x7'], true, [['Dal bafla', 120, { diet: 'VEG', cuisine: 'NORTH_INDIAN', spice: 2, meal: [L, D] }], ['Indori poha', 35, { diet: 'VEG', cuisine: 'NORTH_INDIAN', spice: 1, meal: [B], healthy: ['LOW_OIL'] }], ['Jain thali', 140, { diet: 'JAIN', cuisine: 'GUJARATI', spice: 1, meal: [L, D] }]]],
];

// Tags for the menus seeded earlier.
const EXISTING_TAGS: Record<string, MenuAttrs> = {
  'Veg thali': { diet: 'VEG', cuisine: 'NORTH_INDIAN', spice: 1, meal: [L, D] },
  'Chicken biryani': { diet: 'NON_VEG', cuisine: 'SOUTH_INDIAN', spice: 2, meal: [L, D], healthy: ['HIGH_PROTEIN'] },
  'Parotta & kurma': { diet: 'VEG', cuisine: 'SOUTH_INDIAN', spice: 2, meal: [D] },
  'Masala tea': { diet: 'VEG', meal: [S_] },
  'Drinking water 1 L': { diet: 'JAIN', meal: [S_] },
  'South Indian meals': { diet: 'VEG', cuisine: 'SOUTH_INDIAN', spice: 1, meal: [L, D], healthy: ['LOW_OIL'] },
  'Idli vada (4 pcs)': { diet: 'VEG', cuisine: 'SOUTH_INDIAN', spice: 1, meal: [B] },
  'Filter coffee': { diet: 'VEG', cuisine: 'SOUTH_INDIAN', meal: [S_] },
  'Dal makhani & roti': { diet: 'VEG', cuisine: 'PUNJABI', spice: 1, meal: [L, D] },
  'Egg curry & rice': { diet: 'EGG', cuisine: 'NORTH_INDIAN', spice: 2, meal: [L, D], healthy: ['HIGH_PROTEIN'] },
  Lassi: { diet: 'VEG', cuisine: 'PUNJABI', meal: [S_] },
  'Gujarati thali': { diet: 'VEG', cuisine: 'GUJARATI', spice: 1, meal: [L, D] },
  Poha: { diet: 'VEG', cuisine: 'GUJARATI', spice: 1, meal: [B], healthy: ['LOW_OIL'] },
  Chai: { diet: 'VEG', meal: [S_] },
  'Daily lunch tiffin': { diet: 'VEG', cuisine: 'SOUTH_INDIAN', spice: 1, meal: [L], healthy: ['LOW_OIL', 'DIABETIC'] },
  'Weekly fleet meal plan (14 meals)': { diet: 'VEG', cuisine: 'SOUTH_INDIAN', meal: [L, D] },
};


// Regional menus for the generic outlets placed at every other town on the network.
const REGION: Array<[string[], Cuisine, Item[]]> = [
  [['TN', 'PY', 'KA'], 'SOUTH_INDIAN', [['Meals (rice, sambar, rasam, kootu)', 100, { diet: 'VEG', spice: 1, meal: [L, D], healthy: ['LOW_OIL'] }], ['Chicken Chettinad & parotta', 170, { diet: 'NON_VEG', spice: 3, meal: [L, D], healthy: ['HIGH_PROTEIN'] }], ['Idli, dosa or pongal', 50, { diet: 'VEG', spice: 1, meal: [B], healthy: ['DIABETIC'] }], ['Egg dosa', 60, { diet: 'EGG', spice: 1, meal: [B, D] }]]],
  [['KL'], 'KERALA', [['Kerala meals', 110, { diet: 'VEG', spice: 1, meal: [L, D] }], ['Fish curry meals', 160, { diet: 'NON_VEG', spice: 2, meal: [L, D], healthy: ['HIGH_PROTEIN'] }], ['Puttu & kadala', 60, { diet: 'VEG', spice: 1, meal: [B], healthy: ['DIABETIC'] }]]],
  [['AP', 'TG'], 'ANDHRA', [['Andhra meals', 120, { diet: 'VEG', spice: 3, meal: [L, D] }], ['Chicken fry & rice', 170, { diet: 'NON_VEG', spice: 3, meal: [L, D], healthy: ['HIGH_PROTEIN'] }], ['Pesarattu upma', 60, { diet: 'VEG', spice: 1, meal: [B], healthy: ['DIABETIC'] }], ['Curd rice', 60, { diet: 'VEG', spice: 0, meal: [L, D], healthy: ['LOW_OIL'] }]]],
  [['MH', 'GA'], 'MAHARASHTRIAN', [['Maharashtrian thali', 120, { diet: 'VEG', spice: 2, meal: [L, D] }], ['Chicken rassa & bhakri', 170, { diet: 'NON_VEG', spice: 3, meal: [L, D], healthy: ['HIGH_PROTEIN'] }], ['Poha or upma', 35, { diet: 'VEG', spice: 1, meal: [B], healthy: ['LOW_OIL'] }]]],
  [['GJ', 'DN', 'DD'], 'GUJARATI', [['Gujarati thali', 130, { diet: 'VEG', spice: 1, meal: [L, D] }], ['Jain thali', 140, { diet: 'JAIN', spice: 1, meal: [L, D] }], ['Thepla & chai', 45, { diet: 'VEG', spice: 1, meal: [B] }]]],
  [['RJ'], 'RAJASTHANI', [['Dal baati churma', 130, { diet: 'VEG', spice: 2, meal: [L, D] }], ['Laal maas & roti', 220, { diet: 'NON_VEG', spice: 3, meal: [L, D], healthy: ['HIGH_PROTEIN'] }], ['Kachori & chai', 35, { diet: 'VEG', spice: 2, meal: [B] }]]],
  [['PB', 'HR', 'CH', 'DL', 'JK', 'HP', 'UK'], 'PUNJABI', [['Dal makhani & tandoori roti', 130, { diet: 'VEG', spice: 1, meal: [L, D] }], ['Chicken curry & rice', 190, { diet: 'NON_VEG', spice: 2, meal: [L, D], healthy: ['HIGH_PROTEIN'] }], ['Paratha & curd', 70, { diet: 'VEG', spice: 1, meal: [B] }], ['Rajma chawal', 100, { diet: 'VEG', spice: 1, meal: [L, D], healthy: ['HIGH_PROTEIN'] }]]],
  [['UP', 'MP', 'CG'], 'NORTH_INDIAN', [['Veg thali', 110, { diet: 'VEG', spice: 1, meal: [L, D] }], ['Egg curry & roti', 100, { diet: 'EGG', spice: 2, meal: [L, D], healthy: ['HIGH_PROTEIN'] }], ['Chicken curry & roti', 170, { diet: 'NON_VEG', spice: 2, meal: [L, D] }], ['Poha jalebi', 40, { diet: 'VEG', spice: 1, meal: [B] }]]],
  [['BR', 'JH'], 'BIHARI', [['Litti chokha', 70, { diet: 'VEG', spice: 2, meal: [L, D, S_], healthy: ['LOW_OIL'] }], ['Mutton & rice', 220, { diet: 'NON_VEG', spice: 2, meal: [L, D], healthy: ['HIGH_PROTEIN'] }], ['Sattu paratha', 55, { diet: 'VEG', spice: 1, meal: [B], healthy: ['DIABETIC'] }]]],
  [['WB', 'AS', 'TR', 'ML'], 'BENGALI', [['Fish curry & rice', 150, { diet: 'NON_VEG', spice: 2, meal: [L, D], healthy: ['HIGH_PROTEIN'] }], ['Veg thali (dal, bhaja, sabzi)', 100, { diet: 'VEG', spice: 1, meal: [L, D] }], ['Egg roll', 60, { diet: 'EGG', spice: 1, meal: [B, S_] }]]],
  [['OD'], 'ODIA', [['Dalma & rice', 90, { diet: 'VEG', spice: 1, meal: [L, D], healthy: ['DIABETIC'] }], ['Fish besara & rice', 150, { diet: 'NON_VEG', spice: 2, meal: [L, D] }], ['Chuda santula', 40, { diet: 'VEG', spice: 0, meal: [B] }]]],
];
const NAMES = ['Annapurna', 'Sagar', 'Highway Star', 'Kisan', 'Apna', 'Sangam', 'Truckers Point', 'Janata'];

export async function seedCare(): Promise<{ seeded: boolean }> {
  const done = await S.db.query(`SELECT 1 FROM care.food_profiles LIMIT 1`);
  if (done.length) return { seeded: false };
  await S.db.system(async (sql) => {
    const partner = await sql.maybe<{ id: string }>(`SELECT id FROM core.orgs WHERE name = 'Highway Dhaba Collective'`);
    if (!partner) return;
    for (const o of await sql.query<Row>(`SELECT id, name FROM market.offerings`)) {
      const tag = EXISTING_TAGS[o.name];
      if (tag) await sql.query(`UPDATE market.offerings SET attributes = attributes || $2::jsonb WHERE id = $1`, [o.id, JSON.stringify(tag)]);
    }
    for (const [place, name, corridor, dLat, dLon, amenities, eatRight, menu] of OUTLETS) {
      const p = placeByCode(place);
      if (!p) continue;
      const h = hash(name);
      const sp = await sql.one<{ id: string }>(
        `INSERT INTO market.service_points (org_id, category, name, description, lat, lon, place_code, address, corridor, open_24x7, amenities, price_from_minor, rating_avg, rating_count, verified, verification_tier, attributes)
         VALUES ($1, 'FOOD', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'E3', $15) RETURNING id`,
        [partner.id, name, `${name} on ${corridor} near ${p.name}. Truck parking on site.`, p.lat + dLat, p.lon + dLon, place, `${corridor}, near ${p.name}, ${p.state}`, corridor, amenities.includes('24x7'), amenities, Math.min(...menu.map((m) => m[1])) * 100, (3.8 + (h % 12) / 10).toFixed(2), 20 + (h % 400), h % 4 !== 0,
          JSON.stringify({ fssaiLicence: `DEMO-${String(10_000_000_000_000 + (h % 89_999_999_999_999)).slice(0, 14)}`, eatRight })],
      );
      for (const [i, [iname, price, attrs]] of menu.entries()) {
        await sql.query(`INSERT INTO market.offerings (org_id, service_point_id, name, unit, price_minor, gst_rate_bps, sort, attributes) VALUES ($1, $2, $3, 'PLATE', $4, 500, $5, $6)`, [partner.id, sp.id, iname, price * 100, i, JSON.stringify(attrs)]);
      }
    }

    // Every other town on the network gets one regional outlet so each legal break has a meal option.
    const existing = await sql.query<Row>(`SELECT lat, lon FROM market.service_points WHERE category = 'FOOD'`);
    for (const p of PLACES) {
      if (existing.some((e) => haversineKm(p, { lat: Number(e.lat), lon: Number(e.lon) }) < 25)) continue;
      const reg = REGION.find((r) => r[0].includes(p.state));
      if (!reg) continue;
      const h = hash(p.code);
      const name = `${NAMES[h % NAMES.length]} ${reg[1] === 'PUNJABI' ? 'Dhaba' : reg[1] === 'SOUTH_INDIAN' || reg[1] === 'KERALA' ? 'Mess' : 'Bhojanalaya'} · ${p.name}`;
      const amen = ['TRUCK_PARKING', ...(h % 2 ? ['24x7'] : []), ...(h % 3 ? ['CLEAN_TOILETS'] : []), ...(h % 5 === 0 ? ['SHOWERS'] : [])];
      const lat = p.lat + ((h % 9) - 4) / 100;
      const lon = p.lon + (((h >>> 4) % 9) - 4) / 100;
      const sp = await sql.one<{ id: string }>(
        `INSERT INTO market.service_points (org_id, category, name, description, lat, lon, place_code, address, open_24x7, amenities, price_from_minor, rating_avg, rating_count, verified, verification_tier, attributes)
         VALUES ($1, 'FOOD', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'E2', $14) RETURNING id`,
        [partner.id, name, `Highway food near ${p.name}.`, lat, lon, p.code, `Near ${p.name}, ${p.state}`, amen.includes('24x7'), amen, Math.min(...reg[2].map((m) => m[1])) * 100, (3.6 + (h % 13) / 10).toFixed(2), 5 + (h % 200), h % 3 !== 0, JSON.stringify({ fssaiLicence: `DEMO-${String(20_000_000_000_000 + (h % 79_999_999_999_999)).slice(0, 14)}`, eatRight: h % 7 === 0 })],
      );
      existing.push({ lat, lon });
      for (const [i, [iname, price, attrs]] of reg[2].entries()) {
        await sql.query(`INSERT INTO market.offerings (org_id, service_point_id, name, unit, price_minor, gst_rate_bps, sort, attributes) VALUES ($1, $2, $3, 'PLATE', $4, 500, $5, $6)`, [partner.id, sp.id, iname, price * 100, i, JSON.stringify({ ...attrs, cuisine: reg[1] })]);
      }
    }

    // Hygiene reviews from past food orders: mostly good, one outlet with stomach complaints.
    const nmk = await sql.maybe<{ id: string }>(`SELECT id FROM core.orgs WHERE name = 'Namakkal Roadways'`);
    const drivers = nmk ? await sql.query<Row>(`SELECT id FROM fleet.drivers WHERE org_id = $1 ORDER BY name`, [nmk.id]) : [];
    const points = await sql.query<Row>(`SELECT id, name, org_id FROM market.service_points WHERE category = 'FOOD' AND status = 'ACTIVE'`);
    if (nmk && drivers.length) {
      let k = 0;
      for (const sp of points) {
        const off = await sql.maybe<Row>(`SELECT id, price_minor FROM market.offerings WHERE service_point_id = $1 ORDER BY sort LIMIT 1`, [sp.id]);
        if (!off) continue;
        const bad = sp.name.startsWith('Hotel Rayalaseema');
        const n = 3 + (hash(sp.id) % 4);
        for (let i = 0; i < n; i++) {
          const d = drivers[(k++) % drivers.length]!;
          const at = new Date(Date.now() - (2 + ((hash(sp.id + i) >>> 4) % 40)) * 86_400_000).toISOString();
          const o = await sql.one<{ id: string }>(
            `INSERT INTO market.orders (ref, category, mode, service_point_id, partner_org_id, buyer_org_id, driver_id, status, subtotal_minor, gst_minor, total_minor, commission_minor, payment_method, created_at)
             VALUES ($1, 'FOOD', 'ORDER', $2, $3, $4, $5, 'COMPLETED', $6, 0, $6, 0, 'FLEET_ACCOUNT', $7) RETURNING id`,
            [`ORD-H${String(k).padStart(5, '0')}`, sp.id, sp.org_id, nmk.id, d.id, off.price_minor, at],
          );
          const r = hash(o.id);
          await sql.query(
            `INSERT INTO care.hygiene_reviews (org_id, order_id, service_point_id, driver_id, food_fresh, water_safe, toilet_clean, felt_unwell, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [nmk.id, o.id, sp.id, d.id, bad ? r % 3 === 0 : r % 7 !== 0, bad ? false : r % 5 !== 0, bad ? r % 2 === 0 : r % 4 !== 0, bad && i < 2, bad ? new Date(Date.now() - (3 + i) * 86_400_000).toISOString() : at],
          );
        }
      }
      // Food preferences: the first driver is from Tamil Nadu and prefers home food, low spice.
      await sql.query(`INSERT INTO care.food_profiles (driver_id, org_id, diet, cuisines, health) VALUES ($1, $2, 'NON_VEG', '{SOUTH_INDIAN}', '{LOW_SPICE}') ON CONFLICT DO NOTHING`, [drivers[0]!.id, nmk.id]);
      if (drivers[1]) await sql.query(`INSERT INTO care.food_profiles (driver_id, org_id, diet, cuisines, health) VALUES ($1, $2, 'VEG', '{PUNJABI,NORTH_INDIAN}', '{DIABETIC}') ON CONFLICT DO NOTHING`, [drivers[1].id, nmk.id]);

      // Service plans with history, a few items overdue, and job cards from walk-around checks.
      const vehicles = await sql.query<Row>(`SELECT id, odometer_km, registration_no FROM fleet.vehicles WHERE org_id = $1 ORDER BY registration_no`, [nmk.id]);
      for (const [vi, v] of vehicles.entries()) {
        const odo = Number(v.odometer_km);
        for (const it of SERVICE_ITEMS) {
          const h = hash(v.id + it.code);
          const frac = it.code === 'BRAKES' && vi === 1 ? 1.15 : it.code === 'GREASING' && vi % 3 === 0 ? 1.1 : ((h % 90) + 5) / 100;
          const kmAgo = it.everyKm ? Math.round(it.everyKm * frac) : 0;
          const daysAgo = it.everyDays ? Math.round(it.everyDays * (it.everyKm ? Math.min(frac, 0.9) : ((h >>> 3) % 85 + 5) / 100)) : 0;
          await sql.query(
            `INSERT INTO fleet.service_plans (org_id, vehicle_id, item, label, every_km, every_days, critical, last_done_km, last_done_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, current_date - $9::int) ON CONFLICT DO NOTHING`,
            [nmk.id, v.id, it.code, it.label, it.everyKm, it.everyDays, it.critical, Math.max(0, odo - kmAgo), daysAgo],
          );
        }
        const d = drivers[vi % drivers.length]!;
        const items = INSPECTION_ITEMS.map((i) => ({ code: i.code, ok: !(vi === 2 && i.code === 'LIGHTS') && !(vi === 4 && i.code === 'HORN_WIPERS') }));
        const defects = items.filter((i) => !i.ok);
        const ins = await sql.one<{ id: string }>(
          `INSERT INTO fleet.inspections (org_id, vehicle_id, driver_id, kind, items, defects, critical_defects, odometer_km, created_at) VALUES ($1, $2, $3, 'PRE_TRIP', $4, $5, $6, $7, now() - ($8::int * interval '1 hour')) RETURNING id`,
          [nmk.id, v.id, d.id, JSON.stringify(items), defects.length, defects.filter((x) => x.code === 'LIGHTS').length, odo, 3 + vi * 7],
        );
        for (const x of defects) {
          const item = INSPECTION_ITEMS.find((i) => i.code === x.code)!;
          await sql.query(`INSERT INTO fleet.job_cards (org_id, vehicle_id, source, title, critical, inspection_id) VALUES ($1, $2, 'INSPECTION', $3, $4, $5)`, [nmk.id, v.id, item.en, item.critical, ins.id]);
        }
      }
      // A spread of driving habits so the scorecards differ: some over-speeding and sudden stops on a few drivers' trips.
      for (const [i, d] of drivers.entries()) {
        if (i % 3 === 0) continue;
        await sql.query(
          `UPDATE exec.telemetry SET speed_kmh = 84 + (extract(epoch FROM recorded_at)::bigint % 13) WHERE trip_id IN (SELECT id FROM exec.trips WHERE driver_id = $1) AND speed_kmh > 40 AND extract(epoch FROM recorded_at)::bigint % $2 = 0`,
          [d.id, i % 2 ? 7 : 17],
        );
      }
      if (vehicles[0]) await sql.query(`INSERT INTO fleet.job_cards (org_id, vehicle_id, source, title, critical, status, cost_minor, vendor, closed_at) VALUES ($1, $2, 'MANUAL', 'Clutch plate replaced', false, 'DONE', 1850000, 'Sri Murugan Auto Works, Namakkal', now() - interval '6 days')`, [nmk.id, vehicles[0].id]);
    }
    S.log?.info({ outlets: OUTLETS.length }, 'care seed complete');
  });
  return { seeded: true };
}
