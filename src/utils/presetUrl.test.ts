import { describe, expect, it } from 'vitest';
import { STUDIO_PRESETS } from '../types/presets';
import { buildPresetShareUrl, resolvePresetFromLocation } from './presetUrl';

describe('presetUrl helpers', () => {
  it('resolves valid ?preset=<id> links and falls back safely for unknown IDs', () => {
    const murm = resolvePresetFromLocation(STUDIO_PRESETS, '?preset=murmuration-dusk');
    expect(murm.matchedFromUrl).toBe(true);
    expect(murm.preset.id).toBe('murmuration-dusk');
    expect(murm.hideControls).toBe(false);

    const landscape = resolvePresetFromLocation(
      STUDIO_PRESETS,
      '?preset=landscape-champagne-wave&controls=0&seed=CUSTOM-42',
    );
    expect(landscape.matchedFromUrl).toBe(true);
    expect(landscape.preset.id).toBe('landscape-champagne-wave');
    expect(landscape.hideControls).toBe(true);
    expect(landscape.seedOverride).toBe('CUSTOM-42');

    const fallback = resolvePresetFromLocation(STUDIO_PRESETS, '?preset=non-existent');
    expect(fallback.matchedFromUrl).toBe(false);
    expect(fallback.preset.id).toBe(STUDIO_PRESETS[0].id);
  });

  it('supports hash deep links and builds clean canonical share URLs', () => {
    const hashPreset = resolvePresetFromLocation(STUDIO_PRESETS, '', '#preset=murmuration-vortex');
    expect(hashPreset.matchedFromUrl).toBe(true);
    expect(hashPreset.preset.id).toBe('murmuration-vortex');

    const bareHash = resolvePresetFromLocation(STUDIO_PRESETS, '', '#landscape-neon-wave');
    expect(bareHash.matchedFromUrl).toBe(true);
    expect(bareHash.preset.id).toBe('landscape-neon-wave');

    expect(
      buildPresetShareUrl('https://antonarhipov.github.io/airwaves/#preset=old', 'murmuration-dusk'),
    ).toBe('https://antonarhipov.github.io/airwaves/?preset=murmuration-dusk');
  });
});
