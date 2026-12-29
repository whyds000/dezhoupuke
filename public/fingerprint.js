'use strict';

(function (global) {
  const STORAGE_KEY = 'minimal_holdem_fp_v1';

  function getCanvasSignature() {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 220;
      canvas.height = 48;
      const ctx = canvas.getContext('2d');
      if (!ctx) return 'no-canvas';
      ctx.textBaseline = 'top';
      ctx.font = '14px Arial, sans-serif';
      ctx.fillStyle = '#f3f4f6';
      ctx.fillRect(0, 0, 220, 48);
      ctx.fillStyle = '#111827';
      ctx.fillText('MinimalHoldem-FP-♠♥♣♦', 6, 8);
      ctx.strokeStyle = '#dc2626';
      ctx.beginPath();
      ctx.arc(180, 24, 14, 0, Math.PI * 2);
      ctx.stroke();
      return canvas.toDataURL();
    } catch {
      return 'canvas-err';
    }
  }

  function getWebGLSignature() {
    try {
      const canvas = document.createElement('canvas');
      const gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
      if (!gl) return 'no-webgl';
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      if (!dbg) return 'webgl-basic';
      const vendor = gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) || '';
      const renderer = gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || '';
      return `${vendor}|${renderer}`;
    } catch {
      return 'webgl-err';
    }
  }

  function fnv1aHex(str) {
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < str.length; i++) {
      const ch = str.charCodeAt(i);
      h1 ^= ch;
      h1 = Math.imul(h1, 0x01000193);
      h2 ^= ch + i;
      h2 = Math.imul(h2, 0x85ebca6b);
    }
    return (
      (h1 >>> 0).toString(16).padStart(8, '0') +
      (h2 >>> 0).toString(16).padStart(8, '0')
    );
  }

  async function sha256Hex(input) {
    if (global.crypto && global.crypto.subtle && global.TextEncoder) {
      try {
        const bytes = new TextEncoder().encode(input);
        const digest = await global.crypto.subtle.digest('SHA-256', bytes);
        return Array.from(new Uint8Array(digest))
          .map((b) => b.toString(16).padStart(2, '0'))
          .join('')
          .slice(0, 24);
      } catch {
        // Fallback for non-HTTPS LAN access
      }
    }
    return fnv1aHex(input) + fnv1aHex(input.split('').reverse().join('')).slice(0, 8);
  }

  async function getBrowserFingerprint() {
    try {
      const cached = global.localStorage.getItem(STORAGE_KEY);
      if (cached && cached.length >= 12) {
        return cached;
      }
    } catch {
      // ignore storage errors
    }

    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    const traits = [
      navigator.userAgent || '',
      navigator.language || '',
      String(navigator.hardwareConcurrency || ''),
      String(screen.width) + 'x' + String(screen.height) + 'x' + String(screen.colorDepth),
      tz,
      getCanvasSignature(),
      getWebGLSignature(),
    ].join('||');

    const fp = 'fp_' + (await sha256Hex(traits));

    try {
      global.localStorage.setItem(STORAGE_KEY, fp);
    } catch {
      // ignore
    }
    return fp;
  }

  global.getBrowserFingerprint = getBrowserFingerprint;
})(window);
