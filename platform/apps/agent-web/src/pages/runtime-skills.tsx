import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { BookOpen, Pencil, Plus, Trash2, Upload } from 'lucide-react';
import { useState, type ChangeEvent } from 'react';
import { PageHeader } from '@/components/layout/app-shell';
import { PageContent, Section } from '@/components/layout/page';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { Field, Input, Textarea } from '@/components/ui/input';
import { ListRow, Pill, RowMeta, RowTitle } from '@/components/ui/list';
import { Empty, ErrorState, Loading, Mono } from '@/components/ui/misc';
import { Switch } from '@/components/ui/switch';
import { api } from '@/lib/api';
import { useT } from '@/lib/i18n';
import type { RuntimeSkillAsset, RuntimeSkillRecord } from '@/lib/types';

function SkillFormDialog({
  open,
  onOpenChange,
  initial,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  initial?: RuntimeSkillRecord;
}) {
  const t = useT();
  const qc = useQueryClient();
  const isEdit = Boolean(initial);
  const [slug, setSlug] = useState(initial?.slug ?? '');
  const [name, setName] = useState(initial?.name ?? '');
  const [description, setDescription] = useState(initial?.description ?? '');
  const [version, setVersion] = useState(initial?.version ?? '1.0.0');
  const [tagsText, setTagsText] = useState((initial?.tags ?? []).join(', '));
  const [enabled, setEnabled] = useState(initial?.enabled ?? true);
  const [skillMd, setSkillMd] = useState(initial?.skillMd ?? '---\nname: My Skill\ndescription: \n---\n\n');
  const [assets, setAssets] = useState<RuntimeSkillAsset[]>(initial?.assets ?? []);

  const save = useMutation({
    mutationFn: () => {
      const tags = tagsText.split(',').map((s) => s.trim()).filter(Boolean);
      const cleanAssets = assets.filter((a) => a.path.trim().length > 0).map((a) => ({ path: a.path.trim(), content: a.content }));
      if (isEdit && initial) {
        return api.skills.update(initial.slug, {
          name: name.trim() || initial.slug,
          description: description.trim(),
          version: version.trim() || '1.0.0',
          tags,
          enabled,
          skillMd,
          assets: cleanAssets,
        });
      }
      return api.skills.create({
        slug: slug.trim(),
        name: name.trim() || slug.trim(),
        description: description.trim(),
        version: version.trim() || '1.0.0',
        tags,
        enabled,
        skillMd,
        assets: cleanAssets,
      });
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['runtime-skills'] });
      onOpenChange(false);
    },
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title={isEdit ? t('skills.editTitle') : t('skills.createTitle')}>
        <div className="space-y-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label={t('skills.slugLabel')}>
              <Input
                value={slug}
                disabled={isEdit}
                placeholder={t('skills.slugPlaceholder')}
                onChange={(e) => setSlug(e.target.value)}
              />
            </Field>
            <Field label={t('skills.nameLabel')}>
              <Input value={name} onChange={(e) => setName(e.target.value)} />
            </Field>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="sm:col-span-2">
              <Field label={t('skills.descriptionLabel')}>
                <Input value={description} onChange={(e) => setDescription(e.target.value)} />
              </Field>
            </div>
            <Field label={t('skills.versionLabel')}>
              <Input value={version} onChange={(e) => setVersion(e.target.value)} />
            </Field>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex-1">
              <Field label={t('skills.tagsLabel')}>
                <Input value={tagsText} onChange={(e) => setTagsText(e.target.value)} />
              </Field>
            </div>
            <div className="pt-4">
              <Switch checked={enabled} onChange={setEnabled} label={t('skills.enabledLabel')} />
            </div>
          </div>
          <Field label={t('skills.skillMdLabel')}>
            <Textarea
              rows={8}
              className="font-mono text-xs"
              value={skillMd}
              onChange={(e) => setSkillMd(e.target.value)}
            />
          </Field>
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-ink">{t('skills.assetsLabel')}</span>
              <Button
                size="sm"
                variant="secondary"
                type="button"
                onClick={() => setAssets((prev) => [...prev, { path: '', content: '' }])}
              >
                <Plus />{t('skills.addAsset')}
              </Button>
            </div>
            {assets.map((asset, idx) => (
              <div key={idx} className="space-y-1.5 rounded-md border border-line p-2">
                <div className="flex items-center gap-2">
                  <Input
                    value={asset.path}
                    placeholder={t('skills.assetPathPlaceholder')}
                    className="font-mono text-xs"
                    onChange={(e) => {
                      const val = e.target.value;
                      setAssets((prev) => prev.map((a, i) => (i === idx ? { ...a, path: val } : a)));
                    }}
                  />
                  <Button
                    size="sm"
                    variant="ghost"
                    type="button"
                    onClick={() => setAssets((prev) => prev.filter((_, i) => i !== idx))}
                  >
                    <Trash2 />
                  </Button>
                </div>
                <Textarea
                  rows={2}
                  className="font-mono text-xs"
                  placeholder={t('skills.assetContentPlaceholder')}
                  value={asset.content}
                  onChange={(e) => {
                    const val = e.target.value;
                    setAssets((prev) => prev.map((a, i) => (i === idx ? { ...a, content: val } : a)));
                  }}
                />
              </div>
            ))}
          </div>
          {save.error ? <ErrorState error={save.error} /> : null}
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="ghost" onClick={() => onOpenChange(false)}>{t('common.cancel')}</Button>
            <Button disabled={save.isPending || (!isEdit && !slug.trim()) || !skillMd.trim()} onClick={() => save.mutate()}>
              {t('common.save')}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function SkillImportDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const t = useT();
  const qc = useQueryClient();
  const [slug, setSlug] = useState('');
  const [skillMd, setSkillMd] = useState('');
  const [archiveBase64, setArchiveBase64] = useState<string | undefined>();
  const [overwrite, setOverwrite] = useState(true);

  const onFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.name.toLowerCase().endsWith('.zip')) {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let bin = '';
      for (const b of bytes) bin += String.fromCharCode(b);
      setArchiveBase64(btoa(bin));
      setSkillMd('');
    } else {
      const text = await file.text();
      setSkillMd(text);
      setArchiveBase64(undefined);
    }
  };

  const runImport = useMutation({
    mutationFn: () =>
      api.skills.import({
        ...(slug.trim() ? { slug: slug.trim() } : {}),
        ...(archiveBase64 ? { archiveBase64 } : { skillMd }),
        overwrite,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['runtime-skills'] });
      onOpenChange(false);
    },
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title={t('skills.importTitle')}>
        <div className="space-y-3">
          <Field label={t('skills.importFileLabel')}>
            <input type="file" accept=".zip,.md,text/markdown,application/zip" onChange={onFile} className="text-xs text-ink-2" />
          </Field>
          <Field label={t('skills.slugLabel')}>
            <Input value={slug} placeholder={t('skills.slugPlaceholder')} onChange={(e) => setSlug(e.target.value)} />
          </Field>
          {!archiveBase64 ? (
            <Field label={t('skills.skillMdLabel')}>
              <Textarea rows={6} className="font-mono text-xs" value={skillMd} onChange={(e) => setSkillMd(e.target.value)} />
            </Field>
          ) : (
            <div className="rounded-md border border-line px-3 py-2 text-xs text-muted">
              ZIP archive ready ({Math.round((archiveBase64.length * 3) / 4 / 1024)} KiB)
            </div>
          )}
          <Switch checked={overwrite} onChange={setOverwrite} label={t('skills.importOverwrite')} />
          {runImport.error ? <ErrorState error={runImport.error} /> : null}
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="ghost" onClick={() => onOpenChange(false)}>{t('common.cancel')}</Button>
            <Button disabled={runImport.isPending || (!archiveBase64 && !skillMd.trim())} onClick={() => runImport.mutate()}>
              <Upload />{t('skills.importSubmit')}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function RuntimeSkillsPage() {
  const t = useT();
  const qc = useQueryClient();
  const skillsQuery = useQuery({ queryKey: ['runtime-skills'], queryFn: api.skills.list });
  const [editing, setEditing] = useState<RuntimeSkillRecord | undefined>();
  const [createOpen, setCreateOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);

  const remove = useMutation({
    mutationFn: (slug: string) => api.skills.remove(slug),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['runtime-skills'] }),
  });

  const items = skillsQuery.data?.items ?? [];

  return (
    <>
      <PageHeader
        title={t('skills.title')}
        actions={
          <div className="flex items-center gap-2">
            <Button size="sm" variant="secondary" onClick={() => setImportOpen(true)}>
              <Upload />{t('skills.importButton')}
            </Button>
            <Button size="sm" onClick={() => setCreateOpen(true)}>
              <Plus />{t('skills.createButton')}
            </Button>
          </div>
        }
      />
      <PageContent>
        <p className="text-[13px] text-muted">{t('skills.subtitle')}</p>
        {skillsQuery.isLoading ? <Loading rows={4} /> : skillsQuery.error ? <ErrorState error={skillsQuery.error} /> : items.length === 0 ? (
          <Empty icon={BookOpen} title={t('skills.emptyTitle')} hint={t('skills.emptyHint')} />
        ) : (
          <Section card>
            {items.map((skill) => (
              <ListRow key={skill.slug}>
                <RowTitle sub={<span className="flex items-center gap-2"><Mono>{skill.slug}</Mono><span>·</span><span>{skill.description || '—'}</span></span>}>
                  <span className="inline-flex items-center gap-2">
                    <span>{skill.name}</span>
                    <Pill>v{skill.version}</Pill>
                    <Badge tone={skill.enabled ? 'success' : 'neutral'}>{skill.enabled ? t('status.enabled') : t('status.disabled')}</Badge>
                  </span>
                </RowTitle>
                <RowMeta>
                  <Pill>{t('skills.assetsCount', { count: skill.assets.length })}</Pill>
                  <Button size="sm" variant="ghost" onClick={() => setEditing(skill)}><Pencil /></Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="hover:text-red"
                    onClick={() => {
                      if (confirm(t('skills.deleteConfirm', { slug: skill.slug }))) remove.mutate(skill.slug);
                    }}
                  >
                    <Trash2 />
                  </Button>
                </RowMeta>
              </ListRow>
            ))}
          </Section>
        )}
      </PageContent>
      {createOpen ? <SkillFormDialog open={createOpen} onOpenChange={setCreateOpen} /> : null}
      {editing ? <SkillFormDialog key={editing.slug} open={Boolean(editing)} onOpenChange={(v) => { if (!v) setEditing(undefined); }} initial={editing} /> : null}
      {importOpen ? <SkillImportDialog open={importOpen} onOpenChange={setImportOpen} /> : null}
    </>
  );
}
