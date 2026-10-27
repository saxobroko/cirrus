import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  // Android package. iOS native bundle id is io.github.saxonbrooker.cirrus (Xcode).
  appId: 'io.github.errnoresponse.cirrus',
  appName: 'Cirrus',
  webDir: 'dist',
  // Allow the WebView to call your self-hosted Cirrus API (any host)
  server: {
    // Capacitor sets NSAllowsLocalNetworking-compatible cleartext for LAN HTTP.
    // Do not re-enable global NSAllowsArbitraryLoads in Info.plist (App Review).
    cleartext: true,
    // Restrict if you only ever open known hosts; '*' needed for user-entered server URLs.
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
      style: 'DARK',
      // Draw under the status bar; CSS env(safe-area-inset-*) handles padding
      overlaysWebView: true,
      backgroundColor: '#05070d',
    },
  },
  ios: {
    // 'never' = WebView fills the full screen (under notch / home indicator).
    // Safe areas are applied in CSS via env(safe-area-inset-*), not by WKWebView.
    // 'automatic' double-pads with our CSS and leaves unused bands at the edges.
    contentInset: 'never',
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
