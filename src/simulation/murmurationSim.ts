import { createPRNG, hashSeed } from '../math/prng';
import type { MurmurationParams, SimParams } from '../types/config';
import { FIELD_GRID_H, FIELD_GRID_W, getSafeZoneTarget } from './flowField';
import type { SimulationData } from './particleSim';

export const DEFAULT_MURMURATION_PARAMS: MurmurationParams = {
  cohesion: 1.0,
  alignment: 1.25,
  separation: 1.2,
  roostPull: 0.8,
  predatorStrength: 0.85,
  flockSpeed: 1.15,
  wingBeat: 1.0,
};

export interface MurmurationSnapshot {
  posX: Float32Array;
  posY: Float32Array;
  posZ: Float32Array;
  velX: Float32Array;
  velY: Float32Array;
  velZ: Float32Array;
  spinX: Float32Array;
  spinY: Float32Array;
  spinZ: Float32Array;
  predX: number;
  predY: number;
  predZ: number;
  predVx: number;
  predVy: number;
  predVz: number;
  simTimeSec: number;
  tickCount: number;
}

export interface MurmurationMetadata {
  engine: MurmurationEngine;
  wingBeat: number;
}

export function resolveMurmurationParams(sim: SimParams): MurmurationParams {
  return {
    ...DEFAULT_MURMURATION_PARAMS,
    ...(sim.murmuration ?? {}),
  };
}

const GRID_X = 24;
const GRID_Y = 16;
const GRID_Z = 12;
const TOTAL_CELLS = GRID_X * GRID_Y * GRID_Z;

const WORLD_X_MIN = -1.6;
const WORLD_X_MAX = 1.6;
const WORLD_Y_MIN = -1.1;
const WORLD_Y_MAX = 1.1;
const WORLD_Z_MIN = -1.0;
const WORLD_Z_MAX = 1.0;

/**
 * Real-time O(N) 3D Spatial-Hash Starling Murmuration Solver.
 *
 * Uses second-order inertial turn momentum (Cavagna Inertial Spin dynamics) with
 * isotropic topological neighbor sampling (6-8 neighbors), anisotropic sky-envelope
 * folding, atmospheric curl gusts, and an autonomous hunting falcon so turn waves
 * propagate continuously across counter-flowing sheets instead of converging to one heading.
 */
export class MurmurationEngine {
  readonly count: number;
  readonly params: SimParams;
  readonly mParams: MurmurationParams;
  readonly seedU32: number;

  readonly posX: Float32Array;
  readonly posY: Float32Array;
  readonly posZ: Float32Array;
  readonly velX: Float32Array;
  readonly velY: Float32Array;
  readonly velZ: Float32Array;
  readonly spinX: Float32Array;
  readonly spinY: Float32Array;
  readonly spinZ: Float32Array;

  readonly sizeSeeds: Float32Array;
  readonly speedTraits: Float32Array;
  readonly wingPhases: Float32Array;
  readonly turnFlash: Float32Array;

  // Live GPU-bound buffers updated in place each physics step
  readonly gpuPositions: Float32Array;
  readonly gpuVelocities: Float32Array;
  readonly gpuAttributes: Float32Array;
  readonly trailCount: number;
  readonly trailVertexCount: number;
  readonly gpuTrailPositions: Float32Array;
  readonly gpuTrailAttributes: Float32Array;

  // Reusable O(N) 3D spatial hash structures (zero GC during animation)
  private readonly cellHead = new Int32Array(TOTAL_CELLS);
  private readonly nextBird: Int32Array;
  private readonly phaseA: number;
  private readonly phaseB: number;
  private readonly phaseC: number;
  private readonly flowCos: number;
  private readonly flowSin: number;
  private readonly isRadial: boolean;
  private readonly isVertical: boolean;
  private readonly isCentral: boolean;
  private readonly safeZone: ReturnType<typeof getSafeZoneTarget>;

  // Autonomous predator falcon hunting the dense flock centroid from shifting approaches
  private predX = -1.1;
  private predY = 0.55;
  private predZ = 0.25;
  private predVx = 0.75;
  private predVy = -0.35;
  private predVz = -0.2;

  private simTimeSec = 0;
  private tickCount = 0;

  constructor(params: SimParams) {
    this.params = params;
    this.mParams = resolveMurmurationParams(params);
    this.seedU32 = hashSeed(params.seed) >>> 0;

    // Cap active birds at 12,000 so spatial-hash flocking stays >60fps with crisp silhouettes
    this.count = Math.max(400, Math.min(12000, Math.round(params.particleCount)));
    const n = this.count;

    this.posX = new Float32Array(n);
    this.posY = new Float32Array(n);
    this.posZ = new Float32Array(n);
    this.velX = new Float32Array(n);
    this.velY = new Float32Array(n);
    this.velZ = new Float32Array(n);
    this.spinX = new Float32Array(n);
    this.spinY = new Float32Array(n);
    this.spinZ = new Float32Array(n);

    this.sizeSeeds = new Float32Array(n);
    this.speedTraits = new Float32Array(n);
    this.wingPhases = new Float32Array(n);
    this.turnFlash = new Float32Array(n);
    this.nextBird = new Int32Array(n);

    this.gpuPositions = new Float32Array(n * 3);
    this.gpuVelocities = new Float32Array(n * 2);
    this.gpuAttributes = new Float32Array(n * 4);

    this.trailCount = params.trailLength > 0.02 ? Math.min(n, 3600) : 0;
    this.trailVertexCount = this.trailCount * 2;
    this.gpuTrailPositions = new Float32Array(this.trailVertexCount * 2);
    this.gpuTrailAttributes = new Float32Array(this.trailVertexCount * 2);

    this.safeZone = getSafeZoneTarget(params.safeZone, params.safeZoneRadius);
    this.isRadial = params.composition === 'radial-flow' || params.flowDirection === 'radial';
    this.isVertical =
      !this.isRadial &&
      (params.composition === 'vertical-flow' || params.flowDirection === 'vertical');
    this.isCentral = !this.isRadial && params.composition === 'central-wave';

    const baseDeg =
      params.composition === 'horizontal-flow' || params.flowDirection === 'horizontal'
        ? params.flowAngle * 0.5
        : this.isVertical
          ? 90 + params.flowAngle * 0.5
          : 14 + params.flowAngle * 0.7;
    const rad = (baseDeg * Math.PI) / 180;
    this.flowCos = Math.cos(rad);
    this.flowSin = Math.sin(rad);

    const rng = createPRNG(params.seed);
    this.phaseA = rng.range(0, Math.PI * 2);
    this.phaseB = rng.range(0, Math.PI * 2);
    this.phaseC = rng.range(0, Math.PI * 2);

    const cruise = 0.58 * this.mParams.flockSpeed;
    const disp = 0.65 + params.dispersion * 0.7;
    // Seed 3 distinct crossing sub-flocks so the sky starts full of counter-flowing sheets
    const subFlocks = 3;

    for (let i = 0; i < n; i++) {
      const sub = i % subFlocks;
      const tNorm = i / n;
      const ang = tNorm * Math.PI * 2 * (1 + sub * 0.7) + this.phaseA + sub * 2.094;
      let px: number;
      let py: number;
      let pz: number;
      let dirX: number;
      let dirY: number;
      let dirZ: number;

      if (this.isRadial) {
        const ringR = 0.34 + (sub * 0.14) + rng.gaussian() * 0.18 * disp;
        px = Math.cos(ang) * ringR * 1.25;
        py = Math.sin(ang) * ringR * 0.75;
        pz = Math.sin(ang * 2.0 + sub * 1.4 + this.phaseB) * 0.34 + rng.gaussian() * 0.14;
        const spinSign = sub === 1 ? -0.6 : 1.0;
        dirX = -Math.sin(ang) * spinSign + rng.gaussian() * 0.25;
        dirY = Math.cos(ang) * spinSign + rng.gaussian() * 0.25;
        dirZ = Math.cos(ang * 2.0) * 0.35 + rng.gaussian() * 0.2;
      } else {
        const streamSign = sub === 1 ? -1 : 1;
        const ribbonU = (tNorm * 2 - 1) * 1.15;
        const offsetV = (sub - 1) * 0.22;
        const ribbonV =
          offsetV +
          Math.sin(ribbonU * 2.6 + this.phaseA + sub * 1.7) * 0.24 +
          rng.gaussian() * 0.15 * disp;
        px = ribbonU * this.flowCos - ribbonV * this.flowSin;
        py = ribbonU * this.flowSin + ribbonV * this.flowCos;
        pz = Math.cos(ribbonU * 1.9 + sub * 1.3 + this.phaseB) * 0.32 + rng.gaussian() * 0.16;

        const slope = Math.cos(ribbonU * 2.6 + this.phaseA + sub * 1.7) * 0.55;
        const tx = streamSign;
        const ty = streamSign * slope;
        dirX = tx * this.flowCos - ty * this.flowSin + rng.gaussian() * 0.22;
        dirY = tx * this.flowSin + ty * this.flowCos + rng.gaussian() * 0.22;
        dirZ = Math.sin(sub + tNorm * 5.0) * 0.28 + rng.gaussian() * 0.2;
      }

      if (this.safeZone && params.safeZoneStrength > 0.2) {
        const dx = px - this.safeZone.x;
        const dy = py - this.safeZone.y;
        const dist = Math.hypot(
          dx / Math.max(0.08, this.safeZone.rx),
          dy / Math.max(0.08, this.safeZone.ry),
        );
        if (dist < 1.0 && dist > 0.001) {
          const push = (1.0 - dist) * 0.35 * params.safeZoneStrength;
          px += (dx / dist) * push;
          py += (dy / dist) * push;
        }
      }

      this.posX[i] = px;
      this.posY[i] = py;
      this.posZ[i] = pz;

      this.speedTraits[i] = 0.86 + rng.next() * 0.28;
      const spd = cruise * this.speedTraits[i];
      const invLen = spd / Math.max(0.001, Math.hypot(dirX, dirY, dirZ));
      this.velX[i] = dirX * invLen;
      this.velY[i] = dirY * invLen;
      this.velZ[i] = dirZ * invLen;
      this.spinX[i] = rng.gaussian() * 0.22;
      this.spinY[i] = rng.gaussian() * 0.22;
      this.spinZ[i] = rng.gaussian() * 0.16;

      // Per-bird size distribution matching selected sizeDistribution & sizeVariance
      const rSize = rng.next();
      const sv = params.sizeVariance;
      if (params.sizeDistribution === 'uniform') {
        this.sizeSeeds[i] = 0.92 + (rSize - 0.5) * sv * 0.7;
      } else if (params.sizeDistribution === 'fine-dust') {
        this.sizeSeeds[i] = 0.62 + rSize * (0.28 + sv * 0.55);
      } else if (params.sizeDistribution === 'power-law') {
        this.sizeSeeds[i] = 0.68 + Math.pow(rSize, 2.4) * (0.4 + sv * 1.45);
      } else {
        this.sizeSeeds[i] =
          rSize > 0.92 ? 1.32 + rng.next() * (0.35 + sv * 0.85) : 0.72 + rSize * (0.24 + sv * 0.5);
      }
      this.wingPhases[i] = rng.range(0, Math.PI * 2);
    }

    // Seed predator away from initial center so initial swoop is natural
    this.predX = rng.range(-0.95, 0.95);
    this.predY = rng.range(-0.5, 0.5);
    this.predZ = rng.range(-0.35, 0.35);

    // Warm up 42 deterministic steps (~1.0s) so first frame renders natural dense & sparse waves
    for (let s = 0; s < 42; s++) {
      this.stepSingle(0.024);
    }
    this.syncGpuBuffers();
  }

  getTimeSec(): number {
    return this.simTimeSec;
  }

  snapshot(): MurmurationSnapshot {
    return {
      posX: new Float32Array(this.posX),
      posY: new Float32Array(this.posY),
      posZ: new Float32Array(this.posZ),
      velX: new Float32Array(this.velX),
      velY: new Float32Array(this.velY),
      velZ: new Float32Array(this.velZ),
      spinX: new Float32Array(this.spinX),
      spinY: new Float32Array(this.spinY),
      spinZ: new Float32Array(this.spinZ),
      predX: this.predX,
      predY: this.predY,
      predZ: this.predZ,
      predVx: this.predVx,
      predVy: this.predVy,
      predVz: this.predVz,
      simTimeSec: this.simTimeSec,
      tickCount: this.tickCount,
    };
  }

  restore(snap: MurmurationSnapshot): void {
    this.posX.set(snap.posX);
    this.posY.set(snap.posY);
    this.posZ.set(snap.posZ);
    this.velX.set(snap.velX);
    this.velY.set(snap.velY);
    this.velZ.set(snap.velZ);
    this.spinX.set(snap.spinX);
    this.spinY.set(snap.spinY);
    this.spinZ.set(snap.spinZ);
    this.predX = snap.predX;
    this.predY = snap.predY;
    this.predZ = snap.predZ;
    this.predVx = snap.predVx;
    this.predVy = snap.predVy;
    this.predVz = snap.predVz;
    this.simTimeSec = snap.simTimeSec;
    this.tickCount = snap.tickCount;
    this.syncGpuBuffers();
  }

  /** Advance flock physics by `deltaSec` using stable fixed sub-steps, then update GPU buffers. */
  advance(deltaSec: number): void {
    if (deltaSec <= 0) return;
    const clamped = Math.min(0.12, deltaSec);
    const maxStep = 1 / 48;
    const subSteps = Math.max(1, Math.ceil(clamped / maxStep));
    const subDt = clamped / subSteps;
    for (let s = 0; s < subSteps; s++) {
      this.stepSingle(subDt);
    }
    this.syncGpuBuffers();
  }

  private stepSingle(dt: number): void {
    this.simTimeSec += dt;
    this.tickCount++;
    const t = this.simTimeSec;
    const n = this.count;

    // 1. Rebuild 3D spatial hash and track true emergent flock centroid
    this.cellHead.fill(-1);
    const invW = GRID_X / (WORLD_X_MAX - WORLD_X_MIN);
    const invH = GRID_Y / (WORLD_Y_MAX - WORLD_Y_MIN);
    const invD = GRID_Z / (WORLD_Z_MAX - WORLD_Z_MIN);

    let sumX = 0;
    let sumY = 0;
    let sumZ = 0;
    for (let i = 0; i < n; i++) {
      const px = this.posX[i];
      const py = this.posY[i];
      const pz = this.posZ[i];
      sumX += px;
      sumY += py;
      sumZ += pz;

      const cx = Math.max(0, Math.min(GRID_X - 1, Math.floor((px - WORLD_X_MIN) * invW)));
      const cy = Math.max(0, Math.min(GRID_Y - 1, Math.floor((py - WORLD_Y_MIN) * invH)));
      const cz = Math.max(0, Math.min(GRID_Z - 1, Math.floor((pz - WORLD_Z_MIN) * invD)));
      const cellIdx = (cz * GRID_Y + cy) * GRID_X + cx;
      this.nextBird[i] = this.cellHead[cellIdx];
      this.cellHead[cellIdx] = i;
    }

    const comX = sumX / n;
    const comY = sumY / n;
    const comZ = sumZ / n;

    const mp = this.mParams;
    const dispScale = 0.72 + this.params.dispersion * 0.78;
    const perceptionR = 0.19 * dispScale;
    const perceptionR2 = perceptionR * perceptionR;
    // Stronger personal-space repulsion prevents overlapping whiteout blobs & preserves feather texture
    const sepR = 0.068 * (0.75 + this.params.dispersion * 0.68);
    const sepR2 = sepR * sepR;

    const wCoh = mp.cohesion * 1.1;
    const wAli = mp.alignment * 2.15;
    const wSep = mp.separation * 2.65;
    const wRoost = mp.roostPull * 1.05;

    const baseCruise = 0.56 * mp.flockSpeed;
    const inertiaDamp = Math.exp(-dt * (2.6 - Math.min(1.55, mp.alignment * 0.62)));
    const spinGain = 2.4 + mp.alignment * 0.85;
    const maxSpin = (2.75 + mp.flockSpeed * 0.85) * mp.flockSpeed;
    const maxSpin2 = maxSpin * maxSpin;

    // 2. Steer autonomous falcon predator weaving through dense zones from shifting axes
    const predActive = mp.predatorStrength > 0.03;
    if (predActive) {
      const diveCycle = Math.sin(t * 0.77 + this.phaseC) * Math.cos(t * 0.43 + this.phaseA);
      const swoopTargetX = comX + Math.sin(t * 1.13 + this.phaseA) * (diveCycle > 0.1 ? 0.18 : 0.92);
      const swoopTargetY = comY + Math.cos(t * 0.91 + this.phaseB) * (diveCycle > 0.1 ? 0.14 : 0.55);
      const swoopTargetZ = comZ + Math.sin(t * 1.37 + this.phaseC) * 0.35;

      const pDx = swoopTargetX - this.predX;
      const pDy = swoopTargetY - this.predY;
      const pDz = swoopTargetZ - this.predZ;
      const pDist = Math.hypot(pDx, pDy, pDz) + 1e-4;
      const hawkSpd = (1.15 + mp.predatorStrength * 0.45) * mp.flockSpeed;
      const turnRate = dt * 2.35;
      this.predVx += ((pDx / pDist) * hawkSpd - this.predVx) * turnRate;
      this.predVy += ((pDy / pDist) * hawkSpd - this.predVy) * turnRate;
      this.predVz += ((pDz / pDist) * hawkSpd - this.predVz) * turnRate;

      const pSpd = Math.hypot(this.predVx, this.predVy, this.predVz) + 1e-5;
      this.predVx = (this.predVx / pSpd) * hawkSpd;
      this.predVy = (this.predVy / pSpd) * hawkSpd;
      this.predVz = (this.predVz / pSpd) * hawkSpd;
      this.predX = Math.max(-1.45, Math.min(1.45, this.predX + this.predVx * dt));
      this.predY = Math.max(-0.88, Math.min(0.88, this.predY + this.predVy * dt));
      this.predZ = Math.max(-0.75, Math.min(0.75, this.predZ + this.predVz * dt));
    }

    const predR = 0.28 + mp.predatorStrength * 0.18;
    const predR2 = predR * predR;
    const attractors = this.params.attractors;
    const safeZone = this.safeZone;
    const safeStrength = this.params.safeZoneStrength;
    const turbAmp = (0.28 + this.params.turbulence * 0.95) * mp.flockSpeed;
    const curvFreq = 1.7 + this.params.curvature * 1.15;

    // Loose sky roost envelope bounds (keeps flock wide inside sky arena rather than 1 point)
    const rimX = this.isCentral ? 0.95 : this.isVertical ? 0.85 : 1.18;
    const rimY = this.isVertical ? 0.82 : 0.72;
    const rimZ = 0.65;

    for (let i = 0; i < n; i++) {
      const px = this.posX[i];
      const py = this.posY[i];
      const pz = this.posZ[i];
      const vx = this.velX[i];
      const vy = this.velY[i];
      const vz = this.velZ[i];

      const cx = Math.max(0, Math.min(GRID_X - 1, Math.floor((px - WORLD_X_MIN) * invW)));
      const cy = Math.max(0, Math.min(GRID_Y - 1, Math.floor((py - WORLD_Y_MIN) * invH)));
      const cz = Math.max(0, Math.min(GRID_Z - 1, Math.floor((pz - WORLD_Z_MIN) * invD)));

      let cohX = 0;
      let cohY = 0;
      let cohZ = 0;
      let aliX = 0;
      let aliY = 0;
      let aliZ = 0;
      let sepX = 0;
      let sepY = 0;
      let sepZ = 0;
      let neighbors = 0;

      // Isotropic center-out cell traversal with alternating scan sign prevents grid corner bias
      const zMin = Math.max(0, cz - 1);
      const zMax = Math.min(GRID_Z - 1, cz + 1);
      const yMin = Math.max(0, cy - 1);
      const yMax = Math.min(GRID_Y - 1, cy + 1);
      const xMin = Math.max(0, cx - 1);
      const xMax = Math.min(GRID_X - 1, cx + 1);
      const scanRev = ((i + this.tickCount) & 1) === 1;

      outer: for (let dzPass = 0; dzPass < 3; dzPass++) {
        // Order: 0 (own cell z), then +/-1 alternating
        const nz = dzPass === 0 ? cz : dzPass === 1 ? (scanRev ? zMax : zMin) : scanRev ? zMin : zMax;
        if (dzPass === 1 && nz === cz) continue;
        if (dzPass === 2 && (nz === cz || nz === (scanRev ? zMax : zMin))) continue;

        for (let dyPass = 0; dyPass < 3; dyPass++) {
          const ny = dyPass === 0 ? cy : dyPass === 1 ? (scanRev ? yMax : yMin) : scanRev ? yMin : yMax;
          if (dyPass === 1 && ny === cy) continue;
          if (dyPass === 2 && (ny === cy || ny === (scanRev ? yMax : yMin))) continue;
          const rowBase = (nz * GRID_Y + ny) * GRID_X;

          for (let dxPass = 0; dxPass < 3; dxPass++) {
            const nx = dxPass === 0 ? cx : dxPass === 1 ? (scanRev ? xMax : xMin) : scanRev ? xMin : xMax;
            if (dxPass === 1 && nx === cx) continue;
            if (dxPass === 2 && (nx === cx || nx === (scanRev ? xMax : xMin))) continue;

            let j = this.cellHead[rowBase + nx];
            let cellSteps = 0;
            while (j !== -1 && cellSteps < 12) {
              if (j !== i) {
                const dx = this.posX[j] - px;
                const dy = this.posY[j] - py;
                const dz = this.posZ[j] - pz;
                const d2 = dx * dx + dy * dy + dz * dz;
                if (d2 < perceptionR2 && d2 > 1e-8) {
                  cohX += dx;
                  cohY += dy;
                  cohZ += dz;
                  aliX += this.velX[j];
                  aliY += this.velY[j];
                  aliZ += this.velZ[j];
                  neighbors++;

                  if (d2 < sepR2) {
                    const invD = 1.0 / (Math.sqrt(d2) + 0.008);
                    const pushMag = (1.0 - Math.sqrt(d2) / sepR) * invD * 0.042;
                    sepX -= dx * pushMag;
                    sepY -= dy * pushMag;
                    sepZ -= dz * pushMag;
                  }

                  // Topological 7-8 nearest neighborhood cap (per StarFlag / Cavagna empirical findings)
                  if (neighbors >= 8) break outer;
                }
              }
              j = this.nextBird[j];
              cellSteps++;
            }
          }
        }
      }

      let fx = sepX * wSep;
      let fy = sepY * wSep;
      let fz = sepZ * wSep;

      if (neighbors > 0) {
        const invN = 1.0 / neighbors;
        // Edge/sparse birds pull inward strongly while dense interiors prioritize glide & waves
        const edgeFactor = neighbors < 5 ? 1.55 : 0.45;
        fx += cohX * invN * wCoh * edgeFactor;
        fy += cohY * invN * wCoh * edgeFactor;
        fz += cohZ * invN * wCoh * edgeFactor;

        fx += (aliX * invN - vx) * wAli;
        fy += (aliY * invN - vy) * wAli;
        fz += (aliZ * invN - vz) * wAli;
      } else {
        // Isolated straggler rejoins the main flock gracefully
        fx += (comX - px) * wCoh * 1.4;
        fy += (comY - py) * wCoh * 1.4;
        fz += (comZ - pz) * wCoh * 1.4;
      }

      // Multi-scale undulating atmospheric thermals + gentle sky-corridor or orbital containment
      const gx = Math.sin(py * curvFreq + pz * 2.3 + t * 0.89 + this.phaseA);
      const gy = Math.cos(px * curvFreq - pz * 1.9 + t * 0.71 + this.phaseB);
      const gz = Math.sin((px - py) * 1.8 - t * 0.63 + this.phaseC);
      const windAmp = 0.58 * turbAmp * (0.65 + 0.35 * this.params.curvature);
      fx += (gx * this.flowCos - gy * this.flowSin * 0.6) * windAmp;
      fy += (gx * this.flowSin * 0.6 + gy * this.flowCos) * windAmp;
      fz += gz * windAmp * 0.75;

      if (this.isRadial) {
        const dxC = px - Math.sin(t * 0.37 + this.phaseA) * 0.22;
        const dyC = py - Math.cos(t * 0.29 + this.phaseB) * 0.12;
        // Aspect-balanced elliptical radius keeps vortex billowing inside frame with cross-core weaving
        const ex = dxC / 1.02;
        const ey = dyC / 0.58;
        const eLen = Math.hypot(ex, ey) + 1e-4;
        const tangX = -ey / eLen;
        const tangY = ex / eLen;
        const twistMod = 0.55 + 0.65 * Math.cos(pz * 3.1 - t * 0.48 + this.phaseC);
        const orbitalSwirl = (0.36 + this.params.vortexStrength * 0.38) * twistMod * wRoost;
        fx += tangX * orbitalSwirl;
        fy += tangY * orbitalSwirl;
        if (eLen > 0.42) {
          const pullIn = (eLen - 0.42) * 2.85 * wRoost;
          fx -= (ex / eLen) * pullIn;
          fy -= (ey / eLen) * pullIn;
        }
        if (Math.abs(pz) > rimZ) fz -= Math.sign(pz) * (Math.abs(pz) - rimZ) * 4.2 * wRoost;
      } else {
        // Smooth edge bank inside wide sky envelope
        if (Math.abs(px) > rimX) fx -= Math.sign(px) * (Math.abs(px) - rimX) * 3.8 * wRoost;
        if (Math.abs(py) > rimY) fy -= Math.sign(py) * (Math.abs(py) - rimY) * 4.4 * wRoost;
        if (Math.abs(pz) > rimZ) fz -= Math.sign(pz) * (Math.abs(pz) - rimZ) * 4.2 * wRoost;

        // Gentle figure-8 lift pull toward broad loose corridor when birds drift far off center
        const corrDist = Math.hypot(px, py * 1.45);
        if (corrDist > 0.85) {
          const push = (corrDist - 0.85) * 0.9 * wRoost;
          fx -= (px / corrDist) * push;
          fy -= (py / corrDist) * push;
        }
      }

      // Autonomous predator falcon panic wave
      let panicBoost = 0;
      if (predActive) {
        const pdx = px - this.predX;
        const pdy = py - this.predY;
        const pdz = pz - this.predZ;
        const pd2 = pdx * pdx + pdy * pdy + pdz * pdz;
        if (pd2 < predR2 && pd2 > 1e-6) {
          const pd = Math.sqrt(pd2);
          const falloff = 1.0 - pd / predR;
          const push = falloff * falloff * mp.predatorStrength * 9.5;
          fx += (pdx / pd) * push;
          fy += (pdy / pd) * push;
          fz += (pdz / pd) * push;
          panicBoost = Math.max(panicBoost, falloff);
        }
      }

      // Interactive canvas Attractors (+) & Repellers (-)
      for (let a = 0; a < attractors.length; a++) {
        const node = attractors[a];
        const ndx = node.x - px;
        const ndy = node.y - py;
        const nr = Math.max(0.15, node.radius);
        const nd2 = ndx * ndx + ndy * ndy;
        if (nd2 < nr * nr && nd2 > 1e-5) {
          const nd = Math.sqrt(nd2);
          const atten = 1.0 - nd / nr;
          const f = atten * node.strength * 4.2;
          fx += (ndx / nd) * f;
          fy += (ndy / nd) * f;
          if (node.strength < 0) panicBoost = Math.max(panicBoost, atten * 0.75);
        }
      }

      // Typography safe-zone aerodynamic deflection
      if (safeZone && safeStrength > 0.02) {
        const sx = (px - safeZone.x) / Math.max(0.08, safeZone.rx);
        const sy = (py - safeZone.y) / Math.max(0.08, safeZone.ry);
        const sDist = Math.hypot(sx, sy);
        if (sDist < 1.25 && sDist > 1e-4) {
          const push = (1.25 - sDist) * safeStrength * 3.2;
          fx += (sx / sDist) * push;
          fy += (sy / sDist) * push;
        }
      }

      // Second-order inertial spin update (turns propagate as undamped traveling waves!)
      let sx = this.spinX[i] * inertiaDamp + fx * spinGain * dt;
      let sy = this.spinY[i] * inertiaDamp + fy * spinGain * dt;
      let sz = this.spinZ[i] * inertiaDamp + fz * spinGain * dt;
      const s2 = sx * sx + sy * sy + sz * sz;
      if (s2 > maxSpin2) {
        const scale = maxSpin / Math.sqrt(s2);
        sx *= scale;
        sy *= scale;
        sz *= scale;
      }
      this.spinX[i] = sx;
      this.spinY[i] = sy;
      this.spinZ[i] = sz;

      // Subtle aerodynamic dive/climb modulation: diving faster (-y), climbing slower (+y)
      let nvx = vx + sx * dt;
      let nvy = vy + (sy - 0.06) * dt * 0.92;
      let nvz = vz + sz * dt;

      const traitCruising = baseCruise * this.speedTraits[i];
      const gravityMod = 1.0 - Math.max(-0.22, Math.min(0.22, nvy * 0.25));
      const minSpd = traitCruising * 0.72;
      const maxSpd = traitCruising * 1.38 * gravityMod;
      const spd = Math.hypot(nvx, nvy, nvz) + 1e-5;
      const clampedSpd = Math.max(minSpd, Math.min(maxSpd, spd));
      const spdScale = clampedSpd / spd;
      nvx *= spdScale;
      nvy *= spdScale;
      nvz *= spdScale;

      this.velX[i] = nvx;
      this.velY[i] = nvy;
      this.velZ[i] = nvz;
      this.posX[i] = Math.max(-1.55, Math.min(1.55, px + nvx * dt));
      this.posY[i] = Math.max(-0.98, Math.min(0.98, py + nvy * dt));
      this.posZ[i] = Math.max(-0.9, Math.min(0.9, pz + nvz * dt));

      const spinMag = Math.min(1.0, Math.sqrt(Math.min(s2, maxSpin2)) / Math.max(0.1, maxSpin));
      const targetFlash = Math.max(panicBoost, Math.max(0, spinMag - 0.28) * 1.35);
      this.turnFlash[i] = this.turnFlash[i] * 0.88 + targetFlash * 0.12;
    }
  }

  private syncGpuBuffers(): void {
    const n = this.count;
    const safeZone = this.safeZone;
    const safeStrength = this.params.safeZoneStrength;

    for (let i = 0; i < n; i++) {
      const px = this.posX[i];
      const py = this.posY[i];
      const pz = this.posZ[i];
      const vx = this.velX[i];
      const vy = this.velY[i];

      this.gpuPositions[i * 3] = px;
      this.gpuPositions[i * 3 + 1] = py;
      this.gpuPositions[i * 3 + 2] = pz;

      const xyLen = Math.hypot(vx, vy) + 1e-5;
      this.gpuVelocities[i * 2] = vx / xyLen;
      this.gpuVelocities[i * 2 + 1] = vy / xyLen;

      const headingShift = 0.18 * (vx / xyLen);
      const tColor = Math.max(
        0,
        Math.min(1, 0.48 + px * 0.34 + py * 0.2 + headingShift + this.turnFlash[i] * 0.22),
      );

      let safeMask = 1.0;
      if (safeZone && safeStrength > 0.01) {
        const dx = (px - safeZone.x) / Math.max(0.08, safeZone.rx);
        const dy = (py - safeZone.y) / Math.max(0.08, safeZone.ry);
        const dist = Math.hypot(dx, dy);
        if (dist < 1.35) {
          const sm = Math.max(0, Math.min(1, (dist - 0.35) / 1.0));
          const eased = sm * sm * (3 - 2 * sm);
          safeMask = 1.0 - safeStrength * (1.0 - eased);
        }
      }

      const depthGain = 0.72 + (pz + 0.85) * 0.32;
      const energy = Math.max(
        0.05,
        Math.min(2.0, (0.72 + this.turnFlash[i] * 0.88) * depthGain * safeMask),
      );

      this.gpuAttributes[i * 4] = tColor;
      this.gpuAttributes[i * 4 + 1] = this.sizeSeeds[i];
      this.gpuAttributes[i * 4 + 2] = energy;
      this.gpuAttributes[i * 4 + 3] = this.wingPhases[i];
    }

    if (this.trailCount > 0) {
      const trailSpan = 0.016 + this.params.trailLength * 0.072;
      for (let t = 0; t < this.trailCount; t++) {
        const i = Math.min(n - 1, Math.floor((t * n) / this.trailCount));
        const hx = this.posX[i];
        const hy = this.posY[i];
        const dirX = this.gpuVelocities[i * 2];
        const dirY = this.gpuVelocities[i * 2 + 1];
        const tCol = this.gpuAttributes[i * 4];
        const alpha = Math.min(1.0, this.gpuAttributes[i * 4 + 2] * 0.34);

        const baseV = t * 2;
        this.gpuTrailPositions[baseV * 2] = hx - dirX * trailSpan;
        this.gpuTrailPositions[baseV * 2 + 1] = hy - dirY * trailSpan;
        this.gpuTrailAttributes[baseV * 2] = Math.max(0, tCol - 0.06);
        this.gpuTrailAttributes[baseV * 2 + 1] = 0.0;

        this.gpuTrailPositions[(baseV + 1) * 2] = hx;
        this.gpuTrailPositions[(baseV + 1) * 2 + 1] = hy;
        this.gpuTrailAttributes[(baseV + 1) * 2] = tCol;
        this.gpuTrailAttributes[(baseV + 1) * 2 + 1] = alpha;
      }
    }
  }
}

/**
 * Create a live deterministic Starling Murmuration SimulationData bundle
 * compatible with SplashRenderer and offline MP4/PNG export.
 */
export function generateMurmurationSimulation(params: SimParams): SimulationData {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const engine = new MurmurationEngine(params);

  // Subtle guiding curves tracing atmospheric wind lanes behind the flock
  const curveCount = Math.max(1, Math.round(params.guidingCurves));
  const steps = 90;
  const segs = steps - 1;
  const curveVertexCount = curveCount * segs * 2;
  const curvePositions = new Float32Array(curveVertexCount * 2);
  const curveAttributes = new Float32Array(curveVertexCount * 2);
  const curveRng = createPRNG(`${params.seed}-murmuration-lanes`);
  const baseDeg =
    params.composition === 'horizontal-flow' || params.flowDirection === 'horizontal'
      ? params.flowAngle * 0.5
      : params.composition === 'vertical-flow' || params.flowDirection === 'vertical'
        ? 90 + params.flowAngle * 0.5
        : 14 + params.flowAngle * 0.7;
  const rad = (baseDeg * Math.PI) / 180;
  const cDirX = Math.cos(rad);
  const cDirY = Math.sin(rad);
  const cPerpX = -cDirY;
  const cPerpY = cDirX;
  const isRadial = params.composition === 'radial-flow' || params.flowDirection === 'radial';

  let cPtr = 0;
  for (let c = 0; c < curveCount; c++) {
    const laneOffset = curveCount === 1 ? 0 : (c / (curveCount - 1)) * 2 - 1;
    const lanePhase = curveRng.range(0, Math.PI * 2);
    const baseAmp = 0.08 + params.curvature * 0.14;

    const ptsX = new Float32Array(steps);
    const ptsY = new Float32Array(steps);
    const ptsT = new Float32Array(steps);
    const ptsA = new Float32Array(steps);

    for (let j = 0; j < steps; j++) {
      const frac = j / (steps - 1);
      if (isRadial) {
        const theta = frac * Math.PI * 2;
        const r = 0.48 + laneOffset * 0.22 + Math.sin(theta * 3 + lanePhase) * 0.05;
        ptsX[j] = Math.cos(theta) * r * 1.25;
        ptsY[j] = Math.sin(theta) * r * 0.74;
        ptsT[j] = 0.5 + 0.4 * Math.cos(theta);
        ptsA[j] = 0.26;
      } else {
        const u = (frac * 2 - 1) * 1.28;
        const v = laneOffset * 0.42 + Math.sin(u * 2.2 + lanePhase) * baseAmp;
        ptsX[j] = u * cDirX + v * cPerpX;
        ptsY[j] = u * cDirY + v * cPerpY;
        ptsT[j] = frac;
        ptsA[j] = 0.26 * Math.sin(frac * Math.PI);
      }
    }

    for (let j = 0; j < segs; j++) {
      curvePositions[cPtr * 2] = ptsX[j];
      curvePositions[cPtr * 2 + 1] = ptsY[j];
      curveAttributes[cPtr * 2] = ptsT[j];
      curveAttributes[cPtr * 2 + 1] = ptsA[j];
      cPtr++;

      curvePositions[cPtr * 2] = ptsX[j + 1];
      curvePositions[cPtr * 2 + 1] = ptsY[j + 1];
      curveAttributes[cPtr * 2] = ptsT[j + 1];
      curveAttributes[cPtr * 2 + 1] = ptsA[j + 1];
      cPtr++;
    }
  }

  const fieldGrid = new Float32Array(FIELD_GRID_W * FIELD_GRID_H * 2);
  for (let i = 0; i < FIELD_GRID_W * FIELD_GRID_H; i++) {
    fieldGrid[i * 2] = cDirX;
    fieldGrid[i * 2 + 1] = cDirY;
  }

  const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();

  return {
    particleCount: engine.count,
    positions: engine.gpuPositions,
    velocities: engine.gpuVelocities,
    attributes: engine.gpuAttributes,
    trailPositions: engine.gpuTrailPositions,
    trailAnchors: new Float32Array(engine.trailVertexCount * 3),
    trailAttributes: engine.gpuTrailAttributes,
    trailVertexCount: engine.trailVertexCount,
    curvePositions,
    curveAttributes,
    curveVertexCount,
    fieldGrid,
    fieldGridWidth: FIELD_GRID_W,
    fieldGridHeight: FIELD_GRID_H,
    murmuration: {
      engine,
      wingBeat: engine.mParams.wingBeat,
    },
    computeTimeMs: Math.round((t1 - t0) * 10) / 10,
  };
}
