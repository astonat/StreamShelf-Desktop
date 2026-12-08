# StreamShelf Desktop v2.0 — Full-Fledged Boxshelf Studio Edition

## What's New in v2.0
1. **Upgraded VAFT Dual-Stream Ad Shield (Fixes Leaking Twitch & YouTube Ads):**
   - Fixed the HLS ad-stripper bug where `.ts` commercial segments inside `#EXT-X-DATERANGE` / `#EXT-X-SCTE35-OUT` windows still passed through.
   - Added **Dual-Stream Auto-Swap**: during a Twitch commercial break, the local HLS proxy swaps seamlessly to a clean `embed`/`popout`/`autoplay` backup stream until the ad ends, plus a 4-proxy chain (`eu.luminous.dev`, `eu2.perfprod.com`, `lb-eu.cdn-perfprod.com`, `as.luminous.dev`).
   - Expanded AdSense / YouTube / Twitch network blocker + YouTube anti-adblock modal dismissal + Twitch Webview automatic ad-muting + live **Ads Blocked** telemetry counter.
2. **Collapsible Twitch-Style Live Sidebar (`B`):**
   - Always-accessible left rail showing all your **Followed Live Channels** + **Starred Favorites** with avatars, live viewer counts, category, and 1-click Watch / `+Q` / `+C`.
3. **True Multi-View Theater (`Single` | `2-Up` | `4-Up Quad`):**
   - Watch up to 4 queued Twitch/YouTube streams simultaneously with 1-click **Focus Audio** (unmutes the selected stream, mutes the rest, and syncs Chatterino chat to it).
4. **VODs & Clips Slide-Over Drawer:**
   - Browse and play any streamer's recent **Past Broadcasts (VODs)** and **Top Clips** right inside StreamShelf.
5. **Pro Player Controls (Alt HLS):**
   - **200% WebAudio Volume Booster**, **Audio-Only Mode**, **Picture-in-Picture (`PiP`)**, **1-Click PNG Screenshot Capture**, **Live Stream Uptime**, **Always-on-Top Window Pin**, and **Fullscreen (`F`)**.
6. **Real PurpleTV Channel Points Auto-Claim:**
   - Automatically claims `+50` Twitch bonus chests via GQL while watching and tracks your live balance & claimed points.
7. **Chatterino Power-Ups:**
   - **Tab-Completion** for `@usernames` and `7TV/BTTV/FFZ` emotes, **Up/Down** command history, **Chat Search & Mentions-Only filter**, **Clickable Links**, and **User Message History** inside the User Mod Card.
8. **Live Go-Live Desktop Notifications + Boxshelf Toasts:**
   - Automatic native Windows alerts whenever a followed or favorited streamer goes live—click the alert to jump straight into Theater.
