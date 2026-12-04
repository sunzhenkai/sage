import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { KeyRound, Pencil, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { PageHeader } from '@/components/layout/app-shell';
import { PageContent, PageDescription, Section, SettingsGroup, SettingsRow } from '@/components/layout/page';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { Field, Input } from '@/components/ui/input';
import { Pill } from '@/components/ui/list';
import { Empty, ErrorState, Loading, Mono } from '@/components/ui/misc';
import { api } from '@/lib/api';
import { errorDisplay } from '@/lib/error-message';
import { useT } from '@/lib/i18n';
import type { VaultSecret } from '@/lib/types';
import { relativeTime } from '@/lib/utils';

export function RuntimeVaultPage() {
  const t = useT();
  const qc = useQueryClient();
  const vaultQuery = useQuery({ queryKey: ['vault', 'secrets'], queryFn: api.vault.list });
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<VaultSecret>();
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [description, setDescription] = useState('');
  const [tagsRaw, setTagsRaw] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  const openCreate = () => {
    setEditing(undefined);
    setName('');
    setValue('');
    setDescription('');
    setTagsRaw('');
    setFormError(null);
    setOpen(true);
  };

  const openEdit = (item: VaultSecret) => {
    setEditing(item);
    setName(item.name);
    setValue('');
    setDescription(item.description ?? '');
    setTagsRaw(item.tags.join(', '));
    setFormError(null);
    setOpen(true);
  };

  const upsert = useMutation({
    mutationFn: () => {
      const targetName = (editing ? editing.name : name).trim();
      const tags = tagsRaw.split(',').map((s) => s.trim()).filter(Boolean);
      return api.vault.upsert(targetName, {
        ...(value.length > 0 ? { value } : {}),
        ...(description.trim() ? { description: description.trim() } : {}),
        tags,
      });
    },
    onSuccess: async () => {
      setFormError(null);
      setOpen(false);
      await qc.invalidateQueries({ queryKey: ['vault', 'secrets'] });
    },
    onError: (err) => setFormError(errorDisplay(err).text),
  });

  const remove = useMutation({
    mutationFn: (secretName: string) => api.vault.remove(secretName),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['vault', 'secrets'] }),
  });

  const items = vaultQuery.data?.items ?? [];

  return (
    <>
      <PageHeader
        title={t('runtimeVault.title')}
        actions={
          <Button size="sm" onClick={openCreate}>
            <Plus />
            {t('runtimeVault.createButton')}
          </Button>
        }
      />
      <PageContent width="wide">
        <PageDescription title={t('runtimeVault.title')} description={t('runtimeVault.description')} />
        {vaultQuery.isLoading ? (
          <Loading />
        ) : vaultQuery.error ? (
          <ErrorState error={vaultQuery.error} />
        ) : items.length === 0 ? (
          <Empty icon={KeyRound} title={t('runtimeVault.emptyTitle')} hint={t('runtimeVault.emptyHint')} />
        ) : (
          <Section title={t('runtimeVault.title')} count={items.length}>
            <SettingsGroup>
              {items.map((item) => (
                <SettingsRow
                  key={item.name}
                  label={
                    <span className="flex items-center gap-2">
                      <Mono>{item.name}</Mono>
                      {item.secretPresent ? (
                        <Badge tone="success">{t('runtimeVault.sealedBadge', { version: item.keyVersion ?? 0 })}</Badge>
                      ) : null}
                      {item.tags.map((tag) => (
                        <Pill key={tag}>{tag}</Pill>
                      ))}
                    </span>
                  }
                  description={item.description ? `${item.description} · ${relativeTime(item.updatedAt)}` : relativeTime(item.updatedAt)}
                >
                  <Button size="sm" variant="secondary" onClick={() => openEdit(item)}>
                    <Pencil />
                    {t('runtimeVault.rotateButton')}
                  </Button>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    title={t('common.delete')}
                    onClick={() => {
                      if (window.confirm(t('runtimeVault.deleteConfirm', { name: item.name }))) {
                        remove.mutate(item.name);
                      }
                    }}
                  >
                    <Trash2 />
                  </Button>
                </SettingsRow>
              ))}
            </SettingsGroup>
          </Section>
        )}
      </PageContent>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent title={editing ? t('runtimeVault.editTitle') : t('runtimeVault.createTitle')}>
          <div className="flex flex-col gap-3">
            <Field label={t('runtimeVault.nameLabel')}>
              <Input
                value={name}
                disabled={Boolean(editing)}
                placeholder={t('runtimeVault.namePlaceholder')}
                onChange={(e) => setName(e.target.value)}
              />
            </Field>
            <Field label={t('runtimeVault.valueLabel')}>
              <Input
                type="password"
                autoComplete="new-password"
                value={value}
                placeholder={editing ? t('runtimeVault.valuePlaceholderRotate') : t('runtimeVault.valuePlaceholderCreate')}
                onChange={(e) => setValue(e.target.value)}
              />
            </Field>
            <Field label={t('runtimeVault.descriptionLabel')}>
              <Input value={description} onChange={(e) => setDescription(e.target.value)} />
            </Field>
            <Field label={t('runtimeVault.tagsLabel')}>
              <Input value={tagsRaw} placeholder="mcp, notify" onChange={(e) => setTagsRaw(e.target.value)} />
            </Field>
            {formError ? <p className="text-xs text-red">{formError}</p> : null}
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="secondary" onClick={() => setOpen(false)}>
                {t('common.cancel')}
              </Button>
              <Button
                disabled={upsert.isPending || (!editing && (!name.trim() || !value))}
                onClick={() => upsert.mutate()}
              >
                {t('common.save')}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
