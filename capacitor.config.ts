import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'io.github.errnoresponse.cirrus',
  appName: 'Cirrus',
  webDir: 'dist',
  // Allow the WebView to call your self-hosted Cirrus API (any host)
  server: {
    // Permit http:// LAN addresses during setup / home-lab use
    cleartext: true,
    allowNavigation: ['*'],
  },
  plugins: {
    // Route window.fetch through native HTTP on iOS/Android so requests with
    // CF-Access-Client-Id/Secret are not blocked by browser CORS preflight
    // (Cloudflare Access rejects OPTIONS without those headers).
    CapacitorHttp: {
      enabled: true,
    },
    SplashScreen: {
      launchShowDuration: 0,
    },
    StatusBar: {
      style: 'Dark',
      backgroundColor: '#111111',
    },
  },
  ios: {
    // Prefer content inset behaviour that respects safe areas
    contentInset: 'automatic',
    allowsLinkPreview: false,
  },
  android: {
    allowMixedContent: true,
    backgroundColor: '#0b0d12',
    // WebView media without extra gesture on modern Android
    // (still subject to browser autoplay policy for unmuted starts after user tap)
  },
};

export default config;
