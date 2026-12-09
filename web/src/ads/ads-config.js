/**
 * SilentCut Studio — Google AdSense Configuration (Web Public Mode Only)
 *
 * Single explicit source of truth for AdSense publisher and unit configuration.
 * - Electron desktop mode NEVER loads ads or makes external requests.
 * - Offline file:// mode NEVER loads ads.
 * - Auto Ads activate automatically via publisherId on approved public HTTPS hosts.
 * - Manual slots only initialize when a non-empty AdSense slot ID is supplied here;
 *   empty slot IDs collapse cleanly with zero invalid requests or empty boxes.
 */

export const ADS_CONFIG = Object.freeze({
  publisherId: 'ca-pub-9236563851006355',
  autoAdsEnabled: true,
  slots: Object.freeze({
    editorialTop: '',
    editorialBottom: '',
    guideInline: '',
  }),
});
