import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { Pill } from '@/components/ui/list';
import { ErrorState, Loading, Mono } from '@/components/ui/misc';
import { api } from '@/lib/api';
import { useT } from '@/lib/i18n';
import type { AppScheduleSyncResult } from '@/lib/types';

export function AppSyncSchedulesDialog({
  appId,
  open,
  onOpenChange,
}: {
  appId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useT();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open ? (
        <DialogContent title={t('apps.sync.title')} description={t('apps.sync.description')}>
          <AppSyncSchedulesBody appId={appId} onClose={() => onOpenChange(false)} />
        </DialogContent>
      ) : null}
    </Dialog>
  );
}

function AppSyncSchedulesBody({ appId, onClose }: { appId: string; onClose: () => void }) {
  const t = useT();
  const queryClient = useQueryClient();
  const [appliedResult, setAppliedResult] = useState<AppScheduleSyncResult>();

  const preview = useQuery({
    queryKey: ['app-schedules-sync-preview', appId],
    queryFn: () => api.apps.syncSchedules(appId, { dryRun: true }),
    retry: false,
    staleTime: 0,
  });

  const apply = useMutation({
    mutationFn: () => api.apps.syncSchedules(appId, { dryRun: false }),
    onSuccess: async (result) => {
      setAppliedResult(result);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['app-schedules', appId] }),
        queryClient.invalidateQueries({ queryKey: ['schedules'] }),
      ]);
    },
  });

  if (preview.isLoading) {
    return (
      <div className="space-y-2">
        <p className="text-xs text-muted">{t('apps.sync.loading')}</p>
        <Loading rows={3} />
      </div>
    );
  }
  if (preview.error) {
    return (
      <div className="space-y-4">
        <ErrorState error={preview.error} />
        <div className="flex justify-end">
          <Button variant="secondary" onClick={onClose}>{t('apps.sync.close')}</Button>
        </div>
      </div>
    );
  }

  const plan = appliedResult ?? preview.data;
  if (!plan) return null;

  const totalBlueprints =
    plan.create.length + plan.update.length + plan.unchanged.length + plan.unmanaged.length + plan.conflicts.length;
  const actionableCount = plan.create.length + plan.update.length;

  return (
    <div className="flex flex-col gap-3">
      {appliedResult?.applied ? (
        <div role="status" className="flex items-center gap-2 rounded-lg border border-line px-3 py-2 text-[12.5px] text-green">
          <Check className="size-4 shrink-0" />
          <span>
            {t('apps.sync.appliedSummary', {
              created: appliedResult.applied.created.length,
              updated: appliedResult.applied.updated.length,
            })}
          </span>
        </div>
      ) : null}

      {totalBlueprints === 0 ? (
        <p className="text-[13px] text-muted">{t('apps.sync.empty')}</p>
      ) : (
        <div className="flex flex-col gap-3">
          {plan.create.length > 0 ? (
            <div className="space-y-1.5 rounded-lg border border-line p-3">
              <div className="flex items-center justify-between text-xs font-medium text-ink">
                <span>{t('apps.sync.createSection')}</span>
                <Pill color="var(--green)">{plan.create.length}</Pill>
              </div>
              {plan.create.map((item) => (
                <div key={item.scheduleId} className="flex flex-wrap items-center justify-between gap-2 text-[12.5px]">
                  <span className="flex items-center gap-1.5">
                    <Mono>{item.scheduleId}</Mono>
                    <Pill color="var(--violet)">{item.task}</Pill>
                  </span>
                  <span className="text-xs text-muted">{t('apps.sync.initialState', { state: item.initialState })}</span>
                </div>
              ))}
            </div>
          ) : null}

          {plan.update.length > 0 ? (
            <div className="space-y-1.5 rounded-lg border border-line p-3">
              <div className="flex items-center justify-between text-xs font-medium text-ink">
                <span>{t('apps.sync.updateSection')}</span>
                <Pill color="var(--blue)">{plan.update.length}</Pill>
              </div>
              {plan.update.map((item) => (
                <div key={item.scheduleId} className="flex flex-wrap items-center justify-between gap-2 text-[12.5px]">
                  <span className="flex items-center gap-1.5">
                    <Mono>{item.scheduleId}</Mono>
                    <Pill color="var(--violet)">{item.task}</Pill>
                  </span>
                  <span className="text-xs text-muted">{t('apps.sync.changedFields', { fields: item.changedFields.join(', ') })}</span>
                </div>
              ))}
            </div>
          ) : null}

          {plan.unchanged.length > 0 ? (
            <div className="space-y-1 rounded-lg border border-line p-3">
              <div className="flex items-center justify-between text-xs font-medium text-muted">
                <span>{t('apps.sync.unchangedSection')}</span>
                <Pill>{plan.unchanged.length}</Pill>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {plan.unchanged.map((item) => (
                  <Pill key={item.scheduleId}><Mono>{item.scheduleId}</Mono> ({item.task})</Pill>
                ))}
              </div>
            </div>
          ) : null}

          {plan.unmanaged.length > 0 ? (
            <div className="space-y-1.5 rounded-lg border border-line p-3">
              <div className="flex items-center justify-between text-xs font-medium text-amber">
                <span>{t('apps.sync.unmanagedSection')}</span>
                <Pill color="var(--amber)">{plan.unmanaged.length}</Pill>
              </div>
              {plan.unmanaged.map((item) => (
                <div key={item.scheduleId} className="text-[12px] text-muted">
                  <Mono>{item.scheduleId}</Mono> ({item.task}) — {item.reason}
                </div>
              ))}
            </div>
          ) : null}

          {plan.conflicts.length > 0 ? (
            <div className="space-y-1.5 rounded-lg border border-line p-3">
              <div className="flex items-center justify-between text-xs font-medium text-red">
                <span>{t('apps.sync.conflictsSection')}</span>
                <Pill color="var(--red)">{plan.conflicts.length}</Pill>
              </div>
              {plan.conflicts.map((item) => (
                <div key={item.scheduleId} className="text-[12px] text-red">
                  <Mono>{item.scheduleId}</Mono> ({item.task}) — {item.reason}
                </div>
              ))}
            </div>
          ) : null}
        </div>
      )}

      {apply.error ? <ErrorState error={apply.error} /> : null}

      <div className="flex justify-end gap-2">
        <Button variant="secondary" onClick={onClose}>{t('apps.sync.close')}</Button>
        {!appliedResult ? (
          <Button disabled={actionableCount === 0 || apply.isPending} onClick={() => apply.mutate()}>
            <RefreshCw className={apply.isPending ? 'animate-spin' : undefined} />
            {apply.isPending ? t('apps.sync.applying') : t('apps.sync.apply')}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
