'use client';

import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';

interface Site {
  id: string;
  name: string;
  schema_name: string;
  domains: string[];
  created_at: string;
}

/**
 * Sites dashboard (main site only): lists every site and creates new ones.
 * Each site opens its own editor on its own domain; with AUTH_COOKIE_DOMAIN set
 * the same login works on all of them.
 */
export default function SitesPage() {
  const [sites, setSites] = useState<Site[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [domain, setDomain] = useState('');
  const [creating, setCreating] = useState(false);
  const [extraDomain, setExtraDomain] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    const res = await fetch('/ycode/api/sites');
    const json = await res.json();
    if (!res.ok) {
      setError(json.error || 'Failed to load sites');
      setSites([]);
      return;
    }
    setSites(json.data);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function create() {
    setCreating(true);
    setError(null);
    try {
      const res = await fetch('/ycode/api/sites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, domain }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to create site');
      setName('');
      setDomain('');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to create site');
    } finally {
      setCreating(false);
    }
  }

  async function openEditor(schema: string | null) {
    setError(null);
    const res = await fetch('/ycode/api/sites/select', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ schema_name: schema }),
    });
    if (!res.ok) {
      const json = await res.json().catch(() => ({}));
      setError(json.error || 'Failed to select site');
      return;
    }
    window.location.href = '/ycode';
  }

  async function addDomain(schema: string) {
    setError(null);
    const res = await fetch('/ycode/api/sites', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ schema_name: schema, domain: extraDomain[schema] || '' }),
    });
    const json = await res.json();
    if (!res.ok) {
      setError(json.error || 'Failed to add domain');
      return;
    }
    setExtraDomain((prev) => ({ ...prev, [schema]: '' }));
    await load();
  }

  return (
    <div className="mx-auto max-w-3xl p-8 flex flex-col gap-8">
      <div>
        <h1 className="text-2xl font-semibold">Sites</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Each site has its own pages, assets and settings. You edit all of them from this address with a single
          login; pick the site to edit below. To publish a site on its own domain, add the domain to the site and
          point the domain to this app.
        </p>
      </div>

      {error && <div className="rounded-md border border-red-500/40 bg-red-500/10 p-3 text-sm">{error}</div>}

      <div className="flex flex-col gap-3 rounded-lg border p-4">
        <h2 className="font-medium">New site</h2>
        <Input
          placeholder="Site name"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <Input
          placeholder="Domain where it will be published, e.g. site2.example.com"
          value={domain}
          onChange={(e) => setDomain(e.target.value)}
        />
        <div>
          <Button onClick={create} disabled={creating || !name || !domain}>
            {creating ? <Spinner /> : 'Create site'}
          </Button>
        </div>
      </div>

      <div className="flex flex-col gap-3">
        <h2 className="font-medium">Your sites</h2>
        {sites === null && <Spinner />}
        <div className="rounded-lg border p-4 flex items-center justify-between">
          <div className="font-medium">Main site</div>
          <Button variant="outline" onClick={() => openEditor(null)}>Open editor</Button>
        </div>
        {sites?.map((site) => (
          <div key={site.id} className="rounded-lg border p-4 flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <div className="font-medium">{site.name}</div>
              <Button variant="outline" onClick={() => openEditor(site.schema_name)}>Open editor</Button>
            </div>
            <div className="flex flex-col gap-1">
              {site.domains.map((d) => (
                <a
                  key={d}
                  className="text-sm underline"
                  href={`https://${d}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  {d}
                </a>
              ))}
            </div>
            <div className="flex gap-2">
              <Input
                placeholder="Add another domain"
                value={extraDomain[site.schema_name] || ''}
                onChange={(e) => setExtraDomain((prev) => ({ ...prev, [site.schema_name]: e.target.value }))}
              />
              <Button variant="outline" onClick={() => addDomain(site.schema_name)}>Add</Button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
