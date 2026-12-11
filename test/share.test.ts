import { describe, expect, it } from 'vitest';
import type { Site } from '../src/worker/env';
import { anonymizeOverview, anonymizeRealtime, newShareToken, sharedSite } from '../src/worker/share';

describe('public dashboards', () => {
  it('only exposes harmless site fields', () => {
    const site: Site = {
      id: 'abc', name: 'ShipKit', domain: 'shipkit.dev', timezone: 'UTC', currency: 'USD', api_key: 'ml_secret',
      dodo_webhook_secret: 'whsec_1', stripe_webhook_secret: 'whsec_2', polar_webhook_secret: 'whsec_3', created_at: 1, share_token: 'tok',
    };
    expect(sharedSite(site)).toEqual({ id: 'abc', name: 'ShipKit', domain: 'shipkit.dev', timezone: 'UTC', currency: 'USD', created_at: 1 });
  });

  it('strips customer names and visitor links from the chart', () => {
    const o = anonymizeOverview({ series: [{ customers: [{ id: 'p1', visitor: 'v1', name: 'jane@acme.com', amount: 100 }] }] });
    expect(o.series[0].customers[0]).toEqual({ id: 'c0-0', visitor: null, name: null, amount: 100 });
  });

  it('strips identity, spend and exact location from the live map', async () => {
    const r = await anonymizeRealtime(
      {
        visitors: [{ visitor_id: 'v1', session_id: 's1', spent: 900, name: 'Jane', email: 'jane@acme.com', country: 'FR', lat: 48.85661, lon: 2.35222 }],
        feed: [{ id: 'p1', visitor_id: 'v1', name: 'jane@acme.com', amount: 5, lat: 48.85661, lon: 2.35222 }],
      },
      'salt',
    );
    const v = r.visitors[0];
    expect(v).toMatchObject({ session_id: null, spent: 0, name: null, email: null, country: 'FR', lat: 48.9, lon: 2.4 });
    expect(v.visitor_id).toMatch(/^x[0-9a-f]{16}$/);
    expect(r.feed[0]).toMatchObject({ visitor_id: v.visitor_id, name: null, amount: 5, lat: 48.9, lon: 2.4 });
    const other = await anonymizeRealtime({ visitors: [{ visitor_id: 'v1' }], feed: [] }, 'other-link');
    expect(other.visitors[0].visitor_id).not.toBe(v.visitor_id);
  });

  it('issues long random tokens', () => {
    const t = newShareToken();
    expect(t).toMatch(/^[a-z0-9]{32}$/);
    expect(newShareToken()).not.toBe(t);
  });
});
