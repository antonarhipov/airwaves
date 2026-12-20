import { describe, expect, it } from 'vitest';
import { STUDIO_PRESETS } from '../types/presets';
import { runSimulation } from './particleSim';

describe('Starling Murmuration Boids Simulation', () => {
  it('generates deterministic initial buffers and deterministic flight advancement for the same seed', () => {
    const dusk = STUDIO_PRESETS.find((p) => p.id === 'murmuration-dusk');
    expect(dusk).toBeDefined();

    const params = { ...dusk!.config.sim, particleCount: 1800 };
    const simA = runSimulation(params);
    const simB = runSimulation(params);

    expect(simA.murmuration).toBeDefined();
    expect(simA.particleCount).toBe(1800);
    expect(simA.positions).toEqual(simB.positions);
    expect(simA.velocities).toEqual(simB.velocities);
    expect(simA.attributes).toEqual(simB.attributes);
    expect(simA.trailVertexCount).toBeGreaterThan(0);

    simA.murmuration!.engine.advance(0.4);
    simB.murmuration!.engine.advance(0.4);
    expect(simA.positions).toEqual(simB.positions);
    expect(simA.velocities).toEqual(simB.velocities);
  });

  it('snapshots and restores live Boids flock state cleanly for offline exports', () => {
    const vortex = STUDIO_PRESETS.find((p) => p.id === 'murmuration-vortex');
    expect(vortex).toBeDefined();

    const sim = runSimulation({ ...vortex!.config.sim, particleCount: 1200 });
    const engine = sim.murmuration!.engine;
    const saved = engine.snapshot();
    const initialPos = new Float32Array(sim.positions);

    engine.advance(1.2);
    expect(sim.positions).not.toEqual(initialPos);

    engine.restore(saved);
    expect(sim.positions).toEqual(initialPos);
    expect(engine.getTimeSec()).toBe(saved.simTimeSec);
  });

  it('keeps coordinates, velocities, and trails finite across preset modes over multi-second flight', () => {
    for (const id of ['murmuration-dusk', 'murmuration-vortex'] as const) {
      const preset = STUDIO_PRESETS.find((p) => p.id === id)!;
      const sim = runSimulation({ ...preset.config.sim, particleCount: 1500 });
      sim.murmuration!.engine.advance(2.0);

      for (let i = 0; i < sim.positions.length; i++) {
        expect(Number.isFinite(sim.positions[i])).toBe(true);
      }
      for (let i = 0; i < sim.particleCount; i++) {
        const vx = sim.velocities[i * 2];
        const vy = sim.velocities[i * 2 + 1];
        expect(Math.hypot(vx, vy)).toBeCloseTo(1.0, 2);
      }
      for (let i = 0; i < sim.trailPositions.length; i++) {
        expect(Number.isFinite(sim.trailPositions[i])).toBe(true);
      }
    }

    const noTrails = runSimulation({
      ...STUDIO_PRESETS.find((p) => p.id === 'murmuration-dusk')!.config.sim,
      particleCount: 800,
      trailLength: 0,
    });
    expect(noTrails.trailVertexCount).toBe(0);
  });

  it('sustains multi-directional wave diversity over sustained flight without collapsing to one heading', () => {
    const dusk = STUDIO_PRESETS.find((p) => p.id === 'murmuration-dusk')!;
    const sim = runSimulation({ ...dusk.config.sim, particleCount: 1600 });
    const engine = sim.murmuration!.engine;

    engine.advance(3.5);

    // Measure flock polarization order parameter |mean(v_hat)|: real flocks sustain waves (< 0.85) rather than locking at 1.0
    let sumVx = 0;
    let sumVy = 0;
    let minX = Infinity;
    let maxX = -Infinity;
    for (let i = 0; i < sim.particleCount; i++) {
      sumVx += sim.velocities[i * 2];
      sumVy += sim.velocities[i * 2 + 1];
      minX = Math.min(minX, sim.positions[i * 3]);
      maxX = Math.max(maxX, sim.positions[i * 3]);
    }
    const polarization = Math.hypot(sumVx, sumVy) / sim.particleCount;
    expect(polarization).toBeLessThan(0.85);
    expect(maxX - minX).toBeGreaterThan(0.8);
  });
});
