import { resolve, isAbsolute } from 'node:path';
import { findTool, enabled, view, fileEvent, assigned } from './critx/worktree.ts';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { diagnostic, display, reportFailure } from './critx/file-operations.ts';
import { registerCritxCodexAccounts } from './critx/codex-accounts.ts';
import { CritxModelContextController } from './critx/model-context.ts';
import { CRITIC_AUTHOR_ROLES, handleCriticQuotaFallback, isCriticProfile, readCriticStandingFallback } from './critx/critic-fallback.ts';
import { getActiveProfile, getAgentDir } from '@oh-my-pi/pi-utils/dirs';
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { enforceProtectedMemoryOff, isMemoryToolName, nativeMemoryDisabled } from './critx/memory-policy.ts';
import { critxRole, critxProtectedRouteError, type CritxModelRoute } from './critx/orchestration.ts';
import {
  critxDefaultDelegationTablePath,
  critxReadActiveModelRoutes,
  critxReadDelegationRoutes,
} from './critx/model-routes.ts';

const ompRoot = fileURLToPath(new URL('../', import.meta.url));

function resolveAuthorRoutes(activeRoles: Readonly<Record<string, CritxModelRoute>>): string[] {
  const configured = CRITIC_AUTHOR_ROLES.flatMap(role => activeRoles[role]?.model ?? []);
  if (configured.length > 0) return configured;
  try {
    const derived = critxReadDelegationRoutes('default', critxDefaultDelegationTablePath(ompRoot));
    return CRITIC_AUTHOR_ROLES.flatMap(role => derived.roles[role]?.model ?? []);
  } catch {
    return [];
  }
}

export default function (pi: ExtensionAPI) {
  registerCritxCodexAccounts(pi);
  const context = new CritxModelContextController(pi);
  let maximize = false;
  let pending = Promise.resolve();
  let retry: { session: string; from: string; to: string } | undefined;

  const levels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
  pi.registerCommand('reasoning', {
    description: 'Set or show the session reasoning effort',
    getArgumentCompletions: prefix => levels.filter(level => level.startsWith(prefix.trim().toLowerCase()))
      .map(level => ({ value: level, label: level })),
    async handler(args, ctx) {
      const requested = args.trim().toLowerCase();
      const model = ctx.models.current();
      if (requested) {
        const level = levels.find(candidate => candidate === requested);
        if (!level) { ctx.ui.notify(`Usage: /reasoning [${levels.join('|')}]. Use /settings for automatic thinking.`, 'warning'); return; }
        if (!model) { ctx.ui.notify('Select a model before changing reasoning effort.', 'warning'); return; }
        pi.setThinkingLevel(level);
      }
      const effective = model ? pi.getThinkingLevel() ?? 'off' : 'unavailable';
      const adjusted = requested && effective !== requested;
      const route = model ? display(`${model.provider}/${model.id}`, 192) : 'no model';
      ctx.ui.notify(`Reasoning: ${effective} — ${route} — session only${adjusted ? ` (requested ${requested}; limited by the model or session ceiling)` : ''}.`, adjusted ? 'warning' : 'info');
    },
  });

  pi.registerCommand('critx-context', {
    description: 'Use the supported Codex context maximum for this session (off restores the configured cap)',
    async handler(args, ctx) {
      if (!['', 'on', 'off'].includes(args.trim())) { ctx.ui.notify('Usage: /critx-context [on|off]', 'warning'); return; }
      maximize = args.trim() !== 'off';
      const state = await context.sync(ctx, maximize);
      ctx.ui.notify(state.error ?? `Context ${state.state}: ${state.effectiveContextWindow ?? 'unknown'}`, state.error ? 'error' : 'info');
    },
  });

  pi.on('session_shutdown', async (_, ctx) => { await pending; maximize = false; await context.restore(ctx); });
  pi.on('session_switch', async (_, ctx) => { maximize = false; retry = undefined; await context.restore(ctx); await refresh(ctx); });
  pi.on('session_stop', async (event, ctx) => {
    retry = undefined;
    const profile = getActiveProfile();
    if (!isCriticProfile(profile)) return;
    const standingOrder = readCriticStandingFallback(getAgentDir());
    const active = standingOrder?.length ? critxReadActiveModelRoutes(getAgentDir(), ctx.cwd) : null;
    const authorRoutes = standingOrder?.length
      ? resolveAuthorRoutes(active && !('error' in active) ? active.roles : {})
      : [];
    const error = event.last_assistant_message ?? event.messages.findLast(m => m.role === 'assistant');
    const result = await handleCriticQuotaFallback({ pi, ctx, profile, error, signal: event.signal, standingOrder, authorRoutes });
    if (result.notice) ctx.ui.notify(display(result.notice), result.status === 'switched' ? 'info' : 'warning');
    if (result.status === 'switched' && result.to) {
      retry = { session: ctx.sessionManager.getSessionId(), from: result.from, to: result.to };
      return { continue: true, additionalContext: result.continuation };
    }
  });

  async function guard(_: unknown, ctx: ExtensionContext) {
    const profile = getActiveProfile();
    await enforceProtectedMemoryOff(ctx, profile);
    if (maximize) await context.sync(ctx, true);
    if (!profile || critxRole(profile)?.dispatch !== 'memory-off-session') return;
    const active = critxReadActiveModelRoutes(getAgentDir(), ctx.cwd);
    if ('error' in active) {
      reportFailure(
        'critx_protected_route_rejected',
        display(`Could not verify protected ${profile} route: ${diagnostic(active.error, 'Run sync-settings.ts --apply before starting a protected session.')}`),
        2,
      );
      process.exit(2);
    }
    const model = ctx.models.current();
    if (
      profile === 'critx-critic'
      && retry
      && retry.session === ctx.sessionManager.getSessionId()
      && active.roles[profile]?.model === retry.from
      && `${model?.provider}/${model?.id}` === retry.to
    ) {
      return;
    }
    const error = critxProtectedRouteError(profile, model ? `${model.provider}/${model.id}` : '', active.roles);
    if (error) {
      reportFailure('critx_protected_route_rejected', display(error), 2);
      process.exit(2);
    }
  }

  async function refresh(ctx: ExtensionContext) {
    pending = pending.catch(() => {}).then(() => guard(undefined, ctx));
    await pending;
  }

  pi.on('session_start', async (_, ctx) => {
    await refresh(ctx);
    if (enabled()) ctx.ui.notify(view(ctx.cwd, 'brief'), 'info');
  });
  pi.on('tool_call', async (event, ctx) => {
    if (isMemoryToolName(event.toolName) && nativeMemoryDisabled(process.env, getActiveProfile())) {
      return { block: true, reason: 'Memory tools are disabled for this session.' };
    }
    if (!assigned()) return;
    try { fileEvent(event, ctx.cwd, true); }
    catch { return { block: true, reason: 'Write refused. Use an assigned path or return the change to the finalizer.' }; }
  });
  pi.on('tool_result', async (event, ctx) => {
    if (event.isError || !enabled()) return;
    try { fileEvent(event, ctx.cwd, false); }
    catch { ctx.ui.notify('Affected checks unknown. Inspect /critx-check affected.', 'warning'); }
  });
  pi.on('before_agent_start', async (_, ctx) => { await refresh(ctx); });

  pi.registerCommand('critx-check', {
    description: 'Check a lifecycle record or preview affected checks without dispatch',
    async handler(file, ctx) {
      if (file.trim() === 'affected' || file.trim() === 'brief') {
        if (!enabled()) { ctx.ui.notify('Workspace checks are off for this session.', 'warning'); return; }
        ctx.ui.notify(view(ctx.cwd, file.trim() === 'brief' ? 'brief' : 'affected'), 'info');
        return;
      }
      if (!file.trim()) { ctx.ui.notify('Usage: /critx-check RECORD | affected | brief', 'warning'); return; }
      const inspect = 'Run critx-runners check RECORD locally to inspect the full result.';
      if (!ctx.cwd || !isAbsolute(ctx.cwd)) {
        ctx.ui.notify(`Record check: invalid workspace path. ${inspect}`, 'error'); return;
      }
      const resolvedPath = resolve(ctx.cwd, file.trim());
      const shownPath = display(resolvedPath, 512);
      const runner = findTool('critx-runners');
      if (!runner) {
        ctx.ui.notify(`Record check (${shownPath}): critx-runners not found in an absolute PATH directory. ${inspect}`, 'error'); return;
      }
      try {
        const result = spawnSync(runner, ['check', resolvedPath],
          { cwd: ctx.cwd, encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024 });
        if (result.error || result.status === null) {
          const code = result.error && 'code' in result.error ? result.error.code : undefined;
          const reason = code === 'ETIMEDOUT' ? 'exceeded 30 seconds' : code === 'ENOBUFS' ? 'output exceeded 1 MiB' : 'did not complete; check PATH';
          ctx.ui.notify(`Record check (${shownPath}): runner ${reason}. ${inspect}`, 'error'); return;
        }
        let record: unknown;
        try { record = JSON.parse(result.stdout); }
        catch { record = JSON.parse(result.stderr); }
        if (!record || typeof record !== 'object' || Array.isArray(record) || !('exit' in record) || record.exit !== result.status ||
            ('ok' in record && record.ok !== (result.status === 0)) || (result.status === 0 && 'error' in record && record.error != null)) {
          ctx.ui.notify(`Record check (${shownPath}): inconsistent runner response. ${inspect}`, 'error'); return;
        }
        if (result.status === 0) { ctx.ui.notify(`Record check (${shownPath}) holds. No dispatch.`, 'info'); return; }
        const detail = 'detail' in record ? record.detail : record;
        const field = result.status === 1 ? 'violations' : 'refusals';
        const rows = detail && typeof detail === 'object' ? (detail as Record<string, unknown>)[field] : null;
        const error = 'error' in record ? record.error : null;
        const row: unknown = error && typeof error === 'object' && !Array.isArray(error) ? error :
          Array.isArray(rows) ? rows[0] : null;
        const fields: string[] = [];
        if (row && typeof row === 'object') {
          if ('code' in row && typeof row.code === 'string' && /^[a-zA-Z0-9._-]{1,96}$/u.test(row.code)) fields.push(row.code);
          if ('key' in row && typeof row.key === 'string' && row.key && !row.key.startsWith('/') &&
              !/[:\\]/u.test(row.key) && !row.key.split('/').includes('..')) fields.push(display(row.key, 512));
          if ('pointer' in row && typeof row.pointer === 'string' && row.pointer.startsWith('/')) fields.push(display(row.pointer, 512));
        }
        const state = result.status === 1 ? 'does not hold' : 'could not be examined';
        const location = fields.length ? ': ' + fields.join(' ') : '';
        ctx.ui.notify(`Record check (${shownPath}) ${state} (exit ${result.status})${location}. ${inspect}`, 'error');
      } catch { ctx.ui.notify(`Record check (${shownPath}): no usable runner response. Check PATH and the record. ${inspect}`, 'error'); }
    },
  });
}
