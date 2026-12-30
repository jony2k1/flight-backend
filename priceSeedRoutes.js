// Routes whose fares are recorded every few hours even before anyone watches them, so the price history
// is already there when a user opens the route. Each pair below is recorded in both directions (200 routes).
const PAIRS = [
  // India domestic
  "DEL-BOM", "DEL-BLR", "BOM-BLR", "DEL-HYD", "BOM-GOI", "DEL-GOI", "DEL-CCU", "BOM-CCU", "DEL-MAA", "BOM-MAA",
  "DEL-PNQ", "BOM-HYD", "BOM-VNS", "BOM-LKO", "BOM-IXD", "DEL-VNS", "DEL-LKO", "DEL-PAT", "DEL-SXR", "DEL-AMD",
  "BOM-AMD", "BOM-COK", "BLR-HYD", "BOM-PAT",
  // India - Gulf
  "DXB-BOM", "DXB-DEL", "DXB-COK", "DXB-HYD", "DXB-LKO", "DXB-CCJ", "DXB-AMD", "DXB-MAA", "SHJ-BOM", "SHJ-DEL",
  "AUH-BOM", "AUH-DEL", "DOH-BOM", "DOH-DEL", "MCT-BOM", "KWI-BOM",
  // India - Saudi
  "JED-BOM", "JED-DEL", "JED-LKO", "JED-HYD", "JED-COK", "JED-CCJ", "DMM-BOM", "DMM-DEL", "RUH-BOM", "RUH-DEL", "RUH-LKO",
  // Saudi and the region
  "RUH-DXB", "DMM-DXB", "JED-DXB", "JED-CAI", "RUH-CAI", "JED-RUH", "JED-IST", "DXB-CAI", "JED-LHR",
  // Europe, North America and long haul
  "JFK-LHR", "DXB-LHR", "DEL-LHR", "BOM-LHR", "DOH-LHR", "JFK-DEL", "JFK-BOM", "YYZ-DEL", "SFO-DEL",
  "LHR-CDG", "LHR-DUB", "LHR-AMS", "LHR-BCN", "CDG-JFK", "LHR-IST", "DXB-IST", "MAD-BCN", "LHR-FCO",
  // US domestic
  "LAX-JFK", "LAX-SFO", "ORD-LGA", "ATL-MCO", "MIA-JFK", "LAS-LAX", "DFW-LAX", "SEA-SFO",
  // Australia and Asia
  "SYD-MEL", "LAX-SYD", "SYD-BNE", "MEL-BNE", "SIN-BKK", "SIN-KUL", "DEL-BKK", "BOM-BKK", "DEL-SIN", "BOM-SIN",
  "DXB-BKK", "HKG-SIN", "SYD-SIN", "HND-ICN",
];

module.exports = PAIRS.flatMap((p) => { const [a, b] = p.split("-"); return [`${a}-${b}`, `${b}-${a}`]; });
