export const MURMURATION_TRAIL_VERTEX_SHADER = /* glsl */ `
  attribute vec2 aPosition;
  attribute vec2 aLineAttr; // x: tColor, y: alpha

  uniform float uAspect;

  varying float vT;
  varying float vAlpha;
  varying float vIsTrail;

  void main() {
    vT = aLineAttr.x;
    vAlpha = aLineAttr.y;
    vIsTrail = 1.0;

    gl_Position = vec4((aPosition.x / max(0.3, uAspect)) * 1.25, aPosition.y * 1.15, 0.0, 1.0);
  }
`;

export const MURMURATION_VERTEX_SHADER = /* glsl */ `
  attribute vec3 aOffset;   // live bird (x, y, z)
  attribute vec2 aVelocity; // unit flight direction in screen XY
  attribute vec4 aAttr;     // (tColor, sizeSeed, energy, wingPhase)

  uniform float uAspect;
  uniform vec2 uResolution;
  uniform float uTime;
  uniform float uAnimate;
  uniform float uDofStrength;
  uniform float uFocalPlane;
  uniform float uParticleSize;
  uniform float uWingBeat;

  varying vec2 vQuadUv;
  varying float vT;
  varying float vEnergy;
  varying float vCoc;
  varying float vFlap;

  void main() {
    vQuadUv = position.xy;
    vT = aAttr.x;
    vEnergy = aAttr.z;

    float z = aOffset.z;
    float coc = abs(z - uFocalPlane) * uDofStrength;
    vCoc = coc;

    float wingOsc = uAnimate > 0.5 ? sin(aAttr.w + uTime * 36.0) : sin(aAttr.w);
    vFlap = wingOsc * clamp(uWingBeat, 0.0, 2.0);

    float scaleRef = uResolution.y / 1080.0;
    float persp = clamp(1.0 + z * 0.45, 0.55, 1.55);
    float basePx = aAttr.y * uParticleSize * 4.4 * scaleRef * persp;
    float radiusPx = clamp(basePx * (1.0 + coc * 1.65), 1.6 * scaleRef, 42.0 * scaleRef);

    vec2 dir = normalize(aVelocity + vec2(0.0001));
    vec2 perp = vec2(-dir.y, dir.x);
    vec2 localQuad = dir * position.x + perp * position.y;

    vec2 ndcCenter = vec2((aOffset.x / max(0.3, uAspect)) * 1.25, aOffset.y * 1.15);
    vec2 ndcOffset = (localQuad * radiusPx * 2.0) / uResolution;

    gl_Position = vec4(ndcCenter + ndcOffset, 0.0, 1.0);
  }
`;

export const MURMURATION_FRAGMENT_SHADER = /* glsl */ `
  precision highp float;

  uniform vec3 uColor0;
  uniform vec3 uColor1;
  uniform vec3 uColor2;
  uniform vec3 uColor3;
  uniform float uBrightness;
  uniform float uTransparency;
  uniform float uDensityNorm;
  uniform float uWingBeat;

  varying vec2 vQuadUv;
  varying float vT;
  varying float vEnergy;
  varying float vCoc;
  varying float vFlap;

  vec3 samplePalette(float t) {
    float x = clamp(t, 0.0, 1.0) * 3.0;
    if (x < 1.0) return mix(uColor0, uColor1, x);
    if (x < 2.0) return mix(uColor1, uColor2, x - 1.0);
    return mix(uColor2, uColor3, x - 2.0);
  }

  void main() {
    float r2 = dot(vQuadUv, vQuadUv);
    if (r2 > 1.0) discard;
    float r = sqrt(r2);

    // Swept-wing starling silhouette aligned along quad +X heading
    float span = clamp(0.86 - 0.34 * abs(vFlap) * min(1.0, uWingBeat), 0.38, 0.92);
    float normY = abs(vQuadUv.y) / span;
    float wingSweepX = 0.08 - 0.56 * normY;
    float chord = mix(0.28, 0.07, normY);
    float dWing = abs(vQuadUv.x - wingSweepX) / max(0.04, chord);
    float wingMask = smoothstep(1.15, 0.35, dWing) * smoothstep(1.05, 0.72, normY);

    // Slender aerodynamic fuselage along +X
    float dBodyY = abs(vQuadUv.y) / max(0.06, 0.16 * (1.0 - vQuadUv.x * vQuadUv.x * 0.55));
    float dBodyX = abs(vQuadUv.x - 0.04) / 0.58;
    float bodyMask = smoothstep(1.05, 0.25, max(dBodyY, dBodyX));

    float birdShape = max(wingMask, bodyMask);
    float bokehDisc = smoothstep(1.0, 0.45, r) * (0.34 + 0.22 * smoothstep(0.45, 0.85, r));
    float blurBlend = clamp(vCoc * 0.78, 0.0, 1.0);
    float profile = mix(birdShape, bokehDisc, blurBlend);

    float areaDamp = 1.0 / (1.0 + vCoc * vCoc * 1.65);
    float turnHighlight = max(0.0, vEnergy - 1.05) * 0.34;
    float intensity = profile * areaDamp * (0.28 + 0.56 * vEnergy) * max(0.55, uDensityNorm);

    vec3 baseCol = samplePalette(vT);
    vec3 col = mix(baseCol, vec3(1.0, 0.97, 0.93), clamp(turnHighlight, 0.0, 0.45));

    float alpha = clamp(intensity * uTransparency, 0.0, 1.0);
    if (alpha < 0.004) discard;

    gl_FragColor = vec4(col * uBrightness * intensity, alpha);
  }
`;
