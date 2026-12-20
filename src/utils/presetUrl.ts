import type { StudioPreset } from '../types/config';

export interface ResolvedLocationPreset {
  preset: StudioPreset;
  matchedFromUrl: boolean;
  hideControls: boolean;
  seedOverride?: string;
}

/**
 * Parse `?preset=<id>` (with fallback to `#preset=<id>` or `#<id>`) plus optional
 * `&controls=0` / `&embed=1` and `&seed=<seed>` overrides against `STUDIO_PRESETS`.
 */
export function resolvePresetFromLocation(
  presets: readonly StudioPreset[],
  search: string,
  hash = '',
): ResolvedLocationPreset {
  const queryParams = new URLSearchParams(search);
  const rawHash = hash.startsWith('#') ? hash.slice(1) : hash;
  const hashParams = new URLSearchParams(rawHash.includes('=') ? rawHash : '');

  const queryPreset = queryParams.get('preset')?.trim();
  const hashPreset = hashParams.get('preset')?.trim() || (!rawHash.includes('=') ? rawHash.trim() : '');
  const candidateId = queryPreset || hashPreset;

  const matched = candidateId ? presets.find((p) => p.id === candidateId) : undefined;
  const preset = matched ?? presets[0];

  const controlsParam = queryParams.get('controls') ?? hashParams.get('controls');
  const embedParam = queryParams.get('embed') ?? hashParams.get('embed');
  const hideControls = controlsParam === '0' || controlsParam === 'false' || embedParam === '1';

  const rawSeed = queryParams.get('seed') ?? hashParams.get('seed');
  const seedOverride = rawSeed && rawSeed.trim().length > 0 ? rawSeed.trim().slice(0, 48) : undefined;

  return {
    preset,
    matchedFromUrl: Boolean(matched),
    hideControls,
    seedOverride,
  };
}

/** Construct a canonical shareable URL pointing directly to `presetId`. */
export function buildPresetShareUrl(currentHref: string, presetId: string): string {
  const url = new URL(currentHref);
  url.searchParams.set('preset', presetId);
  url.searchParams.delete('seed');
  url.hash = '';
  return url.toString();
}

/** Synchronize `?preset=<id>` in the browser address bar without creating history spam. */
export function syncUrlPreset(presetId: string | null): void {
  if (typeof window === 'undefined' || !window.history?.replaceState) return;
  const url = new URL(window.location.href);
  if (presetId) {
    url.searchParams.set('preset', presetId);
  } else {
    url.searchParams.delete('preset');
  }
  if (url.hash && url.hash.includes('preset')) {
    url.hash = '';
  }
  const next = `${url.pathname}${url.search}${url.hash}`;
  window.history.replaceState(null, '', next);
}

/** Copy text using Clipboard API with a DOM textarea fallback for non-secure contexts. */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback.
    }
  }
  if (typeof document === 'undefined') return false;
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    textarea.remove();
    return ok;
  } catch {
    return false;
  }
}
