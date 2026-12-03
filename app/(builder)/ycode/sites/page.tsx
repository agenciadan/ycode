'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import Icon from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';

interface DomainView {
  domain: string;
  connected: boolean;
}

interface SiteView {
  id: string;
  name: string;
  schema_name: string;
  is_main: boolean;
  domains: DomainView[];
}

interface Meta {
  routing_enabled: boolean;
  server_ips: string[];
  editor_host: string | null;
}

interface DomainStatus {
  domain: string;
  dns: { ok: boolean; found: string[]; expected: string[]; cname: string | null };
  connected: boolean;
  routing_enabled: boolean;
  ssl: { state: 'none' | 'pending' | 'ok' | 'error'; message?: string };
  online: boolean;
  conflict?: boolean;
}

const POLL_MS = 15_000;

async function api<T>(url: string, method: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || 'Algo deu errado');
  return json as T;
}

function CopyValue({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="inline-flex items-center gap-1.5 rounded-md border bg-muted/50 px-2 py-1 font-mono text-xs hover:bg-muted"
      onClick={async () => {
        await navigator.clipboard.writeText(value);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
      title="Copiar"
    >
      {value}
      <Icon name={copied ? 'check' : 'copy'} className="size-3" />
    </button>
  );
}

function StatusBadge({ status }: { status?: DomainStatus }) {
  if (!status) {
    return <Badge variant="outline"><Spinner className="size-3" /> Verificando</Badge>;
  }
  if (status.online) return <Badge variant="green"><Icon name="lock" className="size-3" /> Online com SSL</Badge>;
  if (status.conflict) return <Badge variant="destructive">Em uso por outro app</Badge>;
  if (!status.connected) {
    return <Badge variant="outline" className="border-amber-500/50 text-amber-600">Aguardando DNS</Badge>;
  }
  if (status.ssl.state === 'error') return <Badge variant="destructive">Atenção</Badge>;
  return (
    <Badge variant="outline" className="border-amber-500/50 text-amber-600">
      <Spinner className="size-3" /> Emitindo SSL
    </Badge>
  );
}

function Step({ ok, title, detail }: { ok: boolean | null; title: string; detail?: string }) {
  return (
    <div className="flex items-start gap-2 text-sm">
      <span className="mt-0.5">
        {ok === null ? <Spinner className="size-3.5" /> : (
          <Icon
            name={ok ? 'check-circle' : 'circle'}
            className={`size-3.5 ${ok ? 'text-green-600' : 'text-muted-foreground'}`}
          />
        )}
      </span>
      <div>
        <div className="font-medium">{title}</div>
        {detail && <div className="text-xs text-muted-foreground">{detail}</div>}
      </div>
    </div>
  );
}

function dnsDetail(status: DomainStatus | undefined): string | undefined {
  if (!status) return undefined;
  if (status.dns.ok) return `Encontrado: ${status.dns.found.join(', ')}`;
  if (status.dns.found.length > 0) {
    return `Hoje aponta para ${status.dns.found.join(', ')}; precisa apontar para ${status.dns.expected.join(', ') || 'o servidor'}`;
  }
  return 'Ainda não encontrei o registro. A propagação pode levar de minutos a algumas horas.';
}

function DomainGuide({ domain, status, meta, onVerify, onForce, busy }: {
  domain: string;
  status?: DomainStatus;
  meta: Meta;
  onVerify: () => void;
  onForce: () => void;
  busy: boolean;
}) {
  const labels = domain.split('.');
  const isSubdomain = labels.length > 2 && !(labels.length === 3 && ['com', 'net', 'org', 'gov', 'edu'].includes(labels[1]));
  const recordName = isSubdomain ? labels.slice(0, -2).join('.') : '@';
  const ip = meta.server_ips[0];

  return (
    <div className="mt-2 flex flex-col gap-4 rounded-md border bg-muted/30 p-4">
      <div className="flex flex-col gap-2">
        <div className="text-sm font-medium">
          1. No painel DNS de <span className="font-mono">{domain}</span>, crie um destes registros
        </div>
        <div className="grid gap-2 text-xs sm:grid-cols-2">
          <div className="flex flex-col gap-1.5 rounded-md border bg-background p-3">
            <div className="font-medium">Opção A: registro A (serve para qualquer domínio)</div>
            <div className="flex flex-wrap items-center gap-1.5">
              Tipo <CopyValue value="A" /> Nome <CopyValue value={recordName} />
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              Valor {ip ? <CopyValue value={ip} /> : <span className="text-muted-foreground">IP do servidor não detectado</span>}
            </div>
          </div>
          {isSubdomain && (
            <div className="flex flex-col gap-1.5 rounded-md border bg-background p-3">
              <div className="font-medium">Opção B: CNAME (só para subdomínios)</div>
              <div className="flex flex-wrap items-center gap-1.5">
                Tipo <CopyValue value="CNAME" /> Nome <CopyValue value={recordName} />
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                Valor {meta.editor_host ? <CopyValue value={meta.editor_host} /> : null}
              </div>
            </div>
          )}
        </div>
        <div className="text-xs text-muted-foreground">
          Se usar Cloudflare, deixe o proxy desligado (nuvem cinza) até o SSL ficar ativo. Se já houver outro registro A
          ou CNAME para o mesmo nome, apague-o.
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <div className="text-sm font-medium">2. Acompanhe a conexão (esta tela verifica sozinha a cada 15 segundos)</div>
        <Step
          ok={status ? status.dns.ok : null} title="DNS aponta para este servidor"
          detail={dnsDetail(status)}
        />
        <Step
          ok={status ? status.connected : null}
          title="Domínio conectado ao servidor"
          detail={status && !status.routing_enabled ? 'Conexão automática não configurada neste servidor' : undefined}
        />
        <Step
          ok={status ? (status.ssl.state === 'ok' ? true : status.ssl.state === 'error' ? false : null) : null}
          title="Certificado SSL e site no ar"
          detail={status?.ssl.message}
        />
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <Button
          variant="outline" onClick={onVerify}
          disabled={busy}
        >
          {busy ? <Spinner /> : <Icon name="refresh" />} Verificar agora
        </Button>
        {status && !status.dns.ok && !status.connected && status.routing_enabled && (
          <button
            type="button" className="text-xs text-muted-foreground underline"
            onClick={onForce}
          >
            Conectar mesmo sem o DNS confirmado (só atrás de CDN ou proxy)
          </button>
        )}
      </div>
    </div>
  );
}

export default function SitesPage() {
  const [sites, setSites] = useState<SiteView[] | null>(null);
  const [meta, setMeta] = useState<Meta | null>(null);
  const [status, setStatus] = useState<Record<string, DomainStatus>>({});
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [domain, setDomain] = useState('');
  const [creating, setCreating] = useState(false);
  const [newDomain, setNewDomain] = useState<Record<string, string>>({});
  const [adding, setAdding] = useState<string | null>(null);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [toRemove, setToRemove] = useState<string | null>(null);
  const [toDelete, setToDelete] = useState<SiteView | null>(null);
  const [confirmName, setConfirmName] = useState('');
  const sitesRef = useRef<SiteView[] | null>(null);
  const statusRef = useRef<Record<string, DomainStatus>>({});

  const load = useCallback(async () => {
    try {
      const json = await api<{ sites: SiteView[]; meta: Meta }>('/ycode/api/sites', 'GET');
      sitesRef.current = json.sites;
      setSites(json.sites);
      setMeta(json.meta);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Falha ao carregar os sites');
      setSites([]);
    }
  }, []);

  const verify = useCallback(async (d: string, force = false) => {
    setBusy((prev) => ({ ...prev, [d]: true }));
    try {
      const json = await api<{ data: DomainStatus }>('/ycode/api/sites/domains/verify', 'POST', { domain: d, force });
      statusRef.current = { ...statusRef.current, [d]: json.data };
      setStatus(statusRef.current);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Falha ao verificar o domínio');
    } finally {
      setBusy((prev) => ({ ...prev, [d]: false }));
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // Check every domain once the list is loaded, then keep checking the ones that are not online yet
  const loaded = sites !== null;
  useEffect(() => {
    if (!loaded) return;
    const all = () => (sitesRef.current ?? []).flatMap((s) => s.domains.map((d) => d.domain));
    all().forEach((d) => verify(d));
    const timer = setInterval(() => {
      all().filter((d) => !statusRef.current[d]?.online).forEach((d) => verify(d));
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [loaded, verify]);

  async function create() {
    setCreating(true);
    setError(null);
    try {
      await api('/ycode/api/sites', 'POST', { name, domain: domain.trim() || undefined });
      setName('');
      setDomain('');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Falha ao criar o site');
    } finally {
      setCreating(false);
    }
  }

  async function openEditor(site: SiteView) {
    setError(null);
    // A site that is online on its own domain is edited there, not on this address
    const own = site.is_main ? undefined : site.domains.find((d) => status[d.domain]?.online);
    if (own) {
      window.open(`https://${own.domain}/ycode`, '_blank', 'noopener');
      return;
    }
    // A site with its own address is never edited through this one: wait for it to come online
    if (!site.is_main && site.domains.length > 0) {
      setError(`O endereço ${site.domains[0].domain} ainda está sendo conectado. Quando ficar "Online com SSL", abra o editor por ele.`);
      return;
    }
    try {
      await api('/ycode/api/sites/select', 'POST', { schema_name: site.is_main ? null : site.schema_name });
      window.location.href = '/ycode';
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Falha ao abrir o editor');
    }
  }

  async function addDomain(schema: string) {
    const value = (newDomain[schema] || '').trim().toLowerCase();
    if (!value) return;
    setAdding(schema);
    setError(null);
    try {
      await api('/ycode/api/sites/domains', 'POST', { schema_name: schema, domain: value });
      setNewDomain((prev) => ({ ...prev, [schema]: '' }));
      await load();
      setOpen((prev) => ({ ...prev, [value]: true }));
      verify(value);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Falha ao adicionar o domínio');
    } finally {
      setAdding(null);
    }
  }

  async function deleteSite() {
    if (!toDelete) return;
    try {
      await api('/ycode/api/sites', 'DELETE', { schema_name: toDelete.schema_name, confirm_name: confirmName });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Falha ao excluir o site');
    }
    setToDelete(null);
    setConfirmName('');
  }

  async function removeDomain() {
    if (!toRemove) return;
    try {
      await api('/ycode/api/sites/domains', 'DELETE', { domain: toRemove });
      const rest = { ...statusRef.current };
      delete rest[toRemove];
      statusRef.current = rest;
      setStatus(rest);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Falha ao remover o domínio');
    }
    setToRemove(null);
  }

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-8 p-8">
      <div>
        <h1 className="text-2xl font-semibold">Sites</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Cada site tem suas páginas, arquivos e configurações. Você edita todos neste endereço, com um único login.
          Para publicar um site no domínio dele, conecte o domínio e siga o passo a passo.
        </p>
      </div>

      {error && (
        <div className="flex items-start justify-between gap-3 rounded-md border border-red-500/40 bg-red-500/10 p-3 text-sm">
          <span>{error}</span>
          <button
            type="button" onClick={() => setError(null)}
            aria-label="Fechar"
          ><Icon name="x" className="size-3.5" /></button>
        </div>
      )}

      {meta && !meta.routing_enabled && (
        <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
          A conexão automática de domínios não está configurada neste servidor. Os domínios ficam registrados, mas é
          preciso criar a rota deles manualmente no Dokploy.
        </div>
      )}

      <div className="flex flex-col gap-3 rounded-lg border p-4">
        <h2 className="font-medium">Novo site</h2>
        <Input
          placeholder="Nome do site" value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <Input
          placeholder="Domínio próprio (opcional). Sem ele, o site ganha um subdomínio automático"
          value={domain}
          onChange={(e) => setDomain(e.target.value)}
        />
        <div>
          <Button onClick={create} disabled={creating || !name.trim()}>
            {creating ? <Spinner /> : 'Criar site'}
          </Button>
        </div>
      </div>

      <div className="flex flex-col gap-4">
        <h2 className="font-medium">Seus sites</h2>
        {sites === null && <Spinner />}
        {sites?.map((site) => {
          const live = site.domains.map((d) => status[d.domain]).find((s) => s?.online);
          return (
            <div key={site.id} className="flex flex-col gap-3 rounded-lg border p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="font-medium">{site.is_main ? 'Site principal' : site.name}</span>
                  {site.is_main && <Badge variant="secondary">Principal</Badge>}
                </div>
                <div className="flex gap-2">
                  {live && (
                    <Button variant="outline" asChild>
                      <a
                        href={`https://${live.domain}`} target="_blank"
                        rel="noreferrer"
                      >
                        <Icon name="external-link" /> Ver site
                      </a>
                    </Button>
                  )}
                  <Button variant="outline" onClick={() => openEditor(site)}>
                    <Icon name="pencil" /> Abrir editor
                  </Button>
                  {!site.is_main && (
                    <Button
                      variant="outline"
                      aria-label={`Excluir o site ${site.name}`}
                      onClick={() => { setConfirmName(''); setToDelete(site); }}
                    >
                      <Icon name="trash" /> Excluir site
                    </Button>
                  )}
                </div>
              </div>

              {site.domains.length === 0 && (
                <div className="text-sm text-muted-foreground">
                  {site.is_main
                    ? 'O site principal responde em qualquer endereço que não seja de outro site.'
                    : 'Nenhum domínio ainda. Conecte um abaixo para publicar este site.'}
                </div>
              )}

              {site.domains.map((d) => {
                const st = status[d.domain];
                const isOpen = open[d.domain] ?? Boolean(st && !st.connected);
                return (
                  <div key={d.domain} className="flex flex-col">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <Icon name="globe" className="size-3.5 text-muted-foreground" />
                        {st?.online
                          ? <a
                              className="text-sm underline" href={`https://${d.domain}`}
                              target="_blank" rel="noreferrer"
                            >{d.domain}</a>
                          : <span className="text-sm">{d.domain}</span>}
                        <StatusBadge status={st} />
                      </div>
                      <div className="flex gap-1">
                        <Button variant="ghost" onClick={() => setOpen((prev) => ({ ...prev, [d.domain]: !isOpen }))}>
                          {isOpen ? 'Ocultar' : st?.online ? 'Detalhes' : 'Como conectar'}
                        </Button>
                        <Button
                          variant="ghost" onClick={() => setToRemove(d.domain)}
                          aria-label={`Remover ${d.domain}`}
                        >
                          <Icon name="trash" />
                        </Button>
                      </div>
                    </div>
                    {isOpen && meta && (
                      <DomainGuide
                        domain={d.domain}
                        status={st}
                        meta={meta}
                        busy={Boolean(busy[d.domain])}
                        onVerify={() => verify(d.domain)}
                        onForce={() => verify(d.domain, true)}
                      />
                    )}
                  </div>
                );
              })}

              <div className="flex gap-2">
                <Input
                  placeholder="Conectar um domínio, ex.: www.meusite.com.br"
                  value={newDomain[site.schema_name] || ''}
                  onChange={(e) => setNewDomain((prev) => ({ ...prev, [site.schema_name]: e.target.value }))}
                  onKeyDown={(e) => { if (e.key === 'Enter') addDomain(site.schema_name); }}
                />
                <Button
                  variant="outline"
                  onClick={() => addDomain(site.schema_name)}
                  disabled={adding === site.schema_name || !(newDomain[site.schema_name] || '').trim()}
                >
                  {adding === site.schema_name ? <Spinner /> : 'Conectar domínio'}
                </Button>
              </div>
            </div>
          );
        })}
      </div>

      <ConfirmDialog
        open={toDelete !== null}
        onOpenChange={(o) => { if (!o) { setToDelete(null); setConfirmName(''); } }}
        title="Excluir site?"
        confirmLabel="Excluir site"
        cancelLabel="Cancelar"
        disableConfirm={confirmName.trim() !== (toDelete?.name ?? '\u0000')}
        onConfirm={deleteSite}
        onCancel={() => { setToDelete(null); setConfirmName(''); }}
      >
        <div className="flex flex-col gap-3 text-sm">
          <p>
            Isso apaga <strong>{toDelete?.name}</strong> para sempre: páginas, coleções, configurações e os arquivos enviados.
            {toDelete && toDelete.domains.length > 0 && ` Os domínios (${toDelete.domains.map((d) => d.domain).join(', ')}) deixam de abrir.`}
            {' '}Não dá para desfazer.
          </p>
          <p>Para confirmar, digite o nome do site:</p>
          <Input value={confirmName} onChange={(e) => setConfirmName(e.target.value)} placeholder={toDelete?.name} />
        </div>
      </ConfirmDialog>

      <ConfirmDialog
        open={toRemove !== null}
        onOpenChange={(o) => { if (!o) setToRemove(null); }}
        title="Remover domínio?"
        description={`${toRemove ?? ''} deixará de abrir este site. Os dados do site não são apagados.`}
        confirmLabel="Remover"
        cancelLabel="Cancelar"
        onConfirm={removeDomain}
        onCancel={() => setToRemove(null)}
      />
    </div>
  );
}
