// Geography helpers and the built-in catalogue of Indian freight hubs.
// Coordinates are approximate city centroids (WGS84) used for quoting, matching and demos;
// production deployments plug a real router (Mappls/Valhalla/OSRM) behind the MapsRouting port.

export interface LatLon {
  lat: number;
  lon: number;
}

export interface Place extends LatLon {
  code: string;
  name: string;
  state: string;
  region: Region;
  kind: 'METRO' | 'HUB' | 'PORT' | 'INDUSTRIAL';
}

export type Region = 'NORTH' | 'WEST' | 'SOUTH' | 'EAST' | 'CENTRAL' | 'NORTHEAST';

const R_EARTH_KM = 6371.0088;
const rad = (d: number) => (d * Math.PI) / 180;

export function haversineKm(a: LatLon, b: LatLon): number {
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R_EARTH_KM * Math.asin(Math.min(1, Math.sqrt(s)));
}

// Indian highway network detour factor over great-circle distance (calibrated on
// Chennai–Bengaluru 1.19, Delhi–Mumbai 1.23, Chennai–Kolkata 1.23).
export const ROAD_FACTOR = 1.22;

export function roadKm(a: LatLon, b: LatLon): number {
  const d = haversineKm(a, b);
  // Short urban hops wind more than long highway runs.
  const factor = d < 40 ? 1.4 : d < 150 ? 1.3 : ROAD_FACTOR;
  return Math.max(1, Math.round(d * factor));
}

export function bearingDeg(a: LatLon, b: LatLon): number {
  const y = Math.sin(rad(b.lon - a.lon)) * Math.cos(rad(b.lat));
  const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lon - a.lon));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

export function interpolate(a: LatLon, b: LatLon, t: number): LatLon {
  return { lat: a.lat + (b.lat - a.lat) * t, lon: a.lon + (b.lon - a.lon) * t };
}

// Distance from point p to the segment a-b, in km (equirectangular approximation, fine for corridor checks).
export function distanceToSegmentKm(p: LatLon, a: LatLon, b: LatLon): number {
  const kx = 111.32 * Math.cos(rad((a.lat + b.lat) / 2));
  const ky = 110.57;
  const ax = a.lon * kx, ay = a.lat * ky, bx = b.lon * kx, by = b.lat * ky, px = p.lon * kx, py = p.lat * ky;
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
  const cx = ax + t * dx, cy = ay + t * dy;
  return Math.hypot(px - cx, py - cy);
}

type Row = [code: string, name: string, state: string, region: Region, kind: Place['kind'], lat: number, lon: number];

const ROWS: Row[] = [
  ['MUM', 'Mumbai', 'MH', 'WEST', 'METRO', 19.076, 72.8777],
  ['NVM', 'Navi Mumbai', 'MH', 'WEST', 'HUB', 19.033, 73.0297],
  ['JNP', 'JNPT Nhava Sheva', 'MH', 'WEST', 'PORT', 18.949, 72.9512],
  ['BHW', 'Bhiwandi', 'MH', 'WEST', 'HUB', 19.2813, 73.0483],
  ['PNQ', 'Pune', 'MH', 'WEST', 'METRO', 18.5204, 73.8567],
  ['CHK', 'Chakan', 'MH', 'WEST', 'INDUSTRIAL', 18.7606, 73.8636],
  ['NSK', 'Nashik', 'MH', 'WEST', 'HUB', 19.9975, 73.7898],
  ['AUR', 'Chhatrapati Sambhajinagar', 'MH', 'WEST', 'INDUSTRIAL', 19.8762, 75.3433],
  ['NAG', 'Nagpur', 'MH', 'CENTRAL', 'HUB', 21.1458, 79.0882],
  ['KLH', 'Kolhapur', 'MH', 'WEST', 'HUB', 16.705, 74.2433],
  ['SLP', 'Solapur', 'MH', 'WEST', 'HUB', 17.6599, 75.9064],
  ['DEL', 'Delhi', 'DL', 'NORTH', 'METRO', 28.6139, 77.209],
  ['GGN', 'Gurugram', 'HR', 'NORTH', 'METRO', 28.4595, 77.0266],
  ['MNS', 'Manesar', 'HR', 'NORTH', 'INDUSTRIAL', 28.3515, 76.9428],
  ['FBD', 'Faridabad', 'HR', 'NORTH', 'INDUSTRIAL', 28.4089, 77.3178],
  ['NOI', 'Noida', 'UP', 'NORTH', 'INDUSTRIAL', 28.5355, 77.391],
  ['GZB', 'Ghaziabad', 'UP', 'NORTH', 'INDUSTRIAL', 28.6692, 77.4538],
  ['SNP', 'Sonipat', 'HR', 'NORTH', 'INDUSTRIAL', 28.9931, 77.0151],
  ['PNP', 'Panipat', 'HR', 'NORTH', 'INDUSTRIAL', 29.3909, 76.9635],
  ['AMB', 'Ambala', 'HR', 'NORTH', 'HUB', 30.3782, 76.7767],
  ['IXC', 'Chandigarh', 'CH', 'NORTH', 'METRO', 30.7333, 76.7794],
  ['LDH', 'Ludhiana', 'PB', 'NORTH', 'INDUSTRIAL', 30.901, 75.8573],
  ['JUC', 'Jalandhar', 'PB', 'NORTH', 'INDUSTRIAL', 31.326, 75.5762],
  ['ATQ', 'Amritsar', 'PB', 'NORTH', 'HUB', 31.634, 74.8723],
  ['IXJ', 'Jammu', 'JK', 'NORTH', 'HUB', 32.7266, 74.857],
  ['DED', 'Dehradun', 'UK', 'NORTH', 'HUB', 30.3165, 78.0322],
  ['HDW', 'Haridwar', 'UK', 'NORTH', 'INDUSTRIAL', 29.9457, 78.1642],
  ['RDP', 'Rudrapur', 'UK', 'NORTH', 'INDUSTRIAL', 28.9845, 79.4006],
  ['JAI', 'Jaipur', 'RJ', 'NORTH', 'METRO', 26.9124, 75.7873],
  ['JDH', 'Jodhpur', 'RJ', 'NORTH', 'HUB', 26.2389, 73.0243],
  ['UDR', 'Udaipur', 'RJ', 'NORTH', 'HUB', 24.5854, 73.7125],
  ['KTU', 'Kota', 'RJ', 'NORTH', 'HUB', 25.2138, 75.8648],
  ['AJM', 'Ajmer', 'RJ', 'NORTH', 'HUB', 26.4499, 74.6399],
  ['BHL', 'Bhilwara', 'RJ', 'NORTH', 'INDUSTRIAL', 25.3407, 74.6313],
  ['BWD', 'Bhiwadi', 'RJ', 'NORTH', 'INDUSTRIAL', 28.21, 76.8606],
  ['AMD', 'Ahmedabad', 'GJ', 'WEST', 'METRO', 23.0225, 72.5714],
  ['STV', 'Surat', 'GJ', 'WEST', 'METRO', 21.1702, 72.8311],
  ['BDQ', 'Vadodara', 'GJ', 'WEST', 'INDUSTRIAL', 22.3072, 73.1812],
  ['RAJ', 'Rajkot', 'GJ', 'WEST', 'INDUSTRIAL', 22.3039, 70.8022],
  ['JGA', 'Jamnagar', 'GJ', 'WEST', 'INDUSTRIAL', 22.4707, 70.0577],
  ['KDL', 'Gandhidham (Kandla)', 'GJ', 'WEST', 'PORT', 23.0753, 70.1337],
  ['MUN', 'Mundra Port', 'GJ', 'WEST', 'PORT', 22.839, 69.721],
  ['MRB', 'Morbi', 'GJ', 'WEST', 'INDUSTRIAL', 22.8173, 70.837],
  ['VAP', 'Vapi', 'GJ', 'WEST', 'INDUSTRIAL', 20.3893, 72.9106],
  ['BRC', 'Bharuch', 'GJ', 'WEST', 'INDUSTRIAL', 21.7051, 72.9959],
  ['ANK', 'Ankleshwar', 'GJ', 'WEST', 'INDUSTRIAL', 21.6264, 73.0152],
  ['IDR', 'Indore', 'MP', 'CENTRAL', 'METRO', 22.7196, 75.8577],
  ['PTP', 'Pithampur', 'MP', 'CENTRAL', 'INDUSTRIAL', 22.6097, 75.6828],
  ['BHO', 'Bhopal', 'MP', 'CENTRAL', 'METRO', 23.2599, 77.4126],
  ['GWL', 'Gwalior', 'MP', 'CENTRAL', 'HUB', 26.2183, 78.1828],
  ['JLR', 'Jabalpur', 'MP', 'CENTRAL', 'HUB', 23.1815, 79.9864],
  ['RPR', 'Raipur', 'CG', 'CENTRAL', 'HUB', 21.2514, 81.6296],
  ['BLI', 'Bhilai', 'CG', 'CENTRAL', 'INDUSTRIAL', 21.1938, 81.3509],
  ['LKO', 'Lucknow', 'UP', 'NORTH', 'METRO', 26.8467, 80.9462],
  ['KNU', 'Kanpur', 'UP', 'NORTH', 'INDUSTRIAL', 26.4499, 80.3319],
  ['AGR', 'Agra', 'UP', 'NORTH', 'HUB', 27.1767, 78.0081],
  ['VNS', 'Varanasi', 'UP', 'NORTH', 'HUB', 25.3176, 82.9739],
  ['PRG', 'Prayagraj', 'UP', 'NORTH', 'HUB', 25.4358, 81.8463],
  ['GKP', 'Gorakhpur', 'UP', 'NORTH', 'HUB', 26.7606, 83.3732],
  ['BEK', 'Bareilly', 'UP', 'NORTH', 'HUB', 28.367, 79.4304],
  ['MRT', 'Meerut', 'UP', 'NORTH', 'INDUSTRIAL', 28.9845, 77.7064],
  ['PAT', 'Patna', 'BR', 'EAST', 'METRO', 25.5941, 85.1376],
  ['MFP', 'Muzaffarpur', 'BR', 'EAST', 'HUB', 26.1209, 85.3647],
  ['IXR', 'Ranchi', 'JH', 'EAST', 'HUB', 23.3441, 85.3096],
  ['JSR', 'Jamshedpur', 'JH', 'EAST', 'INDUSTRIAL', 22.8046, 86.2029],
  ['DHN', 'Dhanbad', 'JH', 'EAST', 'INDUSTRIAL', 23.7957, 86.4304],
  ['BKR', 'Bokaro', 'JH', 'EAST', 'INDUSTRIAL', 23.6693, 86.1511],
  ['CCU', 'Kolkata', 'WB', 'EAST', 'METRO', 22.5726, 88.3639],
  ['HWH', 'Howrah', 'WB', 'EAST', 'INDUSTRIAL', 22.5958, 88.2636],
  ['HLD', 'Haldia Port', 'WB', 'EAST', 'PORT', 22.0667, 88.0698],
  ['DGP', 'Durgapur', 'WB', 'EAST', 'INDUSTRIAL', 23.5204, 87.3119],
  ['ASN', 'Asansol', 'WB', 'EAST', 'INDUSTRIAL', 23.6739, 86.9524],
  ['IXB', 'Siliguri', 'WB', 'EAST', 'HUB', 26.7271, 88.3953],
  ['GAU', 'Guwahati', 'AS', 'NORTHEAST', 'HUB', 26.1445, 91.7362],
  ['BBI', 'Bhubaneswar', 'OD', 'EAST', 'METRO', 20.2961, 85.8245],
  ['CTC', 'Cuttack', 'OD', 'EAST', 'HUB', 20.4625, 85.883],
  ['PRD', 'Paradip Port', 'OD', 'EAST', 'PORT', 20.3164, 86.6085],
  ['RRK', 'Rourkela', 'OD', 'EAST', 'INDUSTRIAL', 22.2604, 84.8536],
  ['VTZ', 'Visakhapatnam', 'AP', 'SOUTH', 'PORT', 17.6868, 83.2185],
  ['VGA', 'Vijayawada', 'AP', 'SOUTH', 'HUB', 16.5062, 80.648],
  ['GNT', 'Guntur', 'AP', 'SOUTH', 'HUB', 16.3067, 80.4365],
  ['NLR', 'Nellore', 'AP', 'SOUTH', 'HUB', 14.4426, 79.9865],
  ['TIR', 'Tirupati', 'AP', 'SOUTH', 'HUB', 13.6288, 79.4192],
  ['KNL', 'Kurnool', 'AP', 'SOUTH', 'HUB', 15.8281, 78.0373],
  ['ATP', 'Anantapur', 'AP', 'SOUTH', 'HUB', 14.6819, 77.6006],
  ['HYD', 'Hyderabad', 'TG', 'SOUTH', 'METRO', 17.385, 78.4867],
  ['WGL', 'Warangal', 'TG', 'SOUTH', 'HUB', 17.9689, 79.5941],
  ['BLR', 'Bengaluru', 'KA', 'SOUTH', 'METRO', 12.9716, 77.5946],
  ['HSR', 'Hosur', 'TN', 'SOUTH', 'INDUSTRIAL', 12.7409, 77.8253],
  ['MYS', 'Mysuru', 'KA', 'SOUTH', 'HUB', 12.2958, 76.6394],
  ['TMK', 'Tumakuru', 'KA', 'SOUTH', 'INDUSTRIAL', 13.3379, 77.1173],
  ['HBL', 'Hubballi', 'KA', 'SOUTH', 'HUB', 15.3647, 75.124],
  ['IXG', 'Belagavi', 'KA', 'SOUTH', 'HUB', 15.8497, 74.4977],
  ['DVG', 'Davangere', 'KA', 'SOUTH', 'HUB', 14.4644, 75.9218],
  ['BLY', 'Ballari', 'KA', 'SOUTH', 'INDUSTRIAL', 15.1394, 76.9214],
  ['IXE', 'Mangaluru', 'KA', 'SOUTH', 'PORT', 12.9141, 74.856],
  ['MAA', 'Chennai', 'TN', 'SOUTH', 'METRO', 13.0827, 80.2707],
  ['SPB', 'Sriperumbudur', 'TN', 'SOUTH', 'INDUSTRIAL', 12.9675, 79.9419],
  ['ENR', 'Kamarajar Port (Ennore)', 'TN', 'SOUTH', 'PORT', 13.256, 80.324],
  ['VLR', 'Vellore', 'TN', 'SOUTH', 'HUB', 12.9165, 79.1325],
  ['KGI', 'Krishnagiri', 'TN', 'SOUTH', 'HUB', 12.5186, 78.2137],
  ['SXV', 'Salem', 'TN', 'SOUTH', 'HUB', 11.6643, 78.146],
  ['NMK', 'Namakkal', 'TN', 'SOUTH', 'HUB', 11.2189, 78.1674],
  ['ERD', 'Erode', 'TN', 'SOUTH', 'INDUSTRIAL', 11.341, 77.7172],
  ['TUP', 'Tiruppur', 'TN', 'SOUTH', 'INDUSTRIAL', 11.1085, 77.3411],
  ['CJB', 'Coimbatore', 'TN', 'SOUTH', 'METRO', 11.0168, 76.9558],
  ['KRR', 'Karur', 'TN', 'SOUTH', 'INDUSTRIAL', 10.9601, 78.0766],
  ['TRZ', 'Tiruchirappalli', 'TN', 'SOUTH', 'HUB', 10.7905, 78.7047],
  ['IXM', 'Madurai', 'TN', 'SOUTH', 'METRO', 9.9252, 78.1198],
  ['TCR', 'Thoothukudi', 'TN', 'SOUTH', 'PORT', 8.7642, 78.1348],
  ['TEN', 'Tirunelveli', 'TN', 'SOUTH', 'HUB', 8.7139, 77.7567],
  ['PNY', 'Puducherry', 'PY', 'SOUTH', 'HUB', 11.9416, 79.8083],
  ['COK', 'Kochi', 'KL', 'SOUTH', 'PORT', 9.9312, 76.2673],
  ['TRV', 'Thiruvananthapuram', 'KL', 'SOUTH', 'METRO', 8.5241, 76.9366],
  ['CCJ', 'Kozhikode', 'KL', 'SOUTH', 'HUB', 11.2588, 75.7804],
  ['TCR2', 'Thrissur', 'KL', 'SOUTH', 'HUB', 10.5276, 76.2144],
  ['PGT', 'Palakkad', 'KL', 'SOUTH', 'HUB', 10.7867, 76.6548],
  ['GOI', 'Panaji (Goa)', 'GA', 'WEST', 'HUB', 15.4909, 73.8278],
  ['MRM', 'Mormugao Port', 'GA', 'WEST', 'PORT', 15.4085, 73.7987],
  ['SLV', 'Silvassa', 'DN', 'WEST', 'INDUSTRIAL', 20.2766, 73.0169],
];

export const PLACES: Place[] = ROWS.map(([code, name, state, region, kind, lat, lon]) => ({ code, name, state, region, kind, lat, lon }));

const BY_CODE = new Map(PLACES.map((p) => [p.code, p]));

export function placeByCode(code: string): Place | undefined {
  return BY_CODE.get(code);
}

export function searchPlaces(q: string, limit = 10): Place[] {
  const s = q.trim().toLowerCase();
  if (!s) return PLACES.slice(0, limit);
  const scored = PLACES.map((p) => {
    const n = p.name.toLowerCase();
    const score = n.startsWith(s) ? 0 : n.includes(s) ? 1 : p.code.toLowerCase() === s ? 0 : p.state.toLowerCase() === s ? 2 : 9;
    return { p, score };
  }).filter((x) => x.score < 9);
  scored.sort((a, b) => a.score - b.score || a.p.name.localeCompare(b.p.name));
  return scored.slice(0, limit).map((x) => x.p);
}

export function nearestPlace(pt: LatLon): { place: Place; km: number } {
  let best = PLACES[0]!;
  let bestKm = Infinity;
  for (const p of PLACES) {
    const d = haversineKm(pt, p);
    if (d < bestKm) {
      bestKm = d;
      best = p;
    }
  }
  return { place: best, km: bestKm };
}

export function corridorKey(originRegion: string, destRegion: string): string {
  return `${originRegion}>${destRegion}`;
}

export function laneLabel(origin: { name: string }, dest: { name: string }): string {
  return `${origin.name} → ${dest.name}`;
}
