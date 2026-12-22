/**
 * Bit-exact deterministic IEEE-754 double-precision math functions for
 * cross-browser / cross-architecture physics & course compilation.
 *
 * ECMAScript mandates exact IEEE-754 rounding for `+`, `-`, `*`, `/`, and
 * `Math.sqrt`, whereas `Math.hypot`, `Math.sin`, `Math.cos`, `Math.tan`,
 * `Math.asin`, `Math.atan2`, `Math.exp`, `Math.log`, and `Math.pow` are
 * implementation-defined and differ by 1–3 ULPs across V8 (Chrome/Node),
 * JavaScriptCore (Safari/iOS), and SpiderMonkey (Firefox).
 *
 * Every function here uses ONLY IEEE-754 basic arithmetic (`+`, `-`, `*`, `/`),
 * `Math.sqrt`, `Math.abs`, and exact integer rounding — guaranteeing identical
 * output bits on every CPU and JS engine with zero heap allocations.
 */

const PI = Math.PI;
const HALF_PI = Math.PI * 0.5;
const QUARTER_PI = Math.PI * 0.25;

// Cody-Waite 3-part split of π/2 for full 53-bit range reduction
const INV_PIO2 = 2 / Math.PI;
const PIO2_HI = 1.5707963267341256;
const PIO2_LO = 6.077100506506192e-11;
const PIO2_LO2 = 2.0222662487959506e-21;

// FDLIBM kernel coefficients for sin(r) and cos(r) on [-π/4, π/4]
const S1 = -1.66666666666666324348e-1;
const S2 = 8.33333333332248946124e-3;
const S3 = -1.98412698298579493134e-4;
const S4 = 2.75573137070700676789e-6;
const S5 = -2.50507602534068634195e-8;
const S6 = 1.58969099521155010221e-10;

const C1 = 4.16666666666666019037e-2;
const C2 = -1.38888888888741095749e-3;
const C3 = 2.48015872894767294178e-5;
const C4 = -2.75573143513906633035e-7;
const C5 = 2.0875723212981748279e-9;
const C6 = -1.13596475577881948265e-11;

// FDLIBM kernel coefficients for atan(z) on [0, tan(π/8)]
const AT0 = 3.33333333333329318027e-1;
const AT1 = -1.99999999998764832476e-1;
const AT2 = 1.42857142725034663711e-1;
const AT3 = -1.1111110405462355788e-1;
const AT4 = 9.09088713343650656196e-2;
const AT5 = -7.69187620504482999495e-2;
const AT6 = 6.66107313738753120669e-2;
const AT7 = -5.83357013379057348645e-2;
const AT8 = 4.97687799461593236017e-2;
const AT9 = -3.6531572744216915527e-2;
const AT10 = 1.62858201153657823623e-2;

const TAN_PI_8 = Math.SQRT2 - 1;
const TAN_3PI_8 = Math.SQRT2 + 1;

// Cody-Waite split of ln(2) for exp / log
const INV_LN2 = Math.LOG2E;
const LN2_HI = 0.6931471803691238;
const LN2_LO = 1.9082149292705877e-10;
const SQRT_HALF = Math.SQRT1_2;
const SQRT_2 = Math.SQRT2;

export function detHypot(a: number, b: number, c = 0): number {
  return Math.sqrt(a * a + b * b + c * c);
}

export function detHypot2(a: number, b: number): number {
  return Math.sqrt(a * a + b * b);
}

export function detHypot3(a: number, b: number, c: number): number {
  return Math.sqrt(a * a + b * b + c * c);
}

function kernelSin(x: number): number {
  const z = x * x;
  const v = z * x;
  const r = S2 + z * (S3 + z * (S4 + z * (S5 + z * S6)));
  return x + v * (S1 + z * r);
}

function kernelCos(x: number): number {
  const z = x * x;
  const r = z * (C1 + z * (C2 + z * (C3 + z * (C4 + z * (C5 + z * C6)))));
  const hz = 0.5 * z;
  const w = 1.0 - hz;
  return w + (1.0 - w - hz) + z * r;
}

export function detSin(x: number): number {
  if (!Number.isFinite(x)) return Number.NaN;
  if (x === 0) return x;
  const k = Math.round(x * INV_PIO2);
  const r = x - k * PIO2_HI - k * PIO2_LO - k * PIO2_LO2;
  const q = ((k % 4) + 4) % 4;
  if (q === 0) return kernelSin(r);
  if (q === 1) return kernelCos(r);
  if (q === 2) return -kernelSin(r);
  return -kernelCos(r);
}

export function detCos(x: number): number {
  if (!Number.isFinite(x)) return Number.NaN;
  if (x === 0) return 1;
  const k = Math.round(x * INV_PIO2);
  const r = x - k * PIO2_HI - k * PIO2_LO - k * PIO2_LO2;
  const q = ((k % 4) + 4) % 4;
  if (q === 0) return kernelCos(r);
  if (q === 1) return -kernelSin(r);
  if (q === 2) return -kernelCos(r);
  return kernelSin(r);
}

export function detTan(x: number): number {
  if (!Number.isFinite(x)) return Number.NaN;
  if (x === 0) return x;
  return detSin(x) / detCos(x);
}

function kernelAtan(x: number): number {
  const z = x * x;
  const w = z * z;
  const s1 =
    z * (AT0 + w * (AT2 + w * (AT4 + w * (AT6 + w * (AT8 + w * AT10)))));
  const s2 = w * (AT1 + w * (AT3 + w * (AT5 + w * (AT7 + w * AT9))));
  return x - x * (s1 + s2);
}

export function detAtan(x: number): number {
  if (Number.isNaN(x)) return Number.NaN;
  if (x === 0) return x;
  const neg = x < 0;
  const ax = neg ? -x : x;
  let res: number;
  if (!Number.isFinite(ax)) {
    res = HALF_PI;
  } else if (ax > TAN_3PI_8) {
    res = HALF_PI - kernelAtan(1 / ax);
  } else if (ax > TAN_PI_8) {
    res = QUARTER_PI + kernelAtan((ax - 1) / (ax + 1));
  } else {
    res = kernelAtan(ax);
  }
  return neg ? -res : res;
}

export function detAtan2(y: number, x: number): number {
  if (Number.isNaN(y) || Number.isNaN(x)) return Number.NaN;
  if (x > 0) return detAtan(y / x);
  if (x < 0) {
    return y >= 0 ? detAtan(y / x) + PI : detAtan(y / x) - PI;
  }
  if (y > 0) return HALF_PI;
  if (y < 0) return -HALF_PI;
  return 0;
}

export function detAsin(x: number): number {
  if (Number.isNaN(x) || x < -1 || x > 1) return Number.NaN;
  if (x === 0) return x;
  const neg = x < 0;
  const ax = neg ? -x : x;
  let res: number;
  if (ax === 1) {
    res = HALF_PI;
  } else if (ax > 0.5) {
    // Half-angle identity avoids cancellation near |x| = 1
    res = HALF_PI - 2 * detAtan(Math.sqrt((1 - ax) / (1 + ax)));
  } else {
    res = detAtan(ax / Math.sqrt(1 - ax * ax));
  }
  return neg ? -res : res;
}

function exactPow2Int(k: number): number {
  if (k === 0) return 1;
  if (k > 1023) return Number.POSITIVE_INFINITY;
  if (k < -1074) return 0;
  let res = 1;
  let base = k > 0 ? 2 : 0.5;
  let exp = k > 0 ? k : -k;
  while (exp > 0) {
    if ((exp & 1) !== 0) {
      res *= base;
    }
    exp >>>= 1;
    if (exp > 0) {
      base *= base;
    }
  }
  return res;
}

export function detExp(x: number): number {
  if (Number.isNaN(x)) return Number.NaN;
  if (x > 709.782712893384) return Number.POSITIVE_INFINITY;
  if (x < -745.1332191019412) return 0;
  if (x === 0) return 1;

  const k = Math.round(x * INV_LN2);
  const r = x - k * LN2_HI - k * LN2_LO;

  // Degree-12 Taylor polynomial on |r| <= ln(2)/2 (~0.3466): error < 2e-16
  const poly =
    1 +
    r *
      (1 +
        r *
          (0.5 +
            r *
              (1 / 6 +
                r *
                  (1 / 24 +
                    r *
                      (1 / 120 +
                        r *
                          (1 / 720 +
                            r *
                              (1 / 5040 +
                                r *
                                  (1 / 40320 +
                                    r *
                                      (1 / 362880 +
                                        r *
                                          (1 / 3628800 +
                                            r *
                                              (1 / 39916800 +
                                                r * (1 / 479001600))))))))))));

  return poly * exactPow2Int(k);
}

export function detLog(x: number): number {
  if (Number.isNaN(x) || x < 0) return Number.NaN;
  if (x === 0) return Number.NEGATIVE_INFINITY;
  if (!Number.isFinite(x)) return Number.POSITIVE_INFINITY;
  if (x === 1) return 0;

  let m = x;
  let k = 0;
  while (m >= SQRT_2) {
    m *= 0.5;
    k++;
  }
  while (m < SQRT_HALF) {
    m *= 2;
    k--;
  }

  // |s| <= (sqrt(2)-1)/(sqrt(2)+1) ~= 0.17157 -> s^19/19 < 1.6e-16
  const s = (m - 1) / (m + 1);
  const s2 = s * s;
  const lnM =
    2 *
    s *
    (1 +
      s2 *
        (1 / 3 +
          s2 *
            (1 / 5 +
              s2 *
                (1 / 7 +
                  s2 *
                    (1 / 9 +
                      s2 *
                        (1 / 11 +
                          s2 *
                            (1 / 13 +
                              s2 *
                                (1 / 15 +
                                  s2 * (1 / 17 + s2 * (1 / 19))))))))));

  return k * LN2_HI + (k * LN2_LO + lnM);
}

export function detPow(base: number, exp: number): number {
  if (exp === 0) return 1;
  if (exp === 1) return base;
  if (Number.isNaN(base) || Number.isNaN(exp)) return Number.NaN;
  if (base === 1) return 1;
  if (base === 0) {
    if (exp > 0) return 0;
    return Number.POSITIVE_INFINITY;
  }
  if (base < 0) {
    const intExp = Math.trunc(exp);
    if (intExp !== exp) return Number.NaN;
    const mag = detExp(exp * detLog(-base));
    return (intExp & 1) !== 0 ? -mag : mag;
  }
  return detExp(exp * detLog(base));
}
